import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatTaskCapLabel, type TaskBudgetRecord } from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";

export interface BudgetGuardOptions {
  budgetsStatePath?: string;
  nowFn?: () => number;
  onAbort?: (
    sessionId: string,
    reason: string,
    budget: TaskBudgetRecord,
  ) => Promise<void> | void;
  onNotify?: (
    message: string,
    budget: TaskBudgetRecord,
  ) => Promise<void> | void;
}

export interface TurnConsumptionInput {
  sessionId: string;
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  stepIncrement?: number;
}

export interface TurnConsumptionResult {
  exceeded: boolean;
  reason?: string;
  budget: TaskBudgetRecord | null;
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors after write/rename failure.
    }
    throw err;
  }
}

export function isAntigravityIdentifier(value: string | undefined | null): boolean {
  if (!value) return false;
  return value.trim().toLowerCase().includes("antigravity");
}

function normalizeModelId(value: string | undefined | null): string {
  return (value ?? "").trim().toLowerCase();
}

function stripProviderPrefix(id: string): string {
  const slashIdx = id.indexOf("/");
  return slashIdx >= 0 ? id.slice(slashIdx + 1) : id;
}

function modelBasename(id: string): string {
  const slashIdx = id.lastIndexOf("/");
  return slashIdx >= 0 ? id.slice(slashIdx + 1) : id;
}

export function modelsMatch(a: string | undefined, b: string | undefined): boolean {
  const normA = normalizeModelId(a);
  const normB = normalizeModelId(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  // If both IDs have explicit, different provider prefixes (e.g. opencode/... vs nvidia/...), never match
  // unless one is a sub-provider slug matching the tail of the other (e.g. nvidia/z-ai/glm-5.3 vs z-ai/glm-5.3).
  const slashA = normA.indexOf("/");
  const slashB = normB.indexOf("/");
  if (slashA > 0 && slashB > 0) {
    const provA = normA.slice(0, slashA);
    const provB = normB.slice(0, slashB);
    if (provA !== provB) {
      const stripA = stripProviderPrefix(normA);
      const stripB = stripProviderPrefix(normB);
      if (stripA === normB || stripB === normA) {
        return true;
      }
      return false;
    }
  }

  const stripA = stripProviderPrefix(normA);
  const stripB = stripProviderPrefix(normB);
  if (stripA === stripB) return true;

  return modelBasename(normA) === modelBasename(normB);
}

function isValidBudgetRecord(value: unknown): value is TaskBudgetRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<TaskBudgetRecord>;
  return (
    typeof r.id === "string" &&
    typeof r.modelId === "string" &&
    typeof r.capPercent === "number" &&
    typeof r.tokensUsed === "number" &&
    typeof r.stepsUsed === "number" &&
    typeof r.status === "string" &&
    typeof r.expiresAt === "number"
  );
}

function sortByRecency(records: TaskBudgetRecord[]): TaskBudgetRecord[] {
  return [...records].sort((a, b) => {
    const updatedDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    if (updatedDiff !== 0) return updatedDiff;
    return (b.createdAt ?? 0) - (a.createdAt ?? 0);
  });
}

export class BudgetGuard {
  public readonly budgetsStatePath: string;
  private readonly nowFn: () => number;
  private readonly onAbort?: BudgetGuardOptions["onAbort"];
  private readonly onNotify?: BudgetGuardOptions["onNotify"];

  constructor(options: BudgetGuardOptions = {}) {
    this.budgetsStatePath =
      options.budgetsStatePath ?? resolvePreFlightPaths().budgetsStatePath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onAbort = options.onAbort;
    this.onNotify = options.onNotify;
  }

