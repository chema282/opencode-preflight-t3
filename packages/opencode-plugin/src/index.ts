import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  formatTaskCapLabel,
  type TaskBudgetRecord,
} from "@opencode-preflight/shared";
import {
  BudgetGuard,
  isAntigravityIdentifier,
  type BudgetGuardOptions,
} from "./budgetGuard.js";
import {
  CooldownReporter,
  detectFreeLimitError,
  type CooldownReporterOptions,
} from "./cooldownReporter.js";
import {
  buildPluginInstallPreview,
  installPluginIntoOpencodeConfig,
} from "./installer.js";

export interface OpenCodePluginClient {
  session?: {
    abort?: (args: {
      path?: { id: string };
      sessionID?: string;
      query?: { directory?: string };
    }) => Promise<unknown> | unknown;
  };
  tui?: {
    showToast?: (args: {
      body?: {
        title?: string;
        message: string;
        variant?: "info" | "success" | "warning" | "error";
      };
      message?: string;
      variant?: "info" | "success" | "warning" | "error";
    }) => Promise<unknown> | unknown;
  };
}

export interface OpenCodePluginContext {
  directory?: string;
  worktree?: string;
  serverUrl?: URL | string;
  client?: OpenCodePluginClient;
  fetch?: typeof fetch;
  project?: unknown;
  /** OpenCode v2.6.7+ native event subscription API */
  event?: {
    subscribe?: (options?: {
      types?: string[];
      signal?: AbortSignal;
    }) =>
      | Promise<AsyncIterable<OpenCodeEventPayload>>
      | AsyncIterable<OpenCodeEventPayload>;
  };
  /** OpenCode v2.6.7+ native tool hook API */
  tool?: {
    hook?: (
      hookName: string,
      handler: (event: Record<string, unknown>) => Promise<void> | void,
    ) => Promise<{ dispose?: () => Promise<void> | void } | unknown> | unknown;
  };
  /** OpenCode v2.6.7+ native session API */
  session?: {
    interrupt?: (args: { sessionID: string } | { id: string } | string) => Promise<unknown> | unknown;
    hook?: (
      hookName: string,
      handler: (event: Record<string, unknown>) => Promise<void> | void,
    ) => Promise<unknown> | unknown;
  };
}

export interface QuotaGuardHooksOptions
  extends BudgetGuardOptions,
    CooldownReporterOptions {
  budgetGuard?: BudgetGuard;
  cooldownReporter?: CooldownReporter;
}

export interface OpenCodeEventPayload {
  type?: string;
  properties?: Record<string, unknown>;
  /** OpenCode v2.6.7+ event payload envelope */
  data?: Record<string, unknown>;
}

export interface ChatMessageHookInput {
  sessionID?: string;
  sessionId?: string;
  parentID?: string;
  parentId?: string;
  model?: string | { providerID?: string; providerId?: string; modelID?: string; modelId?: string; id?: string };
  providerID?: string;
  providerId?: string;
}

export interface ChatMessageHookOutput {
  message?: {
    model?: string | { providerID?: string; providerId?: string; modelID?: string; modelId?: string; id?: string };
  };
}

export interface ToolExecuteBeforeInput {
  tool?: string;
  sessionID?: string;
  sessionId?: string;
  callID?: string;
  callId?: string;
}

export interface QuotaGuardHooks {
  event: (input: { event?: OpenCodeEventPayload } & OpenCodeEventPayload) => Promise<void>;
  "chat.message": (
    input: ChatMessageHookInput,
    output?: ChatMessageHookOutput,
  ) => Promise<void>;
  "tool.execute.before": (
    input: ToolExecuteBeforeInput,
    output?: unknown,
  ) => Promise<void>;
}

export interface OpenCodePluginDefinition {
  id: string;
  setup: (ctx: OpenCodePluginContext) => Promise<(() => Promise<void> | void) | QuotaGuardHooks>;
}

