export type BudgetCapPercent = 10 | 25 | 50 | 0;

export type PreFlightModalState =
  | "normal"
  | "cargado"
  | "e429"
  | "cargando"
  | "vacio";

export type PromptCategory =
  | "coding_refactor"
  | "debugging"
  | "architecture"
  | "quick_edit"
  | "vision"
  | "general";

export interface CatalogModel {
  /** Full canonical identifier, e.g. "opencode/deepseek-v4.1-flash-free" or "nvidia/z-ai/glm-5.3-flash" */
  id: string;
  /** Provider prefix, e.g. "opencode" or "nvidia" */
  providerId: string;
  /** Model slug without provider prefix */
  modelId: string;
  /** Clean human-readable display name */
  displayName: string;
  /** Whether this model is free / zero-cost */
  isFree: boolean;
  /** Context window in tokens (e.g. 128000, 64000, 262144) */
  contextWindow: number;
  /** Context window in K (e.g. 128, 64) for UI display */
  contextWindowK: number;
  /** Supports image/vision input */
  supportsVision: boolean;
  /** Supports tool calling */
  supportsTools: boolean;
  /** Supports explicit reasoning/thinking */
  supportsReasoning: boolean;
  /** Source of catalog discovery */
  source: "opencode-cli" | "t3-catalog" | "models-dev" | "merged";
}

export interface BenchmarkEntry {
  normalizedId: string;
  matchedFrom: string;
  /** SWE-bench Verified or Multilingual % (0-100) */
  sweBench?: number;
  /** LiveCodeBench pass@1 % (0-100) */
  liveCodeBench?: number;
  /** Terminal-Bench 4.0 agentic CLI accuracy % (exact 2026 leaderboard) */
  terminalBench?: number;
  /** SWE-rebench decontaminated GitHub PR resolution % (exact 2026 leaderboard) */
  sweRebench?: number;
  /** Composite coding quality score (0-100) */
  codingScore?: number;
  /** Speed / latency tier score (0-100) */
  speedScore?: number;
  /** Vision capability score (0-100) */
  visionScore?: number;
  /** Public benchmark sources that matched this model */
  sources: string[];
  /** True when benchmark score is a verified same-family reference (e.g. DeepSeek V3.2 -> V4.1) */
  familyReference?: boolean;
  /** Cached context window (tokens) from models.dev / OpenRouter */
  contextWindow?: number;
  /** Cached vision capability from models.dev / OpenRouter */
  supportsVision?: boolean;
  /** True when model is codename/new and has no public benchmark ranking yet */
  unranked: boolean;
  updatedAt: number;
}

export interface BenchmarkCacheFile {
  version: number;
  catalogHash: string;
  updatedAt: number;
  sourcesFetched: {
    modelsDev?: { ok: boolean; updatedAt: number; count: number; error?: string };
    sweBench?: { ok: boolean; updatedAt: number; count: number; error?: string };
    liveCodeBench?: { ok: boolean; updatedAt: number; count: number; error?: string };
    terminalBench?: { ok: boolean; updatedAt: number; count: number; error?: string };
    sweRebench?: { ok: boolean; updatedAt: number; count: number; error?: string };
    openRouter?: { ok: boolean; updatedAt: number; count: number; error?: string };
  };
  entries: Record<string, BenchmarkEntry>;
}

export interface ModelQuotaStats {
  modelId: string;
  providerId: string;
  /** True only when backed by a real provider quota API (e.g. OpenCode Go/Console) */
  hasRealQuota?: boolean;
  /** Remaining quota estimate 0..100 (0 when in cooldown, estimate exhausted, or uncalibrated free model) */
  remainingPct: number;
  /**
   * True when the local rolling-window estimate reached/exceeded its ceiling
   * while NOT in a provider 429 cooldown. The provider is still responding,
   * so this is a stale/over-conservative local estimate, not real exhaustion.
   */
  estimatedExhausted?: boolean;
  /** Tokens consumed in rolling window (default 24h / calibrated free window) */
  windowTokensUsed: number;
  /** Auto-calibrated token ceiling from observed 429s or default conservative estimate */
  estimatedCeilingTokens: number;
  /** Whether the ceiling has been calibrated from real 429 events */
  calibratedFrom429: boolean;
  /** Number of 429 provider.free-limit events seen */
  rateLimitHits: number;
  /** Active cooldown state */
  inCooldown: boolean;
  /** Epoch ms when cooldown expires (if inCooldown) */
  cooldownUntil?: number;
  /** Remaining minutes until cooldown clears */
  cooldownMinutesRemaining?: number;
  /** Median time-to-first-token in ms from opencode.db */
  medianTtftMs?: number;
  /** Median total turn duration in ms from opencode.db */
  medianDurationMs?: number;
  /** Median weighted tokens per assistant step (input + output + reasoning + 0.25*cacheRead) */
  medianStepTokens?: number;
  /** Historical success rate 0..1 (non-error finishes / total) */
  successRate?: number;
  /** Number of assistant messages observed in opencode.db */
  sampleCount: number;
  /** Last activity epoch ms */
  lastUsedAt?: number;
}

