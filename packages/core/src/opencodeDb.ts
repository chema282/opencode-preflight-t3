import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  FORBIDDEN_OPENCODE_DB_TABLES,
  type ModelQuotaStats,
} from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";

/** Explicit allowlist of tables that this module is permitted to read in opencode.db */
export const ALLOWED_OPENCODE_DB_TABLES = new Set<string>([
  "session_message",
  "session_v2",
]);

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_CEILING_TOKENS = 750_000;
const MIN_CALIBRATED_CEILING = 250_000;
const MAX_CALIBRATED_CEILING = 20_000_000;
const MIN_OBSERVED_TOKENS_FOR_CALIBRATION = 25_000;
const CACHE_READ_WEIGHT = 0.25;

export interface QuotaRemainingEstimate {
  /** 0..100; 0 when in cooldown or when the local estimate is exhausted */
  remainingPct: number;
  /**
   * True when the rolling-window usage has reached/exceeded the estimated
   * ceiling while the provider has not returned a 429. Previously this case
   * was clamped to a misleading hardcoded "1%".
   */
  estimatedExhausted: boolean;
}

/**
 * Compute the optimistic-pessimistic local quota estimate shown in the UI.
 * Never invents a fake minimum: if the inferred ceiling is surpassed without
 * a real 429 (stale calibration / different provider window), report
 * `estimatedExhausted` with 0% instead of a misleading "1% remaining".
 */
export function computeQuotaRemainingEstimate(
  windowTokensUsed: number,
  estimatedCeilingTokens: number,
  inCooldown: boolean,
): QuotaRemainingEstimate {
  if (inCooldown) return { remainingPct: 0, estimatedExhausted: false };
  const ceiling = Math.max(1, estimatedCeilingTokens);
  const rawPct = Math.round((1 - windowTokensUsed / ceiling) * 100);
  if (rawPct <= 0) return { remainingPct: 0, estimatedExhausted: true };
  return { remainingPct: clamp(rawPct, 1, 100), estimatedExhausted: false };
}

interface DbReadCacheEntry {
  signature: string;
  nowMs: number;
  windowMs: number;
  defaultCooldownMs: number;
  result: Record<string, ModelQuotaStats>;
}

const dbReadCache = new Map<string, DbReadCacheEntry>();

function computeDbFileSignature(dbPath: string): string | null {
  try {
    const main = fs.statSync(dbPath);
    let walSig = "0:0";
    try {
      const wal = fs.statSync(`${dbPath}-wal`);
      walSig = `${wal.size}:${wal.mtimeMs}`;
    } catch {
      // No WAL file present
    }
    return `${main.size}:${main.mtimeMs}|${walSig}`;
  } catch {
    return null;
  }
}

const SAFE_READ_QUERY =
  "SELECT type, time_created, data FROM session_message WHERE type IN ('assistant', 'idle') ORDER BY time_created ASC";

interface RawSessionMessageRow {
  type: string;
  time_created: number;
  data: string;
}

interface ParsedAssistantData {
  model?: {
    id?: string;
    providerID?: string;
    variant?: string;
  };
  modelID?: string;
  providerID?: string;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: {
      read?: number;
      write?: number;
    };
  };
  time?: {
    created?: number;
    firstToken?: number;
    streamed?: number;
    completed?: number;
  };
  finish?: string;
  outcome?: string;
  error?: {
    type?: string;
    status?: number;
    statusCode?: number;
    message?: string;
    retryAfterMs?: number;
    response?: {
      body?: string;
      headers?: Record<string, string>;
    };
  };
}

interface TokenEvent {
  timestamp: number;
  effectiveTokens: number;
}

interface CalibratedCeilingSample {
  tokens: number;
  at: number;
}

interface ModelAccumulator {
  canonicalId: string;
  providerId: string;
  shortId: string;
  tokenEvents: TokenEvent[];
  calibratedCeilings: CalibratedCeilingSample[];
  rateLimitHits: number;
  latestCooldownUntil?: number;
  ttftSamples: number[];
  durationSamples: number[];
  successCount: number;
  outcomeCount: number;
  sampleCount: number;
  lastUsedAt?: number;
  last429At?: number;
}

export interface ReadOpenCodeDbOptions {
  nowMs?: number;
  windowMs?: number;
  defaultCooldownMs?: number;
}