interface MessageUsageSnapshot {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  countedStep: boolean;
}

const MAX_TRACKED_MESSAGES = 2000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function resolveModelInfo(value: unknown): {
  providerId?: string;
  modelId?: string;
  fullModelId?: string;
} {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return {};
    if (trimmed.includes("/")) {
      const providerId = trimmed.slice(0, trimmed.indexOf("/"));
      return { providerId, modelId: trimmed, fullModelId: trimmed };
    }
    return { modelId: trimmed, fullModelId: trimmed };
  }

  const obj = asRecord(value);
  if (!obj) return {};

  const providerId = asString(obj.providerID) ?? asString(obj.providerId);
  const rawModel =
    asString(obj.modelID) ?? asString(obj.modelId) ?? asString(obj.id);
  if (!rawModel) {
    return { providerId };
  }

  const fullModelId =
    providerId && !rawModel.toLowerCase().startsWith(`${providerId.toLowerCase()}/`)
      ? `${providerId}/${rawModel}`
      : rawModel;
  const resolvedProvider =
    providerId ??
    (rawModel.includes("/") ? rawModel.slice(0, rawModel.indexOf("/")) : undefined);

  return {
    providerId: resolvedProvider,
    modelId: rawModel,
    fullModelId,
  };
}

/**
 * Robust abort helper for OpenCode v2.6.7+ plugins:
 * 1. First calls native v2 ctx.session.interrupt({ sessionID }) when available.
 * 2. Falls back to HTTP POST ${serverUrl}/session/${id}/abort with x-opencode-directory.
 * 3. Falls back to legacy ctx.client.session.abort(...) when available.
 * 4. Never throws unhandled rejections.
 */
