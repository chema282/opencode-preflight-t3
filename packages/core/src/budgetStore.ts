import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  FIXED_TASK_CAP_LIMITS,
  type BudgetCapPercent,
  type CooldownRecord,
  type CooldownReportRequest,
  type ModelQuotaStats,
  type RegisterBudgetRequest,
  type TaskBudgetRecord,
} from "@opencode-preflight/shared";
import { resolvePreFlightPaths, type PreFlightPaths } from "@opencode-preflight/shared/paths";

const DEFAULT_COOLDOWN_MINUTES = 30;
const DEFAULT_BUDGET_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_STORED_BUDGETS = 100;

interface BudgetsStateFile {
  version: number;
  budgets: TaskBudgetRecord[];
}

interface CooldownsStateFile {
  version: number;
  cooldowns: Record<string, CooldownRecord>;
}

export interface UpdateBudgetUsageInput {
  tokensDelta?: number;
  stepsDelta?: number;
  tokensUsed?: number;
  stepsUsed?: number;
  status?: TaskBudgetRecord["status"];
  exceededReason?: string;
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function computeBudgetLimits(
  capPercent: BudgetCapPercent,
  _quotaStats?: ModelQuotaStats,
): { maxTokens: number | null; maxSteps: number | null } {
  if (capPercent === 0) {
    return { maxTokens: null, maxSteps: null };
  }
  const fixed = FIXED_TASK_CAP_LIMITS[capPercent];
  return { maxTokens: fixed.maxTokens, maxSteps: fixed.maxSteps };
}

function canonicalizeModelAndProvider(
  modelId: string,
  providerId?: string,
): { canonicalId: string; providerId: string } {
  const trimmed = modelId.trim();
  const explicitProv = providerId?.trim();
  if (explicitProv) {
    const prefix = `${explicitProv.toLowerCase()}/`;
    const canonicalId = trimmed.toLowerCase().startsWith(prefix)
      ? trimmed
      : `${explicitProv}/${trimmed}`;
    return { canonicalId, providerId: explicitProv };
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    return {
      canonicalId: trimmed,
      providerId: trimmed.slice(0, slashIdx),
    };
  }
  return {
    canonicalId: `opencode/${trimmed}`,
    providerId: "opencode",
  };
}

function budgetModelsMatch(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const slashA = normA.indexOf("/");
  const slashB = normB.indexOf("/");
  if (slashA !== -1 && slashB !== -1) {
    const provA = normA.slice(0, slashA);
    const provB = normB.slice(0, slashB);
    if (provA !== provB) return false;
  }
  const tailA = slashA !== -1 ? normA.slice(slashA + 1) : normA;
  const tailB = slashB !== -1 ? normB.slice(slashB + 1) : normB;
  return tailA === tailB;
}

export class BudgetAndCooldownStore {
  private readonly paths: Pick<PreFlightPaths, "budgetsStatePath" | "cooldownsStatePath">;

  constructor(paths: Pick<PreFlightPaths, "budgetsStatePath" | "cooldownsStatePath"> = resolvePreFlightPaths()) {
    this.paths = paths;
  }

  private loadBudgets(): TaskBudgetRecord[] {
    const file = readJsonFile<BudgetsStateFile | TaskBudgetRecord[]>(this.paths.budgetsStatePath);
    if (!file) return [];
    if (Array.isArray(file)) return file;
    if (!Array.isArray(file.budgets)) return [];
    return file.budgets;
  }

  private saveBudgets(budgets: TaskBudgetRecord[]): void {
    const trimmed = budgets.slice(-MAX_STORED_BUDGETS);
    writeJsonAtomic(this.paths.budgetsStatePath, {
      version: 1,
      budgets: trimmed,
    } satisfies BudgetsStateFile);
  }

  private loadCooldowns(): Record<string, CooldownRecord> {
    const file = readJsonFile<CooldownsStateFile>(this.paths.cooldownsStatePath);
    if (!file || !file.cooldowns || typeof file.cooldowns !== "object") return {};
    return file.cooldowns;
  }