/**
 * Security guard enforcing strictly read-only SELECT queries against allowlisted tables only.
 * Throws immediately if any forbidden table (credential, env_secret, account, etc.) or mutating SQL is detected.
 */
export function assertSafeSql(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Error("Empty SQL query is not permitted.");
  }

  // Strip string literals when scanning for keywords/statements
  const withoutStrings = trimmed.replace(/'(?:''|[^'])*'/g, "''");

  // Disallow multiple statements
  const statements = withoutStrings
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statements.length !== 1) {
    throw new Error("Multi-statement SQL queries are not permitted.");
  }

  const single = statements[0]!;
  if (!/^SELECT\b/i.test(single)) {
    throw new Error("Only read-only SELECT queries are permitted against opencode.db.");
  }

  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i.test(single)) {
    throw new Error("Mutating or administrative SQL statements are not permitted.");
  }

  for (const forbidden of FORBIDDEN_OPENCODE_DB_TABLES) {
    const regex = new RegExp(`\\b${escapeRegExp(forbidden)}\\b`, "i");
    if (regex.test(trimmed)) {
      throw new Error(`Access to forbidden table "${forbidden}" in opencode.db is strictly prohibited.`);
    }
  }

  // Verify every table referenced in FROM / JOIN clauses is in the explicit allowlist
  const tableRefRegex = /\b(?:FROM|JOIN)\s+[`"[]?([a-zA-Z_][a-zA-Z0-9_]*)[`"\]]?/gi;
  let match: RegExpExecArray | null;
  let foundTable = false;
  while ((match = tableRefRegex.exec(single)) !== null) {
    foundTable = true;
    const tableName = match[1]?.toLowerCase() ?? "";
    if (!ALLOWED_OPENCODE_DB_TABLES.has(tableName)) {
      throw new Error(`Table "${tableName}" is not in ALLOWED_OPENCODE_DB_TABLES.`);
    }
  }

  if (!foundTable) {
    throw new Error("SQL query must explicitly reference an allowlisted table.");
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRateLimitError(err: ParsedAssistantData["error"]): boolean {
  if (!err) return false;
  if (err.type === "provider.free-limit" || err.status === 429 || err.statusCode === 429) return true;
  if (typeof err.message === "string" && /\b(free usage limit|rate limit|429)\b/i.test(err.message)) {
    return true;
  }
  return false;
}

function parseRetryAfterHeaderValue(value: string, nowMs: number): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.round(secs * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return dateMs - nowMs;
  }
  return undefined;
}

function parseJsonRetryAfterMs(raw: string | undefined, nowMs: number): number | undefined {
  if (!raw || !raw.trim().startsWith("{")) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const msCandidate = obj.retryAfterMs ?? obj.retry_after_ms;
    if (typeof msCandidate === "number" && Number.isFinite(msCandidate) && msCandidate > 0) {
      return Math.round(msCandidate);
    }
    const secCandidate = obj.retryAfter ?? obj.retry_after;
    if (typeof secCandidate === "number" && Number.isFinite(secCandidate) && secCandidate > 0) {
      return secCandidate > 10_000 ? Math.round(secCandidate) : Math.round(secCandidate * 1000);
    }
    if (typeof secCandidate === "string") {
      return parseRetryAfterHeaderValue(secCandidate, nowMs);
    }
  } catch {
    // Not valid JSON
  }
  return undefined;
}