export async function abortSession(
  sessionID: string,
  ctx: OpenCodePluginContext = {},
): Promise<boolean> {
  if (!sessionID) return false;

  const nativeInterrupt = ctx.session?.interrupt;
  if (typeof nativeInterrupt === "function") {
    try {
      await nativeInterrupt({ sessionID });
      return true;
    } catch {
      try {
        await nativeInterrupt({ id: sessionID });
        return true;
      } catch {
        // Fall through to HTTP / client SDK fallbacks.
      }
    }
  }

  const serverUrlRaw = ctx.serverUrl
    ? ctx.serverUrl.toString().replace(/\/+$/, "")
    : undefined;
  const fetchFn = ctx.fetch ?? globalThis.fetch;

  if (serverUrlRaw && typeof fetchFn === "function") {
    const headers: Record<string, string> = {};
    if (ctx.directory) {
      headers["x-opencode-directory"] = ctx.directory;
    }
    const endpoints = [
      `${serverUrlRaw}/api/session/${encodeURIComponent(sessionID)}/interrupt`,
      `${serverUrlRaw}/session/${encodeURIComponent(sessionID)}/abort`,
    ];
    for (const endpoint of endpoints) {
      try {
        const response = await fetchFn(endpoint, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) {
          return true;
        }
      } catch {
        // Try next fallback endpoint
      }
    }
  }

  const clientAbort = ctx.client?.session?.abort;
  if (typeof clientAbort === "function") {
    try {
      await clientAbort({
        path: { id: sessionID },
        sessionID,
        query: ctx.directory ? { directory: ctx.directory } : undefined,
      });
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

async function notifyUser(
  message: string,
  ctx: OpenCodePluginContext,
): Promise<void> {
  const showToast = ctx.client?.tui?.showToast;
  if (typeof showToast !== "function") return;
  try {
    await showToast({
      body: {
        title: "OpenCode Pre-Flight",
        message,
        variant: "warning",
      },
      message,
      variant: "warning",
    });
  } catch {
    // Notification failures must never disrupt abort/guard logic.
  }
}

async function reportBudgetToDaemon(
  budget: TaskBudgetRecord,
  reason: string,
  daemonUrl: string,
  fetchFn?: typeof fetch,
): Promise<void> {
  const fn = fetchFn ?? globalThis.fetch;
  if (typeof fn !== "function") return;
  try {
    const base = daemonUrl.replace(/\/+$/, "");
    await fn(`${base}/api/budgets/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        budgetId: budget.id,
        sessionId: budget.sessionId,
        threadId: budget.threadId,
        modelId: budget.modelId,
        capPercent: budget.capPercent,
        tokensUsed: budget.tokensUsed,
        stepsUsed: budget.stepsUsed,
        maxTokens: budget.maxTokens,
        maxSteps: budget.maxSteps,
        status: budget.status,
        exceededReason: reason,
      }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Best-effort notification to local daemon; never disrupt plugin hooks.
  }
}

export function createQuotaGuardHooks(
  ctx: OpenCodePluginContext = {},
  options: QuotaGuardHooksOptions = {},
): QuotaGuardHooks {
  const resolvedDaemonUrl =
    options.daemonUrl ??
    `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
  const resolvedFetch = options.fetchFn ?? ctx.fetch;

  const handleAbort = async (
    sessionId: string,
    reason: string,
    budget: TaskBudgetRecord,
    notifyDaemon = true,
  ): Promise<void> => {
    await abortSession(sessionId, ctx);
    if (notifyDaemon) {
      await reportBudgetToDaemon(budget, reason, resolvedDaemonUrl, resolvedFetch);
    }
    if (options.onAbort) {
      await options.onAbort(sessionId, reason, budget);
    }
  };

  const handleNotify = async (
    message: string,
    budget: TaskBudgetRecord,
  ): Promise<void> => {
    await notifyUser(message, ctx);
    if (options.onNotify) {
      await options.onNotify(message, budget);
    }
  };

  const budgetGuard =
    options.budgetGuard ??
    new BudgetGuard({
      budgetsStatePath: options.budgetsStatePath,
      nowFn: options.nowFn,
      onAbort: handleAbort,
      onNotify: handleNotify,
    });

  const cooldownReporter =
    options.cooldownReporter ??
    new CooldownReporter({
      cooldownsStatePath: options.cooldownsStatePath,
      daemonUrl: options.daemonUrl,
      fetchFn: options.fetchFn ?? ctx.fetch,
      nowFn: options.nowFn,
    });

  const messageUsageById = new Map<string, MessageUsageSnapshot>();
  const sessionModelById = new Map<string, { modelId?: string; providerId?: string }>();
  const sessionParentById = new Map<string, string>();
  const recentRateLimitByKey = new Map<string, number>();

  const rememberSessionParent = (
    sessionId: string | undefined,
    parentId: string | undefined,
  ): void => {
    if (!sessionId || !parentId || sessionId === parentId) return;
    sessionParentById.set(sessionId, parentId);
  };

  const getParentSessionId = (sessionId: string | undefined): string | undefined => {
    if (!sessionId) return undefined;
    let cursor = sessionParentById.get(sessionId);
    const seen = new Set<string>([sessionId]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const next = sessionParentById.get(cursor);
      if (!next) return cursor;
      cursor = next;
    }
    return cursor;
  };

  const reportRateLimitDeduped = async (
    payload: unknown,
    sessionId: string | undefined,
    model: { modelId?: string; providerId?: string },
  ): Promise<void> => {
    const now = options.nowFn ? options.nowFn() : Date.now();
    const dedupeKey = `${sessionId ?? "none"}::${(model.modelId ?? "unknown").toLowerCase()}`;
    const lastAt = recentRateLimitByKey.get(dedupeKey) ?? 0;
    if (now - lastAt < 8_000) {
      return;
    }
    const recorded = await cooldownReporter.reportIfRateLimited(payload, model);
    if (recorded) {
      recentRateLimitByKey.set(dedupeKey, now);
    }
  };

  const rememberSessionModel = (
    sessionId: string | undefined,
    modelId: string | undefined,
    providerId: string | undefined,
  ): void => {
    if (!sessionId || (!modelId && !providerId)) return;
    sessionModelById.set(sessionId, {
      modelId: modelId ?? sessionModelById.get(sessionId)?.modelId,
      providerId: providerId ?? sessionModelById.get(sessionId)?.providerId,
    });
  };

  const isSessionAntigravity = (
    sessionId: string | undefined,
    modelId?: string,
    providerId?: string,
  ): boolean => {
    if (isAntigravityIdentifier(providerId) || isAntigravityIdentifier(modelId)) {
      return true;
    }
    if (!sessionId) return false;
    const known = sessionModelById.get(sessionId);
    return (
      isAntigravityIdentifier(known?.providerId) ||
      isAntigravityIdentifier(known?.modelId)
    );
  };

  const pruneMessageCache = (): void => {
    if (messageUsageById.size <= MAX_TRACKED_MESSAGES) return;
    const excess = messageUsageById.size - MAX_TRACKED_MESSAGES;
    const keys = messageUsageById.keys();
    for (let i = 0; i < excess; i++) {
      const next = keys.next();
      if (next.done) break;
      messageUsageById.delete(next.value);
    }
  };

  return {
    async event(rawInput) {
      const ev = asRecord(rawInput.event) ?? asRecord(rawInput);
      if (!ev) return;

      const eventType = asString(ev.type);
      const props = asRecord(ev.properties) ?? asRecord(ev.data) ?? {};
      const info = asRecord(props.info) ?? asRecord(props.message);
      const part = asRecord(props.part);

      const sessionId =
        asString(props.sessionID) ??
        asString(props.sessionId) ??
        asString(info?.sessionID) ??
        asString(info?.sessionId) ??
        asString(part?.sessionID) ??
        asString(part?.sessionId);

      const parentId =
        asString(props.parentID) ??
        asString(props.parentId) ??
        asString(info?.parentID) ??
        asString(info?.parentId) ??
        asString(asRecord(props.session)?.parentID) ??
        asString(asRecord(props.session)?.parentId);
      rememberSessionParent(sessionId, parentId);
      const parentSessionId = getParentSessionId(sessionId);

      const modelInfo = resolveModelInfo(
        info?.model ?? props.model ?? {
          providerID: info?.providerID ?? info?.providerId ?? props.providerID ?? props.providerId,
          modelID: info?.modelID ?? info?.modelId ?? props.modelID ?? props.modelId,
        },
      );

      rememberSessionModel(sessionId, modelInfo.fullModelId, modelInfo.providerId);

      if (isSessionAntigravity(sessionId, modelInfo.fullModelId, modelInfo.providerId)) {
        return;
      }

      const fallbackModel = {
        modelId: modelInfo.fullModelId ?? (sessionId ? sessionModelById.get(sessionId)?.modelId : undefined),
        providerId: modelInfo.providerId ?? (sessionId ? sessionModelById.get(sessionId)?.providerId : undefined),
      };

      // OpenCode v2.6.7+ native step events:
      // - session.step.started carries { sessionID, model: { providerID, id } }
      // - session.step.ended carries { sessionID, assistantMessageID, finish, tokens: { input, output, reasoning, cache: { read } } }
      if (eventType === "session.step.started") {
        if (sessionId) {
          const exceeded = budgetGuard.getExceededBudget(
            sessionId,
            fallbackModel.modelId,
            parentSessionId,
          );
          if (exceeded) {
            const reason =
              exceeded.exceededReason ??
              `Tope de tarea alcanzado (${formatTaskCapLabel(exceeded.capPercent)})`;
            // Do NOT re-report to daemon on re-abort (prevents mutating updatedAt timestamp)
            await handleAbort(sessionId, reason, exceeded, false);
            return;
          }
          budgetGuard.findActiveBudget(sessionId, fallbackModel.modelId, parentSessionId);
        }
        return;
      }

      if (eventType === "session.step.ended" || eventType === "session.step.failed") {
        if (props.error !== undefined && props.error !== null) {
          await reportRateLimitDeduped(props.error, sessionId, fallbackModel);
        }
        const tokens = asRecord(props.tokens);
        const messageId =
          asString(props.assistantMessageID) ?? asString(props.messageID);
        if (tokens && sessionId) {
          const cache = asRecord(tokens.cache);
          const input = asNumber(tokens.input);
          const output = asNumber(tokens.output);
          const reasoning = asNumber(tokens.reasoning);
          const cacheRead = asNumber(cache?.read ?? tokens.cacheRead);

          let deltaInput = input;
          let deltaOutput = output;
          let deltaReasoning = reasoning;
          let deltaCacheRead = cacheRead;
          let stepIncrement = 1;

          if (messageId) {
            const prev = messageUsageById.get(messageId) ?? {
              input: 0,
              output: 0,
              reasoning: 0,
              cacheRead: 0,
              countedStep: false,
            };
            deltaInput = Math.max(0, input - prev.input);
            deltaOutput = Math.max(0, output - prev.output);
            deltaReasoning = Math.max(0, reasoning - prev.reasoning);
            deltaCacheRead = Math.max(0, cacheRead - prev.cacheRead);
            stepIncrement = !prev.countedStep ? 1 : 0;

            if (
              deltaInput === 0 &&
              deltaOutput === 0 &&
              deltaReasoning === 0 &&
              deltaCacheRead === 0 &&
              stepIncrement === 0
            ) {
              return;
            }

            messageUsageById.set(messageId, {
              input: Math.max(prev.input, input),
              output: Math.max(prev.output, output),
              reasoning: Math.max(prev.reasoning, reasoning),
              cacheRead: Math.max(prev.cacheRead, cacheRead),
              countedStep: true,
            });
            pruneMessageCache();
          }

          await budgetGuard.recordTurnConsumption({
            sessionId,
            parentSessionId,
            modelId: fallbackModel.modelId,
            inputTokens: deltaInput,
            outputTokens: deltaOutput,
            reasoningTokens: deltaReasoning,
            cacheReadTokens: deltaCacheRead,
            stepIncrement,
          });
        }
        return;
      }

      if (eventType === "session.execution.succeeded" || eventType === "session.execution.interrupted") {
        return;
      }

      if (eventType === "session.execution.failed" || eventType === "session.retry.scheduled") {
        if (props.error !== undefined && props.error !== null) {
          await reportRateLimitDeduped(props.error, sessionId, fallbackModel);
        }
        return;
      }

      if (eventType === "message.updated" && info) {
        if (info.error !== undefined && info.error !== null) {
          await reportRateLimitDeduped(info.error, sessionId, fallbackModel);
        }

        const role = asString(info.role);
        const tokens = asRecord(info.tokens);
        const messageId = asString(info.id) ?? asString(info.messageID);
        const time = asRecord(info.time);
        const isCompleted = time?.completed !== undefined && time.completed !== null;

        if ((role === "assistant" || tokens) && sessionId) {
          const cache = asRecord(tokens?.cache);
          const input = asNumber(tokens?.input);
          const output = asNumber(tokens?.output);
          const reasoning = asNumber(tokens?.reasoning);
          const cacheRead = asNumber(cache?.read ?? tokens?.cacheRead);
          const hasAnyTokens = input + output + reasoning + cacheRead > 0;

          if (!hasAnyTokens && !isCompleted) {
            return;
          }

          let deltaInput = input;
          let deltaOutput = output;
          let deltaReasoning = reasoning;
          let deltaCacheRead = cacheRead;
          let stepIncrement = 1;

          if (messageId) {
            const prev = messageUsageById.get(messageId) ?? {
              input: 0,
              output: 0,
              reasoning: 0,
              cacheRead: 0,
              countedStep: false,
            };

            deltaInput = Math.max(0, input - prev.input);
            deltaOutput = Math.max(0, output - prev.output);
            deltaReasoning = Math.max(0, reasoning - prev.reasoning);
            deltaCacheRead = Math.max(0, cacheRead - prev.cacheRead);
            stepIncrement = !prev.countedStep && (hasAnyTokens || isCompleted) ? 1 : 0;

            if (
              deltaInput === 0 &&
              deltaOutput === 0 &&
              deltaReasoning === 0 &&
              deltaCacheRead === 0 &&
              stepIncrement === 0
            ) {
              return;
            }

            messageUsageById.set(messageId, {
              input: Math.max(prev.input, input),
              output: Math.max(prev.output, output),
              reasoning: Math.max(prev.reasoning, reasoning),
              cacheRead: Math.max(prev.cacheRead, cacheRead),
              countedStep: prev.countedStep || stepIncrement > 0,
            });
            pruneMessageCache();
          }

          await budgetGuard.recordTurnConsumption({
            sessionId,
            parentSessionId,
            modelId: fallbackModel.modelId,
            inputTokens: deltaInput,
            outputTokens: deltaOutput,
            reasoningTokens: deltaReasoning,
            cacheReadTokens: deltaCacheRead,
            stepIncrement,
          });
        }
        return;
      }

      if (eventType === "message.part.updated") {
        if (part?.error !== undefined && part.error !== null) {
          await reportRateLimitDeduped(part.error, sessionId, fallbackModel);
        } else if (props.error !== undefined && props.error !== null) {
          await reportRateLimitDeduped(props.error, sessionId, fallbackModel);
        }
        return;
      }

      if (eventType === "session.error") {
        await reportRateLimitDeduped(props.error ?? props, sessionId, fallbackModel);
        return;
      }

      if (eventType === "session.idle") {
        if (props.error !== undefined && props.error !== null) {
          await reportRateLimitDeduped(props.error, sessionId, fallbackModel);
          return;
        }
        // Keep active budget live across turns in the same session until TTL expiry,
        // user change, or threshold exceeded (prevents silently losing caps after turn 1).
        return;
      }

      if (props.error !== undefined && props.error !== null) {
        await reportRateLimitDeduped(props.error, sessionId, fallbackModel);
      }
    },

    async "chat.message"(input, output) {
      const sessionId = asString(input.sessionID) ?? asString(input.sessionId);
      const parentId = asString(input.parentID) ?? asString(input.parentId);
      rememberSessionParent(sessionId, parentId);
      const parentSessionId = getParentSessionId(sessionId);
      const modelInfo = resolveModelInfo(
        input.model ??
          output?.message?.model ?? {
            providerID: input.providerID ?? input.providerId,
          },
      );
      const providerId =
        modelInfo.providerId ??
        asString(input.providerID) ??
        asString(input.providerId);

      rememberSessionModel(sessionId, modelInfo.fullModelId, providerId);

      if (isSessionAntigravity(sessionId, modelInfo.fullModelId, providerId)) {
        return;
      }

      if (!sessionId) return;

      const exceeded = budgetGuard.getExceededBudget(
        sessionId,
        modelInfo.fullModelId,
        parentSessionId,
      );
      if (exceeded) {
        const reason =
          exceeded.exceededReason ??
          `Tope de tarea alcanzado (${formatTaskCapLabel(exceeded.capPercent)})`;
        await handleAbort(sessionId, reason, exceeded, false);
        await handleNotify(reason, exceeded);
        return;
      }

      budgetGuard.findActiveBudget(sessionId, modelInfo.fullModelId, parentSessionId);
    },

    async "tool.execute.before"(input) {
      const sessionId = asString(input.sessionID) ?? asString(input.sessionId);
      if (!sessionId) return;

      if (isSessionAntigravity(sessionId)) {
        return;
      }

      const knownModel = sessionModelById.get(sessionId)?.modelId;
      const exceeded = budgetGuard.getExceededBudget(
        sessionId,
        knownModel,
        getParentSessionId(sessionId),
      );
      if (exceeded) {
        const detail = exceeded.exceededReason
          ? ` (${exceeded.exceededReason})`
          : "";
        throw new Error(
          `OpenCode Pre-Flight: tope de cuota de tarea alcanzado${detail}`,
        );
      }
    },
  };
}

const SUBSCRIBED_EVENT_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
  "session.error",
  "session.idle",
  "message.updated",
  "message.part.updated",
];

export const plugin: OpenCodePluginDefinition = {
  id: "opencode-preflight-quota-guard",
  async setup(ctx: OpenCodePluginContext): Promise<() => Promise<void>> {
    const hooks = createQuotaGuardHooks(ctx);
    const controller = new AbortController();
    let toolHookDisposable: { dispose?: () => Promise<void> | void } | null = null;
    let sessionHookDisposable: { dispose?: () => Promise<void> | void } | null = null;

    // Wire OpenCode v2.6.7+ imperative event stream with explicit event filter
    // (avoids subscribing to high-frequency text/reasoning deltas that can overflow the volatile stream)
    if (typeof ctx?.event?.subscribe === "function") {
      try {
        let stream: AsyncIterable<OpenCodeEventPayload> | undefined;
        try {
          stream = await ctx.event.subscribe({
            types: SUBSCRIBED_EVENT_TYPES,
            signal: controller.signal,
          });
        } catch {
          stream = await ctx.event.subscribe();
        }
        if (stream && Symbol.asyncIterator in Object(stream)) {
          void (async () => {
            try {
              for await (const ev of stream) {
                if (controller.signal.aborted) break;
                await hooks.event({ event: ev });
              }
            } catch {
              // Stream closes cleanly on server shutdown or plugin reload
            }
          })();
        }
      } catch {
        // Non-fatal in mock/headless test environments
      }
    }

    // Wire OpenCode v2.6.7+ imperative tool.execute.before guard
    if (typeof ctx?.tool?.hook === "function") {
      try {
        const res = await ctx.tool.hook("execute.before", async (ev) => {
          const rec = asRecord(ev) ?? {};
          await hooks["tool.execute.before"]({
            tool: asString(rec.tool),
            sessionID: asString(rec.sessionID) ?? asString(rec.sessionId),
            callID: asString(rec.id) ?? asString(rec.callID) ?? asString(rec.callId),
          });
        });
        if (res && typeof res === "object" && "dispose" in res) {
          toolHookDisposable = res as { dispose?: () => Promise<void> | void };
        }
      } catch {
        // Non-fatal in mock/headless test environments
      }
    }

    // Wire OpenCode v2.6.7+ imperative chat.message pre-send guard when supported
    if (typeof ctx?.session?.hook === "function") {
      try {
        const res = await ctx.session.hook("chat.message", async (ev) => {
          const rec = asRecord(ev) ?? {};
          await hooks["chat.message"](rec, asRecord(rec.output) ?? undefined);
        });
        if (res && typeof res === "object" && "dispose" in res) {
          sessionHookDisposable = res as { dispose?: () => Promise<void> | void };
        }
      } catch {
        // Non-fatal in mock/headless test environments
      }
    }

    return async () => {
      controller.abort();
      try {
        await toolHookDisposable?.dispose?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        await sessionHookDisposable?.dispose?.();
      } catch {
        // Ignore teardown errors
      }
    };
  },
};

export default plugin;

export {
  BudgetGuard,
  CooldownReporter,
  detectFreeLimitError,
  buildPluginInstallPreview,
  installPluginIntoOpencodeConfig,
};
export type {
  BudgetGuardOptions,
  CooldownReporterOptions,
};
