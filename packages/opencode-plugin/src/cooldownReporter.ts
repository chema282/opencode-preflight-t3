import fs from "node:fs";
import type {
  CooldownRecord,
  CooldownReportRequest,
} from "@opencode-preflight/shared";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
} from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";
import { atomicWriteJson, isAntigravityIdentifier } from "./budgetGuard.js";

const DEFAULT_COOLDOWN_MINUTES = 30;
const MIN_COOLDOWN_MINUTES = 1;
const MAX_COOLDOWN_MINUTES = 24 * 60;
const MAX_REASON_LENGTH = 240;

function clampCooldownMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_COOLDOWN_MINUTES;
  return Math.min(MAX_COOLDOWN_MINUTES, Math.max(MIN_COOLDOWN_MINUTES, Math.round(minutes)));
}

export interface FreeLimitDetection {
  isRateLimit: boolean;
  modelId?: string;
  providerId?: string;
  reason?: string;
  cooldownMinutes?: number;
}

export interface CooldownReporterOptions {
  cooldownsStatePath?: string;
  daemonUrl?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseDurationToMinutes(amountRaw: string, unitRaw: string): number | undefined {
  const amount = Number.parseFloat(amountRaw.replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = unitRaw.toLowerCase();
  if (unit.startsWith("h")) {
    return Math.max(1, Math.ceil(amount * 60));
  }
  if (unit.startsWith("s")) {
    return Math.max(1, Math.ceil(amount / 60));
  }
  return Math.max(1, Math.ceil(amount));
}

function parseRetryAfterValue(value: unknown, nowMs: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Treat large numbers (> 10_000) as milliseconds, smaller values as HTTP Retry-After seconds
    const mins = value > 10_000 ? Math.ceil(value / 60_000) : Math.ceil(value / 60);
    return clampCooldownMinutes(mins);
  }
  const str = asNonEmptyString(value);
  if (!str) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const seconds = Number.parseFloat(str);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.max(1, Math.ceil(seconds / 60));
    }
  }

  const parsedDate = Date.parse(str);
  if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
    return Math.max(1, Math.ceil((parsedDate - nowMs) / 60_000));
  }

  return parseCooldownFromText(str);
}

function parseCooldownFromText(text: string): number | undefined {
  const patterns = [
    /vuelve\s+en\s+(\d+(?:[.,]\d+)?)\s*(h(?:oras?)?|m(?:in(?:utos?)?)?|s(?:eg(?:undos?)?)?)/i,
    /try\s+again\s+in\s+(\d+(?:[.,]\d+)?)\s*(h(?:ours?)?|m(?:in(?:utes?)?)?|s(?:ec(?:onds?)?)?)/i,
    /retry(?:\s+after)?\s+(?:in\s+)?(\d+(?:[.,]\d+)?)\s*(h(?:ours?)?|m(?:in(?:utes?)?)?|s(?:ec(?:onds?)?)?)/i,
    /reset[s]?\s+in\s+(\d+(?:[.,]\d+)?)\s*(h(?:ours?)?|m(?:in(?:utes?)?)?|s(?:ec(?:onds?)?)?)/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1] && match[2]) {
      const minutes = parseDurationToMinutes(match[1], match[2]);
      if (minutes !== undefined) return minutes;
    }
  }

  return undefined;
}