  private saveCooldowns(cooldowns: Record<string, CooldownRecord>): void {
    writeJsonAtomic(this.paths.cooldownsStatePath, {
      version: 1,
      cooldowns,
    } satisfies CooldownsStateFile);
  }

  registerBudget(
    req: RegisterBudgetRequest,
    quotaStats?: ModelQuotaStats,
    nowMs: number = Date.now(),
  ): TaskBudgetRecord {
    const budgets = this.loadBudgets();

    // Supersede any existing active or previously exceeded budget for the same session, thread,
    // or exceeded budget for the same model (when plugin recorded exceeded by sessionId without threadId).
    for (const existing of budgets) {
      if (existing.status !== "active" && existing.status !== "exceeded") continue;
      const sameSession = Boolean(req.sessionId && existing.sessionId === req.sessionId);
      const sameThread = Boolean(req.threadId && existing.threadId === req.threadId);
      const exceededSameModel =
        existing.status === "exceeded" && budgetModelsMatch(existing.modelId, req.modelId);
      if (sameSession || sameThread || exceededSameModel) {
        existing.status = "cancelled";
        existing.updatedAt = nowMs;
      }
    }

    const { maxTokens, maxSteps } = computeBudgetLimits(req.capPercent, quotaStats);

    const record: TaskBudgetRecord = {
      id: crypto.randomUUID(),
      sessionId: req.sessionId,
      threadId: req.threadId,
      modelId: req.modelId.trim(),
      capPercent: req.capPercent,
      maxTokens,
      maxSteps,
      tokensUsed: 0,
      stepsUsed: 0,
      status: "active",
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + DEFAULT_BUDGET_TTL_MS,
    };

    budgets.push(record);
    this.saveBudgets(budgets);
    return record;
  }

  listBudgets(): TaskBudgetRecord[] {
    return this.loadBudgets();
  }

  getActiveBudget(
    sessionId?: string,
    modelId?: string,
    nowMs: number = Date.now(),
  ): TaskBudgetRecord | null {
    const budgets = this.loadBudgets();
    // Pass 1: exact sessionId match first (newest first)
    if (sessionId) {
      for (let i = budgets.length - 1; i >= 0; i -= 1) {
        const b = budgets[i]!;
        if (b.status !== "active" || b.expiresAt <= nowMs) continue;
        if (b.sessionId !== sessionId) continue;
        if (modelId && !budgetModelsMatch(b.modelId, modelId)) continue;
        return b;
      }
    }
    // Pass 2: unassigned active budget matching modelId (newest first)
    for (let i = budgets.length - 1; i >= 0; i -= 1) {
      const b = budgets[i]!;
      if (b.status !== "active" || b.expiresAt <= nowMs) continue;
      if (sessionId && b.sessionId && b.sessionId !== sessionId) continue;
      if (modelId && !budgetModelsMatch(b.modelId, modelId)) continue;
      return b;
    }
    return null;
  }

  updateBudgetUsage(
    budgetId: string,
    update: UpdateBudgetUsageInput,
    nowMs: number = Date.now(),
  ): TaskBudgetRecord | null {
    const budgets = this.loadBudgets();
    const target = budgets.find((b) => b.id === budgetId);
    if (!target) return null;

    if (typeof update.tokensUsed === "number" && Number.isFinite(update.tokensUsed)) {
      target.tokensUsed = Math.max(0, Math.round(update.tokensUsed));
    } else if (typeof update.tokensDelta === "number" && Number.isFinite(update.tokensDelta)) {
      target.tokensUsed = Math.max(0, target.tokensUsed + Math.round(update.tokensDelta));
    }

    if (typeof update.stepsUsed === "number" && Number.isFinite(update.stepsUsed)) {
      target.stepsUsed = Math.max(0, Math.round(update.stepsUsed));
    } else if (typeof update.stepsDelta === "number" && Number.isFinite(update.stepsDelta)) {
      target.stepsUsed = Math.max(0, target.stepsUsed + Math.round(update.stepsDelta));
    }

    const validStatuses = new Set<TaskBudgetRecord["status"]>([
      "active",
      "completed",
      "exceeded",
      "cancelled",
    ]);
    if (update.status && validStatuses.has(update.status)) {
      // Never allow external reports to reactivate an already exceeded/cancelled budget
      const canTransition =
        target.status === "active" ||
        update.status === target.status ||
        (target.status === "completed" && update.status === "exceeded");
      if (canTransition) {
        target.status = update.status;
      }
    }
    if (typeof update.exceededReason === "string" && update.exceededReason.trim().length > 0) {
      target.exceededReason = update.exceededReason.trim().slice(0, 300);
    }

    if (target.status === "active") {
      if (target.maxTokens !== null && target.tokensUsed >= target.maxTokens) {
        target.status = "exceeded";
        target.exceededReason ??= `Tope de tokens alcanzado (${target.tokensUsed}/${target.maxTokens}).`;
      } else if (target.maxSteps !== null && target.stepsUsed >= target.maxSteps) {
        target.status = "exceeded";
        target.exceededReason ??= `Tope de pasos alcanzado (${target.stepsUsed}/${target.maxSteps}).`;
      }
    }

    target.updatedAt = nowMs;
    this.saveBudgets(budgets);
    return target;
  }