export interface CooldownRecord {
  modelId: string;
  providerId: string;
  triggeredAt: number;
  cooldownUntil: number;
  reason: string;
  source: "opencode-db" | "opencode-plugin" | "manual";
}

export interface ThreadMessageSummary {
  role: "user" | "assistant" | "system";
  text: string;
  timestamp?: number;
  provider?: string;
  hasImages?: boolean;
  tokenEstimate?: number;
}

export interface ContextAnalysis {
  estimatedTokens: number;
  estimatedTokensK: number;
  coldCache: boolean;
  coldCacheReason?: "provider-switch" | "idle-timeout" | "none";
  /** Approximate % of remaining quota reading this thread will consume */
  estimatedQuotaImpactPct: number;
  isHeavyThread: boolean;
  /** Compact summary token estimate if user chooses "Hilo limpio →" */
  cleanThreadTokens: number;
  cleanThreadTokensK: number;
  savingsPct: number;
  /** Estimated agentic steps for this task (based on prompt complexity & opencode.db medians) */
  estimatedSteps?: number;
  /** Estimated total effective tokens this agentic task will consume (base OpenCode overhead + steps + history) */
  estimatedTaskTokens?: number;
  /** Estimated total task tokens if user enables "Hilo limpio →" */
  cleanTaskTokens?: number;
}

export interface RankedModelCandidate {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string;
  recommended: boolean;
  /** True for the 2nd highest-ranked healthy model right below Recomendado */
  secondRecommended?: boolean;
  /** Honest concise 1-line explanation shown under the model name */
  why: string;
  /** Optional concise bullet factors shown only when user expands "¿Por qué?" */
  whyDetails?: string[];
  /** True only when backed by a real provider quota API (e.g. OpenCode Go/Console) */
  hasRealQuota?: boolean;
  /** Remaining quota 0..100 (0 when in 429 cooldown or no real quota API is available) */
  pct: number;
  /** True when the local quota estimate is exhausted without a provider 429 */
  estimatedExhausted?: boolean;
  /** Estimated quota % points this prompt/task will consume on this model (0..pct) */
  estimatedSpendPct?: number;
  /** Estimated quota % remaining after this task completes */
  estimatedAfterPct?: number;
  /** Estimated quota % points if "Hilo limpio →" is enabled */
  cleanEstimatedSpendPct?: number;
  /** Real weighted tokens consumed in the last 24h from opencode.db */
  windowTokensUsed?: number;
  /** True when in 429 cooldown -> disabled row, skipped by ↑/↓ */
  disabled: boolean;
  /** Context window in K tokens */
  maxK: number;
  supportsVision: boolean;
  inCooldown: boolean;
  cooldownMinutesRemaining?: number;
  unranked: boolean;
  score: number;
  benchmark?: {
    sweBench?: number;
    liveCodeBench?: number;
    terminalBench?: number;
    sweRebench?: number;
    codingScore?: number;
    sources: string[];
  };
  localMetrics?: {
    medianTtftMs?: number;
    successRate?: number;
    sampleCount: number;
    calibratedFrom429?: boolean;
  };
}

export interface PreFlightRequest {
  prompt: string;
  /** Active model id currently selected in T3 Code (only when provider is OpenCode!) */
  selectedModelId?: string;
  /** Previous provider in this thread (e.g. "antigravity" when switching to OpenCode) */
  previousProvider?: string;
  /** Current active provider (must be "opencode"; non-opencode never triggers Pre-Flight) */
  activeProvider: string;
  /** Thread messages already loaded in T3 Code memory (zero network calls to Antigravity) */
  messages?: ThreadMessageSummary[];
  /** Explicit override for estimated tokens if already known by host */
  estimatedThreadTokens?: number;
  /** Host-observed cold-cache flag (e.g. idle >5 min or existing messages before first tracked send) */
  coldCache?: boolean;
  /** Epoch ms of last message in thread (for >5min cold cache check) */
  lastMessageAt?: number;
  /** Whether prompt has attached images */
  hasImages?: boolean;
  /** Optional catalog supplied by T3 Code host to merge with `opencode models` */
  hostCatalog?: Array<{
    id: string;
    displayName?: string;
    contextWindow?: number;
    supportsVision?: boolean;
    isFree?: boolean;
  }>;
  /** True when opened manually via the 18px mini-ring */
  manualTrigger?: boolean;
}