function extractCooldownMs(
  err: ParsedAssistantData["error"],
  defaultCooldownMs: number,
  nowMs: number = Date.now(),
): number {
  const MIN_MS = 60_000;
  const MAX_MS = 24 * 60 * 60 * 1000;

  if (typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0) {
    return clamp(Math.round(err.retryAfterMs), MIN_MS, MAX_MS);
  }

  const headers = err?.response?.headers;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "retry-after" && typeof v === "string") {
        const parsedMs = parseRetryAfterHeaderValue(v, nowMs);
        if (parsedMs !== undefined) {
          return clamp(parsedMs, MIN_MS, MAX_MS);
        }
      }
    }
  }

  const bodyMs = parseJsonRetryAfterMs(err?.response?.body, nowMs);
  if (bodyMs !== undefined) {
    return clamp(bodyMs, MIN_MS, MAX_MS);
  }

  const text = `${err?.message ?? ""} ${err?.response?.body ?? ""}`;
  const durMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(h(?:ours?|oras?)?|min(?:utes?|utos?)?|m|s(?:ec(?:onds?|undos?)?|eg)?)\b/i);
  if (durMatch?.[1] && durMatch[2]) {
    const amount = Number.parseFloat(durMatch[1].replace(",", "."));
    const unit = durMatch[2].toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      const ms = unit.startsWith("h")
        ? amount * 3_600_000
        : unit.startsWith("s")
          ? amount * 1_000
          : amount * 60_000;
      return clamp(Math.round(ms), MIN_MS, MAX_MS);
    }
  }

  return defaultCooldownMs;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  const a = sorted[mid - 1];
  const b = sorted[mid];
  if (a === undefined || b === undefined) return undefined;
  return Math.round((a + b) / 2);
}

function getOrCreateAccumulator(
  map: Map<string, ModelAccumulator>,
  providerId: string,
  shortId: string,
): ModelAccumulator {
  const canonicalId = providerId ? `${providerId}/${shortId}` : shortId;
  let acc = map.get(canonicalId);
  if (!acc) {
    acc = {
      canonicalId,
      providerId: providerId || "opencode",
      shortId,
      tokenEvents: [],
      calibratedCeilings: [],
      rateLimitHits: 0,
      ttftSamples: [],
      durationSamples: [],
      successCount: 0,
      outcomeCount: 0,
      sampleCount: 0,
    };
    map.set(canonicalId, acc);
  }
  return acc;
}

function record429OnAccumulator(
  acc: ModelAccumulator,
  eventTime: number,
  err: ParsedAssistantData["error"],
  windowMs: number,
  defaultCooldownMs: number,
): void {
  // Avoid double-counting paired assistant + idle rows emitted milliseconds apart for the same 429
  if (acc.last429At !== undefined && Math.abs(eventTime - acc.last429At) < 5_000) {
    const cooldownMs = extractCooldownMs(err, defaultCooldownMs, eventTime);
    const candidateUntil = eventTime + cooldownMs;
    if (acc.latestCooldownUntil === undefined || candidateUntil > acc.latestCooldownUntil) {
      acc.latestCooldownUntil = candidateUntil;
    }
    return;
  }

  acc.rateLimitHits += 1;
  acc.last429At = eventTime;

  const windowStart = eventTime - windowMs;
  let windowSum = 0;
  for (const ev of acc.tokenEvents) {
    if (ev.timestamp >= windowStart && ev.timestamp <= eventTime) {
      windowSum += ev.effectiveTokens;
    }
  }

  if (windowSum >= MIN_OBSERVED_TOKENS_FOR_CALIBRATION) {
    acc.calibratedCeilings.push({
      tokens: clamp(Math.round(windowSum), MIN_CALIBRATED_CEILING, MAX_CALIBRATED_CEILING),
      at: eventTime,
    });
  }

  const cooldownMs = extractCooldownMs(err, defaultCooldownMs, eventTime);
  const cooldownUntil = eventTime + cooldownMs;
  if (acc.latestCooldownUntil === undefined || cooldownUntil > acc.latestCooldownUntil) {
    acc.latestCooldownUntil = cooldownUntil;
  }
}