function extractRetryAfterHeader(obj: Record<string, unknown>, nowMs: number): number | undefined {
  // OpenCode v2.6.7 reports exact gateway cooldown duration in milliseconds (`retryAfterMs`)
  for (const msKey of ["retryAfterMs", "retry_after_ms"]) {
    if (msKey in obj) {
      const msVal = Number(obj[msKey]);
      if (Number.isFinite(msVal) && msVal > 0) {
        return Math.min(24 * 60, Math.max(1, Math.ceil(msVal / 60_000)));
      }
    }
  }

  const directKeys = ["retry-after", "retryAfter", "retry_after", "Retry-After"];
  for (const key of directKeys) {
    if (key in obj) {
      const parsed = parseRetryAfterValue(obj[key], nowMs);
      if (parsed !== undefined) return parsed;
    }
  }

  const headerContainers = [obj.headers, obj.responseHeaders];
  for (const container of headerContainers) {
    const headers = asRecord(container);
    if (!headers) continue;
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "retry-after") {
        const parsed = parseRetryAfterValue(v, nowMs);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  return undefined;
}

function extractModelAndProvider(obj: Record<string, unknown>): {
  modelId?: string;
  providerId?: string;
} {
  let providerId =
    asNonEmptyString(obj.providerID) ?? asNonEmptyString(obj.providerId);
  let modelId =
    asNonEmptyString(obj.modelID) ?? asNonEmptyString(obj.modelId);

  const modelObj = asRecord(obj.model);
  if (modelObj) {
    providerId ??=
      asNonEmptyString(modelObj.providerID) ??
      asNonEmptyString(modelObj.providerId);
    modelId ??=
      asNonEmptyString(modelObj.modelID) ??
      asNonEmptyString(modelObj.modelId) ??
      asNonEmptyString(modelObj.id);
  } else {
    modelId ??= asNonEmptyString(obj.model);
  }

  if (modelId && !providerId && modelId.includes("/")) {
    providerId = modelId.slice(0, modelId.indexOf("/"));
  }

  return { modelId, providerId };
}

function textIndicatesRateLimit(text: string): boolean {
  return (
    /provider\.free-limit/i.test(text) ||
    /freeusagelimiterror/i.test(text) ||
    /free\s+usage\s+limit/i.test(text) ||
    /l[ií]mite\s+(?:de\s+uso\s+)?gratuito/i.test(text) ||
    /\b429\b.*(?:rate[\s_-]?limit|too many requests|free[\s_-]?limit|quota|limit|exceeded)/i.test(
      text,
    ) ||
    /(?:rate[\s_-]?limit|too many requests|quota exceeded).*\b429\b/i.test(text) ||
    /http\s*429/i.test(text)
  );
}

function sanitizeReason(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_REASON_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_REASON_LENGTH - 1)}…`;
}

export function detectFreeLimitError(
  payload: unknown,
  nowMs: number = Date.now(),
): FreeLimitDetection {
  if (payload === null || payload === undefined) {
    return { isRateLimit: false };
  }

  if (typeof payload === "string") {
    if (!textIndicatesRateLimit(payload)) {
      return { isRateLimit: false };
    }
    return {
      isRateLimit: true,
      reason: sanitizeReason(payload),
      cooldownMinutes: parseCooldownFromText(payload) ?? DEFAULT_COOLDOWN_MINUTES,
    };
  }

  const visited = new WeakSet<object>();
  let isRateLimit = false;
  let modelId: string | undefined;
  let providerId: string | undefined;
  let reason: string | undefined;
  let cooldownMinutes: number | undefined;

  const inspect = (node: unknown, depth: number): void => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === "string") {
      if (textIndicatesRateLimit(node)) {
        isRateLimit = true;
        reason ??= sanitizeReason(node);
      }
      // Support JSON-encoded response bodies containing retryAfterMs / retry_after
      if (node.trim().startsWith("{")) {
        try {
          const parsedBody: unknown = JSON.parse(node);
          inspect(parsedBody, depth + 1);
        } catch {
          // Ignore malformed JSON string bodies
        }
      }
      cooldownMinutes ??= parseCooldownFromText(node);
      return;
    }

    const obj = asRecord(node);
    if (!obj || visited.has(obj)) return;
    visited.add(obj);

    const extracted = extractModelAndProvider(obj);
    modelId ??= extracted.modelId;
    providerId ??= extracted.providerId;

    const errType = asNonEmptyString(obj.type);
    const errName = asNonEmptyString(obj.name);
    const status =
      typeof obj.status === "number"
        ? obj.status
        : typeof obj.statusCode === "number"
          ? obj.statusCode
          : typeof obj.code === "number"
            ? obj.code
            : undefined;

    if (
      errType === "provider.free-limit" ||
      errType === "FreeUsageLimitError" ||
      errName === "FreeUsageLimitError" ||
      status === 429
    ) {
      isRateLimit = true;
      if (errType === "provider.free-limit") {
        reason ??= "provider.free-limit (429)";
      } else if (errName === "FreeUsageLimitError" || errType === "FreeUsageLimitError") {
        reason ??= "FreeUsageLimitError (429)";
      } else if (status === 429) {
        reason ??= "HTTP 429 rate limit";
      }
    }

    const msg = asNonEmptyString(obj.message);
    if (msg) {
      if (textIndicatesRateLimit(msg)) {
        isRateLimit = true;
        reason = sanitizeReason(msg);
      }
      cooldownMinutes ??= parseCooldownFromText(msg);
    }

    cooldownMinutes ??= extractRetryAfterHeader(obj, nowMs);

    const nestedKeys = [
      "error",
      "data",
      "properties",
      "info",
      "part",
      "event",
      "response",
      "body",
      "cause",
    ];
    for (const key of nestedKeys) {
      if (key in obj) {
        inspect(obj[key], depth + 1);
      }
    }
  };

  inspect(payload, 0);

  if (!isRateLimit) {
    return { isRateLimit: false };
  }

  return {
    isRateLimit: true,
    modelId,
    providerId,
    reason: reason ?? "provider.free-limit (429)",
    cooldownMinutes: cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES,
  };
}

function isValidCooldownRecord(value: unknown): value is CooldownRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<CooldownRecord>;
  return (
    typeof r.modelId === "string" &&
    typeof r.providerId === "string" &&
    typeof r.triggeredAt === "number" &&
    typeof r.cooldownUntil === "number" &&
    typeof r.reason === "string" &&
    typeof r.source === "string"
  );
}

export class CooldownReporter {
  public readonly cooldownsStatePath: string;
  public readonly daemonUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  constructor(options: CooldownReporterOptions = {}) {
    this.cooldownsStatePath =
      options.cooldownsStatePath ?? resolvePreFlightPaths().cooldownsStatePath;
    this.daemonUrl = (
      options.daemonUrl ?? `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`
    ).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public loadCooldowns(): CooldownRecord[] {
    try {
      if (!fs.existsSync(this.cooldownsStatePath)) {
        return [];
      }
      const raw = fs.readFileSync(this.cooldownsStatePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(isValidCooldownRecord);
      }
      if (parsed && typeof parsed === "object") {
        const map = (parsed as { cooldowns?: unknown }).cooldowns;
        if (map && typeof map === "object" && !Array.isArray(map)) {
          return Object.values(map as Record<string, unknown>).filter(isValidCooldownRecord);
        }
      }
      return [];
    } catch {
      return [];
    }
  }

  public saveCooldowns(records: CooldownRecord[]): void {
    const cooldowns: Record<string, CooldownRecord> = {};
    for (const rec of records) {
      cooldowns[rec.modelId] = rec;
    }
    atomicWriteJson(this.cooldownsStatePath, {
      version: 1,
      cooldowns,
    });
  }

  public async reportIfRateLimited(
    payload: unknown,
    fallbackModel?: { modelId?: string; providerId?: string },
  ): Promise<CooldownRecord | null> {
    const now = this.nowFn();
    const detection = detectFreeLimitError(payload, now);
    if (!detection.isRateLimit) {
      return null;
    }

    const rawModelId = (detection.modelId ?? fallbackModel?.modelId)?.trim();
    if (!rawModelId) {
      // Do not pollute cooldowns.json with bogus "opencode/unknown" entries
      return null;
    }

    const inferredProvider = rawModelId.includes("/")
      ? rawModelId.slice(0, rawModelId.indexOf("/"))
      : undefined;
    const providerId =
      (detection.providerId ?? fallbackModel?.providerId ?? inferredProvider ?? "opencode").trim();
    const providerPrefix = `${providerId.toLowerCase()}/`;
    const modelId = rawModelId.toLowerCase().startsWith(providerPrefix)
      ? rawModelId
      : `${providerId}/${rawModelId}`;

    // Strict Antigravity isolation: never record or transmit Antigravity events.
    if (
      isAntigravityIdentifier(providerId) ||
      isAntigravityIdentifier(modelId)
    ) {
      return null;
    }

    const cooldownMinutes = clampCooldownMinutes(
      detection.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES,
    );
    const reason = detection.reason ?? "provider.free-limit (429)";
    const allExisting = this.loadCooldowns();
    const priorActive = allExisting.find(
      (entry) =>
        entry.cooldownUntil > now &&
        entry.modelId.toLowerCase() === modelId.toLowerCase() &&
        entry.providerId.toLowerCase() === providerId.toLowerCase(),
    );

    const proposedUntil = now + cooldownMinutes * 60_000;
    const isDuplicateWithinMinute = priorActive !== undefined && now - priorActive.triggeredAt < 60_000;
    // Never shorten an active cooldown when a weaker fallback (e.g. 30m) arrives for the same model
    const effectiveCooldownUntil = priorActive
      ? isDuplicateWithinMinute
        ? priorActive.cooldownUntil
        : Math.max(priorActive.cooldownUntil, proposedUntil)
      : proposedUntil;

    const record: CooldownRecord = {
      modelId,
      providerId,
      triggeredAt: isDuplicateWithinMinute ? priorActive.triggeredAt : now,
      cooldownUntil: effectiveCooldownUntil,
      reason,
      source: "opencode-plugin",
    };

    const existing = allExisting.filter(
      (entry) =>
        entry.cooldownUntil > now &&
        !(
          entry.modelId.toLowerCase() === modelId.toLowerCase() &&
          entry.providerId.toLowerCase() === providerId.toLowerCase()
        ),
    );
    existing.push(record);
    this.saveCooldowns(existing);

    const body: CooldownReportRequest = {
      modelId,
      providerId,
      reason,
      cooldownMinutes,
      source: "opencode-plugin",
    };

    try {
      await this.fetchFn(`${this.daemonUrl}/api/cooldowns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(1000),
      });
    } catch {
      // Daemon offline or unreachable: local state file is already updated.
    }

    return record;
  }
}