export interface PreFlightResponse {
  state: PreFlightModalState;
  shouldIntercept: boolean;
  triggerReason?:
    | "provider-switch"
    | "heavy-thread"
    | "model-429"
    | "manual"
    | "no-models"
    | "none";
  title: string;
  subtitle: string;
  category: PromptCategory;
  context: ContextAnalysis;
  models: RankedModelCandidate[];
  selectedIndex: number;
  catalogHash: string;
  benchmarkUpdatedAt?: number;
  benchmarkRefreshing: boolean;
  generatedAt: number;
}

export interface CleanThreadRequest {
  prompt: string;
  messages: ThreadMessageSummary[];
  targetModelId?: string;
  /** Optional real thread title from T3 Code header breadcrumb */
  threadTitle?: string;
  /** Set false to force instant 0-token local heuristic summary (default true in daemon) */
  useLlm?: boolean;
}

export interface CleanThreadResponse {
  transferPrompt: string;
  summaryText: string;
  originalTokens: number;
  compactTokens: number;
  compactTokensK: number;
  savingsPct: number;
  /** Which generator produced the handoff summary */
  summarySource?: "llm" | "heuristic";
  /** Alternate free OpenCode model used when summarySource === "llm" */
  summaryModel?: string;
}

export interface TaskBudgetRecord {
  id: string;
  sessionId?: string;
  threadId?: string;
  modelId: string;
  capPercent: BudgetCapPercent;
  /** Concrete token ceiling from FIXED_TASK_CAP_LIMITS (null when Libre / 0) */
  maxTokens: number | null;
  /** Concrete step ceiling for agentic loops (null when Libre / 0) */
  maxSteps: number | null;
  tokensUsed: number;
  stepsUsed: number;
  status: "active" | "completed" | "exceeded" | "cancelled";
  exceededReason?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface RegisterBudgetRequest {
  sessionId?: string;
  threadId?: string;
  modelId: string;
  capPercent: BudgetCapPercent;
  cleanThread?: boolean;
}

export interface CooldownReportRequest {
  modelId: string;
  providerId?: string;
  reason?: string;
  cooldownMinutes?: number;
  source?: "opencode-plugin" | "manual";
}

export interface DaemonWsEvent {
  type:
    | "quotas.updated"
    | "cooldown.triggered"
    | "catalog.changed"
    | "benchmarks.refreshed"
    | "budget.updated";
  timestamp: number;
  payload: unknown;
}

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 47891;
export const HEAVY_THREAD_TOKEN_THRESHOLD = 40_000;
export const ALWAYS_HEAVY_TOKEN_THRESHOLD = 60_000;
export const COLD_CACHE_IDLE_MS = 5 * 60 * 1000;
export const LOW_QUOTA_CORAL_THRESHOLD_PCT = 15;
export const BENCHMARK_TTL_MS = 24 * 60 * 60 * 1000;

/** Tables STRICTLY forbidden from ever being queried in opencode.db */
export const FORBIDDEN_OPENCODE_DB_TABLES = [
  "credential",
  "env_secret",
  "account",
  "control_account",
  "account_state",
] as const;

export const FIXED_TASK_CAP_LIMITS: Record<
  Exclude<BudgetCapPercent, 0>,
  { maxTokens: number; maxSteps: number; label: string }
> = {
  10: { maxTokens: 100_000, maxSteps: 10, label: "100k" },
  25: { maxTokens: 250_000, maxSteps: 20, label: "250k" },
  50: { maxTokens: 600_000, maxSteps: 40, label: "600k" },
};

export function formatTokenCountShort(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return millions >= 10
      ? `${Math.round(millions)}M`
      : `${millions.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}k`;
  }
  return String(Math.round(tokens));
}

export function formatTaskCapLabel(capPercent: BudgetCapPercent): string {
  if (capPercent === 0) return "Libre";
  return FIXED_TASK_CAP_LIMITS[capPercent].label;
}

export function formatCooldownShort(minutes?: number): string {
  const safe = Math.max(1, Math.round(minutes ?? 30));
  if (safe >= 60) {
    const hours = Math.floor(safe / 60);
    return `${hours}h`;
  }
  return `${safe}m`;
}

export function isOpenCodeProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "opencode" || normalized.startsWith("opencode:") || normalized.startsWith("opencode/");
}