export function readOpenCodeDbMetrics(
  dbPath: string = resolvePreFlightPaths().opencodeDbPath,
  options: ReadOpenCodeDbOptions = {},
): Record<string, ModelQuotaStats> {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const defaultCooldownMs = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;

  if (!dbPath || !fs.existsSync(dbPath)) {
    return {};
  }

  const fileSignature = computeDbFileSignature(dbPath);
  if (fileSignature) {
    const cached = dbReadCache.get(dbPath);
    if (
      cached &&
      cached.signature === fileSignature &&
      cached.windowMs === windowMs &&
      cached.defaultCooldownMs === defaultCooldownMs &&
      Math.abs(cached.nowMs - nowMs) < 2_000
    ) {
      return cached.result;
    }
  }

  assertSafeSql(SAFE_READ_QUERY);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows = db.prepare(SAFE_READ_QUERY).all() as unknown as RawSessionMessageRow[];

    const accMap = new Map<string, ModelAccumulator>();
    let lastAssistantAcc: ModelAccumulator | undefined;
    let lastAssistantTime = 0;

    for (const row of rows) {
      if (!row || typeof row.data !== "string") continue;

      let data: ParsedAssistantData;
      try {
        data = JSON.parse(row.data) as ParsedAssistantData;
      } catch {
        continue;
      }

      const eventTime =
        typeof data.time?.created === "number" && Number.isFinite(data.time.created)
          ? data.time.created
          : typeof row.time_created === "number" && Number.isFinite(row.time_created)
            ? row.time_created
            : 0;

      if (row.type === "assistant") {
        const rawShortId = (data.model?.id ?? data.modelID)?.trim();
        if (!rawShortId) continue;
        let providerId = (data.model?.providerID ?? data.providerID)?.trim();
        let shortId = rawShortId;
        if (!providerId && rawShortId.includes("/")) {
          const slash = rawShortId.indexOf("/");
          providerId = rawShortId.slice(0, slash);
          shortId = rawShortId.slice(slash + 1);
        }
        providerId = providerId || "opencode";
        if (
          providerId.toLowerCase() === "opencode" &&
          shortId.toLowerCase().startsWith("opencode/")
        ) {
          shortId = shortId.slice("opencode/".length);
        }
        const acc = getOrCreateAccumulator(accMap, providerId, shortId);

        acc.sampleCount += 1;
        if (eventTime > 0 && (acc.lastUsedAt === undefined || eventTime > acc.lastUsedAt)) {
          acc.lastUsedAt = eventTime;
        }

        if (data.tokens) {
          const input = typeof data.tokens.input === "number" ? Math.max(0, data.tokens.input) : 0;
          const output = typeof data.tokens.output === "number" ? Math.max(0, data.tokens.output) : 0;
          const reasoning =
            typeof data.tokens.reasoning === "number" ? Math.max(0, data.tokens.reasoning) : 0;
          const cacheRead =
            typeof data.tokens.cache?.read === "number" ? Math.max(0, data.tokens.cache.read) : 0;
          const effectiveTokens = Math.round(
            input + output + reasoning + cacheRead * CACHE_READ_WEIGHT,
          );
          if (effectiveTokens > 0 && eventTime > 0) {
            acc.tokenEvents.push({ timestamp: eventTime, effectiveTokens });
          }
        }

        if (data.time) {
          const created = data.time.created;
          const firstToken = data.time.firstToken;
          const completed = data.time.completed;
          if (typeof created === "number" && typeof firstToken === "number") {
            const ttft = firstToken - created;
            if (ttft > 0 && ttft < 300_000) {
              acc.ttftSamples.push(ttft);
            }
          }
          if (typeof created === "number" && typeof completed === "number") {
            const dur = completed - created;
            if (dur > 0 && dur < 600_000) {
              acc.durationSamples.push(dur);
            }
          }
        }

        const finish = data.finish?.toLowerCase();
        const outcome = data.outcome?.toLowerCase();
        if (finish && finish !== "aborted" && finish !== "interrupted") {
          acc.outcomeCount += 1;
          if (finish !== "error" && outcome !== "error" && !data.error) {
            acc.successCount += 1;
          }
        } else if (!finish && (outcome === "error" || Boolean(data.error))) {
          acc.outcomeCount += 1;
        }

        if (isRateLimitError(data.error) && eventTime > 0) {
          record429OnAccumulator(acc, eventTime, data.error, windowMs, defaultCooldownMs);
        }

        lastAssistantAcc = acc;
        lastAssistantTime = eventTime;
      } else if (row.type === "idle") {
        if (isRateLimitError(data.error) && eventTime > 0) {
          const rawIdleId = (data.model?.id ?? data.modelID)?.trim();
          let targetAcc: ModelAccumulator | undefined;
          if (rawIdleId) {
            let idleProviderId = (data.model?.providerID ?? data.providerID)?.trim();
            let idleShortId = rawIdleId;
            if (!idleProviderId && rawIdleId.includes("/")) {
              const slash = rawIdleId.indexOf("/");
              idleProviderId = rawIdleId.slice(0, slash);
              idleShortId = rawIdleId.slice(slash + 1);
            }
            idleProviderId = idleProviderId || "opencode";
            if (
              idleProviderId.toLowerCase() === "opencode" &&
              idleShortId.toLowerCase().startsWith("opencode/")
            ) {
              idleShortId = idleShortId.slice("opencode/".length);
            }
            targetAcc = getOrCreateAccumulator(accMap, idleProviderId, idleShortId);
          } else if (lastAssistantAcc && Math.abs(eventTime - lastAssistantTime) <= 15_000) {
            targetAcc = lastAssistantAcc;
          }
          if (targetAcc) {
            record429OnAccumulator(targetAcc, eventTime, data.error, windowMs, defaultCooldownMs);
          }
        }
      }
    }

    const result: Record<string, ModelQuotaStats> = {};
    const rollingStart = nowMs - windowMs;

    for (const acc of accMap.values()) {
      let windowTokensUsed = 0;
      for (const ev of acc.tokenEvents) {
        if (ev.timestamp >= rollingStart && ev.timestamp <= nowMs) {
          windowTokensUsed += ev.effectiveTokens;
        }
      }

      // A 429 from days ago describes a limit that already reset. Only
      // calibrations inside the active rolling window are valid ceilings;
      // otherwise a stale 429 would freeze the pill on "exhausted"/"1%" while
      // the provider keeps serving millions of tokens.
      const activeCalibrations = acc.calibratedCeilings
        .filter((c) => c.at >= rollingStart && c.at <= nowMs)
        .map((c) => c.tokens);
      const calibratedFrom429 = activeCalibrations.length > 0;
      // Never auto-inflate a fake provisional ceiling (which produced a permanent "29%").
      // Keep DEFAULT_CEILING_TOKENS only as a static internal reference when uncalibrated.
      const estimatedCeilingTokens = calibratedFrom429
        ? (median(activeCalibrations) ?? DEFAULT_CEILING_TOKENS)
        : DEFAULT_CEILING_TOKENS;

      const inCooldown =
        acc.latestCooldownUntil !== undefined && acc.latestCooldownUntil > nowMs;
      const cooldownUntil = inCooldown ? acc.latestCooldownUntil : undefined;
      const cooldownMinutesRemaining =
        inCooldown && cooldownUntil !== undefined
          ? Math.max(1, Math.ceil((cooldownUntil - nowMs) / 60_000))
          : undefined;

      // Zero invented percentages: free models without a real quota API report hasRealQuota=false
      // and remainingPct=0 (except if calibrated from an active rolling-window 429).
      const hasRealQuota = false;
      const quotaEstimate = calibratedFrom429
        ? computeQuotaRemainingEstimate(windowTokensUsed, estimatedCeilingTokens, inCooldown)
        : { remainingPct: 0, estimatedExhausted: false };

      const stepTokenSamples = acc.tokenEvents
        .map((ev) => ev.effectiveTokens)
        .filter((v) => v > 0);

      const stats: ModelQuotaStats = {
        modelId: acc.canonicalId,
        providerId: acc.providerId,
        hasRealQuota,
        remainingPct: quotaEstimate.remainingPct,
        estimatedExhausted: quotaEstimate.estimatedExhausted,
        windowTokensUsed,
        estimatedCeilingTokens,
        calibratedFrom429,
        rateLimitHits: acc.rateLimitHits,
        inCooldown,
        cooldownUntil,
        cooldownMinutesRemaining,
        medianTtftMs: median(acc.ttftSamples),
        medianDurationMs: median(acc.durationSamples),
        medianStepTokens: median(stepTokenSamples),
        successRate:
          acc.outcomeCount > 0
            ? Math.round((acc.successCount / acc.outcomeCount) * 1000) / 1000
            : undefined,
        sampleCount: acc.sampleCount,
        lastUsedAt: acc.lastUsedAt,
      };

      result[acc.canonicalId] = stats;
      if (!(acc.shortId in result)) {
        result[acc.shortId] = stats;
      }
    }

    if (fileSignature) {
      dbReadCache.set(dbPath, {
        signature: fileSignature,
        nowMs,
        windowMs,
        defaultCooldownMs,
        result,
      });
    }

    return result;
  } catch {
    return dbReadCache.get(dbPath)?.result ?? {};
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}