  recordCooldown(
    req: CooldownReportRequest,
    nowMs: number = Date.now(),
  ): CooldownRecord {
    const cooldowns = this.getActiveCooldowns(nowMs);
    const { canonicalId, providerId } = canonicalizeModelAndProvider(
      req.modelId.slice(0, 160),
      typeof req.providerId === "string" ? req.providerId.slice(0, 80) : undefined,
    );

    if (/antigravity/i.test(canonicalId) || /antigravity/i.test(providerId)) {
      throw new Error("Antigravity models are isolated and cannot be placed in cooldown.");
    }

    const mins =
      typeof req.cooldownMinutes === "number" &&
      Number.isFinite(req.cooldownMinutes) &&
      req.cooldownMinutes > 0
        ? Math.min(24 * 60, Math.max(1, Math.round(req.cooldownMinutes)))
        : DEFAULT_COOLDOWN_MINUTES;

    const existing = cooldowns[canonicalId];
    const proposedUntil = nowMs + mins * 60_000;
    const isDuplicateWithinMinute = existing !== undefined && nowMs - existing.triggeredAt < 60_000;
    const safeReason =
      typeof req.reason === "string" && req.reason.trim().length > 0
        ? req.reason.trim().slice(0, 240)
        : "provider.free-limit (429)";
    const record: CooldownRecord = {
      modelId: canonicalId,
      providerId,
      triggeredAt: isDuplicateWithinMinute ? existing.triggeredAt : nowMs,
      cooldownUntil: existing
        ? isDuplicateWithinMinute
          ? existing.cooldownUntil
          : Math.max(existing.cooldownUntil, proposedUntil)
        : proposedUntil,
      reason: safeReason,
      source: req.source === "manual" ? "manual" : "opencode-plugin",
    };

    cooldowns[canonicalId] = record;
    this.saveCooldowns(cooldowns);
    return record;
  }

  clearCooldown(modelId: string, nowMs: number = Date.now()): boolean {
    const cooldowns = this.getActiveCooldowns(nowMs);
    const target = modelId.trim();
    const targetLower = target.toLowerCase();
    let removed = false;

    for (const key of Object.keys(cooldowns)) {
      const rec = cooldowns[key]!;
      const shortId = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
      if (
        key.toLowerCase() === targetLower ||
        shortId.toLowerCase() === targetLower ||
        rec.modelId.toLowerCase() === targetLower
      ) {
        delete cooldowns[key];
        removed = true;
      }
    }

    if (removed) {
      this.saveCooldowns(cooldowns);
    }
    return removed;
  }

  getActiveCooldowns(nowMs: number = Date.now()): Record<string, CooldownRecord> {
    const raw = this.loadCooldowns();
    const active: Record<string, CooldownRecord> = {};
    for (const [key, rec] of Object.entries(raw)) {
      if (rec && typeof rec.cooldownUntil === "number" && rec.cooldownUntil > nowMs) {
        active[key] = rec;
      }
    }
    return active;
  }
}