  public loadBudgets(): TaskBudgetRecord[] {
    try {
      if (!fs.existsSync(this.budgetsStatePath)) {
        return [];
      }
      const raw = fs.readFileSync(this.budgetsStatePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { budgets?: unknown }).budgets)
          ? (parsed as { budgets: unknown[] }).budgets
          : [];
      return list.filter(isValidBudgetRecord);
    } catch {
      return [];
    }
  }

  public saveBudgets(records: TaskBudgetRecord[]): void {
    const now = this.nowFn();
    const pruned = records
      .filter((r) => r.expiresAt > now)
      .slice(-100);
    atomicWriteJson(this.budgetsStatePath, {
      version: 1,
      budgets: pruned,
    });
  }

  public findActiveBudget(
    sessionId: string | undefined,
    modelId: string | undefined,
    parentSessionId?: string,
  ): TaskBudgetRecord | null {
    if (isAntigravityIdentifier(modelId)) {
      return null;
    }

    const now = this.nowFn();
    const records = this.loadBudgets();
    const activeNonExpired = records.filter(
      (r) =>
        r.status === "active" &&
        r.expiresAt > now &&
        !isAntigravityIdentifier(r.modelId),
    );

    const boundMatch = sessionId
      ? sortByRecency(activeNonExpired.filter((r) => r.sessionId === sessionId))[0]
      : undefined;

    // Subagent inheritance: if child session has no direct budget, inherit its parent session's active budget
    const parentMatch =
      !boundMatch && parentSessionId
        ? sortByRecency(activeNonExpired.filter((r) => r.sessionId === parentSessionId))[0]
        : undefined;

    // Only auto-bind unassigned budgets created recently (within 5 min) so stale orphaned budgets never hijack later sessions
    const UNASSIGNED_BIND_WINDOW_MS = 5 * 60 * 1000;
    const unassignedMatch = modelId
      ? sortByRecency(
          activeNonExpired.filter(
            (r) =>
              (!r.sessionId || r.sessionId.trim() === "") &&
              now - r.createdAt <= UNASSIGNED_BIND_WINDOW_MS &&
              modelsMatch(r.modelId, modelId),
          ),
        )[0]
      : undefined;

    if (boundMatch) {
      // If user registered a newer unassigned budget for this model, supersede the older bound one
      if (unassignedMatch && unassignedMatch.createdAt > boundMatch.createdAt && sessionId) {
        boundMatch.status = "cancelled";
        boundMatch.updatedAt = now;
        unassignedMatch.sessionId = sessionId;
        unassignedMatch.updatedAt = now;
        this.saveBudgets(records);
        return unassignedMatch;
      }
      if (!modelId || modelsMatch(boundMatch.modelId, modelId)) {
        return boundMatch;
      }
    }

    if (parentMatch) {
      return parentMatch;
    }

    if (unassignedMatch) {
      if (sessionId) {
        unassignedMatch.sessionId = sessionId;
        unassignedMatch.updatedAt = now;
        this.saveBudgets(records);
      }
      return unassignedMatch;
    }

    return null;
  }

  public getExceededBudget(
    sessionId: string | undefined,
    modelId?: string,
    parentSessionId?: string,
  ): TaskBudgetRecord | null {
    if (!sessionId) return null;
    if (isAntigravityIdentifier(modelId)) return null;

    const now = this.nowFn();
    const records = this.loadBudgets();
    const exceededMatches = sortByRecency(
      records.filter(
        (r) =>
          (r.sessionId === sessionId ||
            (Boolean(parentSessionId) && r.sessionId === parentSessionId)) &&
          r.status === "exceeded" &&
          r.expiresAt > now &&
          !isAntigravityIdentifier(r.modelId),
      ),
    );
    const latestExceeded = exceededMatches[0];
    if (!latestExceeded) return null;

    const effectiveModelId = modelId ?? latestExceeded.modelId;

    // If the user registered a NEWER active budget (compared against immutable createdAt, NOT mutable updatedAt),
    // supersede the old exceeded record and bind the new active budget to this session.
    const newerActive = sortByRecency(
      records.filter(
        (r) =>
          r.status === "active" &&
          r.id !== latestExceeded.id &&
          r.expiresAt > now &&
          !isAntigravityIdentifier(r.modelId) &&
          r.createdAt >= latestExceeded.createdAt &&
          (r.sessionId === sessionId ||
            (latestExceeded.threadId && r.threadId === latestExceeded.threadId) ||
            ((!r.sessionId || r.sessionId.trim() === "") &&
              modelsMatch(r.modelId, effectiveModelId))),
      ),
    )[0];

    if (newerActive) {
      for (const rec of exceededMatches) {
        rec.status = "cancelled";
        rec.updatedAt = now;
      }
      if (!newerActive.sessionId || newerActive.sessionId.trim() === "") {
        newerActive.sessionId = sessionId;
        newerActive.updatedAt = now;
      }
      this.saveBudgets(records);
      return null;
    }

    return latestExceeded;
  }

  public async recordTurnConsumption(
    input: TurnConsumptionInput & { parentSessionId?: string },
  ): Promise<TurnConsumptionResult> {
    if (isAntigravityIdentifier(input.modelId)) {
      return { exceeded: false, budget: null };
    }

    const alreadyExceeded = this.getExceededBudget(
      input.sessionId,
      input.modelId,
      input.parentSessionId,
    );
    if (alreadyExceeded) {
      return {
        exceeded: true,
        reason: alreadyExceeded.exceededReason,
        budget: alreadyExceeded,
      };
    }

    const now = this.nowFn();
    const records = this.loadBudgets();
    const activeNonExpired = records.filter(
      (r) =>
        r.status === "active" &&
        r.expiresAt > now &&
        !isAntigravityIdentifier(r.modelId),
    );

    let budget: TaskBudgetRecord | undefined = sortByRecency(
      activeNonExpired.filter((r) => r.sessionId === input.sessionId),
    )[0];

    // Inherit parent session's active budget for subagents
    if (!budget && input.parentSessionId) {
      budget = sortByRecency(
        activeNonExpired.filter((r) => r.sessionId === input.parentSessionId),
      )[0];
    }

    // Enforce the same 5-minute unassigned binding window used by findActiveBudget
    const UNASSIGNED_BIND_WINDOW_MS = 5 * 60 * 1000;
    if (!budget && input.modelId) {
      const candidate = sortByRecency(
        activeNonExpired.filter(
          (r) =>
            (!r.sessionId || r.sessionId.trim() === "") &&
            now - r.createdAt <= UNASSIGNED_BIND_WINDOW_MS &&
            modelsMatch(r.modelId, input.modelId),
        ),
      )[0];
      if (candidate) {
        candidate.sessionId = input.sessionId;
        budget = candidate;
      }
    }

    if (!budget) {
      return { exceeded: false, budget: null };
    }

    const inputTok = Math.max(0, Math.round(input.inputTokens ?? 0));
    const outputTok = Math.max(0, Math.round(input.outputTokens ?? 0));
    const reasoningTok = Math.max(0, Math.round(input.reasoningTokens ?? 0));
    const cacheReadTok = Math.max(0, Math.round(input.cacheReadTokens ?? 0));
    const effectiveTokens =
      inputTok + outputTok + reasoningTok + Math.round(cacheReadTok * 0.25);
    const stepDelta = Math.max(0, input.stepIncrement ?? 1);

    budget.tokensUsed = Math.max(0, budget.tokensUsed + effectiveTokens);
    budget.stepsUsed = Math.max(0, budget.stepsUsed + stepDelta);
    budget.updatedAt = now;

    // capPercent === 0 ("Libre") never exceeds.
    if (budget.capPercent === 0) {
      this.saveBudgets(records);
      return { exceeded: false, budget };
    }

    const tokenExceeded =
      budget.maxTokens !== null && budget.tokensUsed >= budget.maxTokens;
    const stepExceeded =
      budget.maxSteps !== null && budget.stepsUsed >= budget.maxSteps;

    if (!tokenExceeded && !stepExceeded) {
      this.saveBudgets(records);
      return { exceeded: false, budget };
    }

    const capLabel = formatTaskCapLabel(budget.capPercent);
    const reason = tokenExceeded
      ? `Tope de tarea alcanzado (${capLabel}): ${budget.tokensUsed} / ${budget.maxTokens} tokens`
      : `Tope de pasos alcanzado (${capLabel}): ${budget.stepsUsed} / ${budget.maxSteps} pasos`;

    budget.status = "exceeded";
    budget.exceededReason = reason;
    this.saveBudgets(records);

    try {
      await this.onAbort?.(input.sessionId, reason, budget);
    } catch {
      // Do not propagate abort handler errors out of accounting.
    }

    try {
      await this.onNotify?.(reason, budget);
    } catch {
      // Do not propagate notify handler errors out of accounting.
    }

    return {
      exceeded: true,
      reason,
      budget,
    };
  }

  public markCompleted(sessionId: string): void {
    if (!sessionId) return;
    const now = this.nowFn();
    const records = this.loadBudgets();
    let changed = false;

    for (const record of records) {
      if (
        record.sessionId === sessionId &&
        record.status === "active" &&
        !isAntigravityIdentifier(record.modelId)
      ) {
        record.status = "completed";
        record.updatedAt = now;
        changed = true;
      }
    }

    if (changed) {
      this.saveBudgets(records);
    }
  }
}
