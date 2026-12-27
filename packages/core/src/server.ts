import { spawn } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  isOpenCodeProvider,
  type BenchmarkCacheFile,
  type CatalogModel,
  type CleanThreadRequest,
  type CooldownReportRequest,
  type DaemonWsEvent,
  type ModelQuotaStats,
  type PreFlightRequest,
  type RegisterBudgetRequest,
} from "@opencode-preflight/shared";
import { resolvePreFlightPaths, type PreFlightPaths } from "@opencode-preflight/shared/paths";
import {
  BENCHMARK_CACHE_VERSION,
  loadBenchmarkCache,
  refreshBenchmarks,
  shouldRefreshBenchmarks,
} from "./benchmarks.js";
import { BudgetAndCooldownStore } from "./budgetStore.js";
import { loadDynamicCatalog } from "./catalog.js";
import { buildCleanThreadTransfer } from "./classifier.js";
import { readOpenCodeDbMetrics } from "./opencodeDb.js";
import { evaluatePreFlight } from "./ranker.js";
import {
  summarizeThreadWithAlternateModel,
  type ExecOpenCodeRunFn,
} from "./summarizer.js";

const DAEMON_VERSION = "0.1.0";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOCALHOST_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export interface OpenConfigResult {
  opened: boolean;
  error?: string;
}

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  paths?: PreFlightPaths;
  execModelsFn?: () => Promise<string[]>;
  execRunFn?: ExecOpenCodeRunFn;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  openConfigFn?: (targetPath: string) => Promise<OpenConfigResult> | OpenConfigResult;
}

export interface DaemonServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  start: () => Promise<{ host: string; port: number }>;
  stop: () => Promise<void>;
  broadcast: (event: DaemonWsEvent) => void;
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === "t3code://app") return true;
  return LOCALHOST_ORIGIN_REGEX.test(origin);
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = req.headers.origin;
  if (!isAllowedOrigin(origin)) {
    console.warn(`[opencode-preflight] rejected CORS origin: ${String(origin)}`);
    return false;
  }

  // Production Electron (T3 Code Desktop) strips `Origin: t3code://app` on outbound requests,
  // while Chromium still enforces CORS on the response; emit `*` when Origin is stripped.
  // Non-local web origins (and `Origin: null`) are still rejected with 403 above.
  res.setHeader("Access-Control-Allow-Origin", origin ?? "*");
  if (origin) {
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  return true;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(payload);
}

async function defaultOpenPathInOs(targetPath: string): Promise<OpenConfigResult> {
  // Never pop open a GUI editor during automated test runs unless openConfigFn was explicitly injected
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return { opened: false };
  }

  return new Promise<OpenConfigResult>((resolve) => {
    let settled = false;
    const finish = (res: OpenConfigResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      let cmd: string;
      let args: string[];
      let env: NodeJS.ProcessEnv = { ...process.env };

      if (process.platform === "darwin") {
        cmd = "open";
        args = [targetPath];
      } else if (process.platform === "win32") {
        cmd = "powershell.exe";
        args = [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:OPENCODE_OPEN_TARGET",
        ];
        env = { ...process.env, OPENCODE_OPEN_TARGET: targetPath };
      } else {
        cmd = "xdg-open";
        args = [targetPath];
      }

      const child = spawn(cmd, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env,
      });

      const timer = setTimeout(() => {
        child.unref();
        finish({ opened: true });
      }, 1200);

      child.once("error", (err) => {
        clearTimeout(timer);
        finish({ opened: false, error: err.message });
      });

      child.once("spawn", () => {
        clearTimeout(timer);
        child.unref();
        finish({ opened: true });
      });
    } catch (err) {
      finish({
        opened: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        fail(new Error("Request body too large."));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        settled = true;
        resolve({} as T);
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail(new Error("Invalid JSON body: expected JSON object."));
          return;
        }
        settled = true;
        resolve(parsed as T);
      } catch {
        fail(new Error("Invalid JSON body."));
      }
    });

    req.on("error", (err) => fail(err));
  });
}

function mergeQuotasWithCooldowns(
  dbQuotas: Record<string, ModelQuotaStats>,
  cooldowns: Record<string, { modelId: string; providerId: string; cooldownUntil: number }>,
  nowMs: number,
): Record<string, ModelQuotaStats> {
  const merged: Record<string, ModelQuotaStats> = {};
  for (const [k, v] of Object.entries(dbQuotas)) {
    merged[k] = { ...v };
  }

  for (const [key, cd] of Object.entries(cooldowns)) {
    if (cd.cooldownUntil <= nowMs) continue;
    const mins = Math.max(1, Math.ceil((cd.cooldownUntil - nowMs) / 60_000));
    const shortId = cd.modelId.includes("/")
      ? cd.modelId.slice(cd.modelId.indexOf("/") + 1)
      : cd.modelId;
    const existing = merged[key] ?? merged[cd.modelId] ?? merged[shortId];
    const updated: ModelQuotaStats = existing
      ? {
          ...existing,
          remainingPct: 0,
          estimatedExhausted: false,
          inCooldown: true,
          cooldownUntil: Math.max(existing.cooldownUntil ?? 0, cd.cooldownUntil),
          cooldownMinutesRemaining: Math.max(existing.cooldownMinutesRemaining ?? 0, mins),
        }
      : {
          modelId: cd.modelId,
          providerId: cd.providerId,
          remainingPct: 0,
          estimatedExhausted: false,
          windowTokensUsed: 0,
          estimatedCeilingTokens: 750_000,
          calibratedFrom429: false,
          rateLimitHits: 1,
          inCooldown: true,
          cooldownUntil: cd.cooldownUntil,
          cooldownMinutesRemaining: mins,
          sampleCount: 0,
        };

    merged[key] = updated;
    merged[cd.modelId] = { ...updated };
    if (shortId && shortId !== cd.modelId && shortId !== key) {
      merged[shortId] = { ...updated };
    }
  }

  return merged;
}

export function createDaemonServer(options: DaemonServerOptions = {}): DaemonServerHandle {
  // Always enforce loopback binding for security
  const host = options.host === "localhost" || options.host === "127.0.0.1"
    ? options.host
    : DEFAULT_DAEMON_HOST;
  let boundPort = options.port ?? DEFAULT_DAEMON_PORT;
  const paths = options.paths ?? resolvePreFlightPaths();
  const nowFn = options.nowFn ?? (() => Date.now());
  const store = new BudgetAndCooldownStore(paths);

  let benchmarkCache: BenchmarkCacheFile | null = loadBenchmarkCache(paths.benchmarkCachePath);
  let cachedModelsDevData: Record<string, unknown> | undefined;
  let lastCatalogCount = 0;
  let lastRefreshRequestAt = 0;
  let benchmarkRefreshing = false;
  let activeRefreshPromise: Promise<void> | null = null;
  let pendingBenchmarkRefresh: { models: CatalogModel[]; catalogHash: string; force: boolean } | null =
    null;
  let periodicRefreshTimer: NodeJS.Timeout | null = null;
  let startupRetryTimer: NodeJS.Timeout | null = null;
  let startupRetryCount = 0;

  const PERIODIC_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000; // Check catalog & benchmarks every 6h automatically

  // 30s TTL + single-flight cache for non-empty `opencode models` discovery so repeated preflights stay instant.
  // Empty results are NEVER cached (prevents 30s "Sin modelos gratuitos" outage after cold-start timeouts).
  const CATALOG_TTL_MS = 30_000;
  let cachedCatalogFree:
    | {
        fetchedAt: number;
        result: Awaited<ReturnType<typeof loadDynamicCatalog>>;
      }
    | null = null;
  let cachedCatalogAll:
    | {
        fetchedAt: number;
        result: Awaited<ReturnType<typeof loadDynamicCatalog>>;
      }
    | null = null;
  let inFlightFreePromise: Promise<Awaited<ReturnType<typeof loadDynamicCatalog>>> | null = null;

  const getCachedDynamicCatalog = async (opts: {
    hostCatalog?: PreFlightRequest["hostCatalog"];
    onlyFree: boolean;
    forceRefresh?: boolean;
    nowMs: number;
  }): Promise<Awaited<ReturnType<typeof loadDynamicCatalog>>> => {
    if (opts.hostCatalog && opts.hostCatalog.length > 0) {
      return loadDynamicCatalog({
        hostCatalog: opts.hostCatalog,
        execModelsFn: options.execModelsFn,
        modelsDevData: cachedModelsDevData,
        catalogStatePath: paths.catalogStatePath,
        onlyFree: opts.onlyFree,
      });
    }

    const slot = opts.onlyFree ? cachedCatalogFree : cachedCatalogAll;
    if (
      !opts.forceRefresh &&
      slot &&
      slot.result.models.length > 0 &&
      !slot.result.fromFallback &&
      opts.nowMs - slot.fetchedAt < CATALOG_TTL_MS
    ) {
      return {
        ...slot.result,
        changed: false,
        added: [],
        removed: [],
      };
    }

    if (!opts.forceRefresh && opts.onlyFree && inFlightFreePromise) {
      return inFlightFreePromise;
    }

    const promise = loadDynamicCatalog({
      execModelsFn: options.execModelsFn,
      modelsDevData: cachedModelsDevData,
      catalogStatePath: paths.catalogStatePath,
      onlyFree: opts.onlyFree,
    });

    if (opts.onlyFree && !opts.forceRefresh) {
      inFlightFreePromise = promise;
    }

    try {
      const result = await promise;
      // Only cache non-empty live results; never lock in an empty/failed discovery for 30s
      if (result.models.length > 0 && !result.fromFallback && !result.cliFailed) {
        const entry = { fetchedAt: nowFn(), result };
        if (opts.onlyFree) {
          cachedCatalogFree = entry;
        } else {
          cachedCatalogAll = entry;
        }
        return result;
      }
      // If refresh returned empty/failed but we already have a last-known-good non-empty catalog in memory, serve it
      if (result.models.length === 0 && slot && slot.result.models.length > 0) {
        return {
          ...slot.result,
          changed: false,
          added: [],
          removed: [],
          fromFallback: true,
        };
      }
      return result;
    } finally {
      if (inFlightFreePromise === promise) {
        inFlightFreePromise = null;
      }
    }
  };

  const wss = new WebSocketServer({ noServer: true });

  const broadcast = (event: DaemonWsEvent): void => {
    const frame = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(frame);
        } catch {
          // Ignore broken pipe on individual client
        }
      }
    }
  };

  const triggerBackgroundBenchmarkRefresh = (
    models: CatalogModel[],
    catalogHash: string,
    force = false,
  ): void => {
    // Never refresh/overwrite benchmarks when catalog discovery returned 0 models
    if (models.length === 0) return;

    if (benchmarkRefreshing && activeRefreshPromise) {
      pendingBenchmarkRefresh = { models, catalogHash, force };
      return;
    }
    const needsVersionUpgrade =
      benchmarkCache !== null && benchmarkCache.version < BENCHMARK_CACHE_VERSION;
    if (
      !force &&
      !needsVersionUpgrade &&
      !shouldRefreshBenchmarks(benchmarkCache, catalogHash, nowFn())
    ) {
      return;
    }

    benchmarkRefreshing = true;
    activeRefreshPromise = refreshBenchmarks(models, catalogHash, {
      cachePath: paths.benchmarkCachePath,
      fetchFn: options.fetchFn,
      force: force || needsVersionUpgrade,
      nowMs: nowFn(),
    })
      .then((res) => {
        benchmarkCache = res.cache;
        if (res.modelsDevData) {
          cachedModelsDevData = res.modelsDevData;
        }
        broadcast({
          type: "benchmarks.refreshed",
          timestamp: nowFn(),
          payload: {
            catalogHash: res.cache.catalogHash,
            updatedAt: res.cache.updatedAt,
            entryCount: Object.keys(res.cache.entries).length,
          },
        });
      })
      .catch(() => {
        // Offline / partial failure is non-fatal
      })
      .finally(() => {
        benchmarkRefreshing = false;
        activeRefreshPromise = null;
        if (pendingBenchmarkRefresh) {
          const next = pendingBenchmarkRefresh;
          pendingBenchmarkRefresh = null;
          triggerBackgroundBenchmarkRefresh(next.models, next.catalogHash, next.force);
        }
      });
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!applyCorsHeaders(req, res)) {
        sendJson(res, 403, { error: "Origin not allowed." });
        return;
      }

      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://${host}:${boundPort}`);
      const pathname = url.pathname;
      const nowMs = nowFn();

      if (req.method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
        sendJson(res, 200, {
          ok: true,
          version: DAEMON_VERSION,
          opencodeDbAvailable: fs.existsSync(paths.opencodeDbPath),
          catalogCount: lastCatalogCount,
          benchmarkUpdatedAt: benchmarkCache?.updatedAt ?? null,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/catalog") {
        const onlyFreeParam = url.searchParams.get("onlyFree");
        const onlyFree = onlyFreeParam === null ? true : onlyFreeParam !== "0" && onlyFreeParam !== "false";
        const requestedRefresh = url.searchParams.get("refresh") === "1";
        const canRefresh = nowMs - lastRefreshRequestAt >= 30_000;
        const forceRefresh = requestedRefresh && canRefresh;
        if (forceRefresh) {
          lastRefreshRequestAt = nowMs;
        }

        const cat = await getCachedDynamicCatalog({
          onlyFree,
          forceRefresh,
          nowMs,
        });
        lastCatalogCount = cat.models.length;

        if (cat.changed) {
          broadcast({
            type: "catalog.changed",
            timestamp: nowMs,
            payload: { hash: cat.hash, added: cat.added, removed: cat.removed },
          });
        }

        if (forceRefresh || cat.changed || shouldRefreshBenchmarks(benchmarkCache, cat.hash, nowMs)) {
          triggerBackgroundBenchmarkRefresh(cat.models, cat.hash, forceRefresh);
        }

        sendJson(res, 200, {
          models: cat.models,
          hash: cat.hash,
          changed: cat.changed,
          added: cat.added,
          removed: cat.removed,
          benchmarkUpdatedAt: benchmarkCache?.updatedAt ?? null,
          benchmarkRefreshing,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/quotas") {
        const dbQuotas = readOpenCodeDbMetrics(paths.opencodeDbPath, { nowMs });
        const cooldowns = store.getActiveCooldowns(nowMs);
        const merged = mergeQuotasWithCooldowns(dbQuotas, cooldowns, nowMs);
        sendJson(res, 200, {
          quotas: merged,
          cooldowns,
          updatedAt: nowMs,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/preflight") {
        const body = await readJsonBody<PreFlightRequest>(req);
        if (typeof body.activeProvider !== "string") {
          sendJson(res, 400, { error: "Missing required field: activeProvider" });
          return;
        }

        // HARD RULE: Antigravity 100% isolated — short-circuit immediately with zero I/O
        if (!isOpenCodeProvider(body.activeProvider)) {
          const response = evaluatePreFlight(
            {
              ...body,
              prompt: typeof body.prompt === "string" ? body.prompt : "",
            },
            {
              catalog: [],
              catalogHash: "",
              quotas: {},
              cooldowns: {},
              benchmarks: null,
              benchmarkRefreshing: false,
              nowMs,
            },
          );
          sendJson(res, 200, response);
          return;
        }

        const cat = await getCachedDynamicCatalog({
          hostCatalog: body.hostCatalog,
          onlyFree: true,
          forceRefresh: false,
          nowMs,
        });
        lastCatalogCount = cat.models.length;

        if (cat.changed) {
          broadcast({
            type: "catalog.changed",
            timestamp: nowMs,
            payload: { hash: cat.hash, added: cat.added, removed: cat.removed },
          });
        }

        // Non-blocking background refresh if catalog changed or TTL > 24h; respond immediately from cache
        if (cat.changed || shouldRefreshBenchmarks(benchmarkCache, cat.hash, nowMs)) {
          triggerBackgroundBenchmarkRefresh(cat.models, cat.hash, false);
        }

        const dbQuotas = readOpenCodeDbMetrics(paths.opencodeDbPath, { nowMs });
        const cooldowns = store.getActiveCooldowns(nowMs);

        const response = evaluatePreFlight(
          {
            ...body,
            prompt: typeof body.prompt === "string" ? body.prompt : "",
          },
          {
            catalog: cat.models,
            catalogHash: cat.hash,
            quotas: dbQuotas,
            cooldowns,
            benchmarks: benchmarkCache,
            benchmarkRefreshing,
            nowMs,
          },
        );

        sendJson(res, 200, response);
        return;
      }

      if (req.method === "POST" && pathname === "/api/clean-thread") {
        const body = await readJsonBody<CleanThreadRequest>(req);
        if (body.messages !== undefined && !Array.isArray(body.messages)) {
          sendJson(res, 400, { error: "messages must be an array." });
          return;
        }
        const safeMessages = (body.messages ?? []).slice(0, 500).filter(
          (m): m is CleanThreadRequest["messages"][number] =>
            Boolean(m) &&
            typeof m === "object" &&
            typeof m.text === "string",
        );
        const safeReq: CleanThreadRequest = {
          prompt: typeof body.prompt === "string" ? body.prompt.slice(0, 200_000) : "",
          messages: safeMessages,
          targetModelId: typeof body.targetModelId === "string" ? body.targetModelId.slice(0, 160) : undefined,
          threadTitle: typeof body.threadTitle === "string" ? body.threadTitle.slice(0, 140) : undefined,
          useLlm: body.useLlm,
        };
        const heuristic = buildCleanThreadTransfer(safeReq);
        let result = heuristic;

        if (safeReq.useLlm !== false && safeMessages.length >= 3 && heuristic.originalTokens >= 600) {
          const cat = await getCachedDynamicCatalog({
            onlyFree: true,
            forceRefresh: false,
            nowMs,
          });
          const dbQuotas = readOpenCodeDbMetrics(paths.opencodeDbPath, { nowMs });
          const cooldowns = store.getActiveCooldowns(nowMs);
          result = await summarizeThreadWithAlternateModel({
            request: safeReq,
            heuristic,
            catalog: cat.models,
            quotas: dbQuotas,
            cooldowns,
            benchmarks: benchmarkCache,
            nowMs,
            execRunFn: options.execRunFn,
          });
        }

        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/budgets") {
        sendJson(res, 200, { budgets: store.listBudgets() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/budgets") {
        const body = await readJsonBody<RegisterBudgetRequest>(req);
        if (!body.modelId || typeof body.modelId !== "string") {
          sendJson(res, 400, { error: "Missing required field: modelId" });
          return;
        }
        if (/antigravity/i.test(body.modelId)) {
          sendJson(res, 400, { error: "Antigravity models are isolated." });
          return;
        }
        if (![0, 10, 25, 50].includes(body.capPercent)) {
          sendJson(res, 400, { error: "capPercent must be one of 0, 10, 25, 50." });
          return;
        }

        const dbQuotas = readOpenCodeDbMetrics(paths.opencodeDbPath, { nowMs });
        const shortId = body.modelId.includes("/")
          ? body.modelId.slice(body.modelId.indexOf("/") + 1)
          : body.modelId;
        const quotaStats = dbQuotas[body.modelId] ?? dbQuotas[shortId];

        const budget = store.registerBudget(body, quotaStats, nowMs);
        broadcast({
          type: "budget.updated",
          timestamp: nowMs,
          payload: budget,
        });
        sendJson(res, 201, { budget });
        return;
      }

      if (req.method === "POST" && pathname === "/api/budgets/report") {
        const body = await readJsonBody<{
          id?: string;
          budgetId?: string;
          sessionId?: string;
          threadId?: string;
          modelId?: string;
          capPercent?: number;
          tokensUsed?: number;
          stepsUsed?: number;
          maxTokens?: number | null;
          maxSteps?: number | null;
          status?: "active" | "completed" | "exceeded" | "cancelled";
          exceededReason?: string;
        }>(req);

        const validReportStatuses = new Set(["active", "completed", "exceeded", "cancelled"]);
        if (body.status !== undefined && !validReportStatuses.has(body.status)) {
          sendJson(res, 400, { error: "Invalid status value." });
          return;
        }
        if (typeof body.modelId === "string" && /antigravity/i.test(body.modelId)) {
          sendJson(res, 400, { error: "Antigravity models are isolated." });
          return;
        }
        const safeTokensUsed =
          typeof body.tokensUsed === "number" && Number.isFinite(body.tokensUsed)
            ? Math.max(0, Math.round(body.tokensUsed))
            : undefined;
        const safeStepsUsed =
          typeof body.stepsUsed === "number" && Number.isFinite(body.stepsUsed)
            ? Math.max(0, Math.round(body.stepsUsed))
            : undefined;
        const safeExceededReason =
          typeof body.exceededReason === "string"
            ? body.exceededReason.trim().slice(0, 300)
            : undefined;

        const targetId = typeof (body.budgetId ?? body.id) === "string" ? (body.budgetId ?? body.id)!.slice(0, 128) : undefined;
        let updated = targetId
          ? store.updateBudgetUsage(
              targetId,
              {
                tokensUsed: safeTokensUsed,
                stepsUsed: safeStepsUsed,
                status: body.status,
                exceededReason: safeExceededReason,
              },
              nowMs,
            )
          : null;

        if (!updated) {
          sendJson(res, 404, { error: "Budget not found." });
          return;
        }

        broadcast({
          type: "budget.updated",
          timestamp: nowMs,
          payload: updated,
        });
        sendJson(res, 200, { budget: updated });
        return;
      }

      if (req.method === "POST" && pathname === "/api/cooldowns") {
        const body = await readJsonBody<CooldownReportRequest>(req);
        if (!body.modelId || typeof body.modelId !== "string") {
          sendJson(res, 400, { error: "Missing required field: modelId" });
          return;
        }
        if (/antigravity/i.test(body.modelId) || (typeof body.providerId === "string" && /antigravity/i.test(body.providerId))) {
          sendJson(res, 400, { error: "Antigravity models are isolated." });
          return;
        }
        const cooldown = store.recordCooldown(body, nowMs);
        broadcast({
          type: "cooldown.triggered",
          timestamp: nowMs,
          payload: cooldown,
        });
        sendJson(res, 201, { cooldown });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/cooldowns/")) {
        const encoded = pathname.slice("/api/cooldowns/".length);
        let modelId = "";
        try {
          modelId = decodeURIComponent(encoded);
        } catch {
          sendJson(res, 400, { error: "Malformed modelId parameter." });
          return;
        }
        if (!modelId) {
          sendJson(res, 400, { error: "Missing modelId parameter." });
          return;
        }
        const cleared = store.clearCooldown(modelId, nowMs);
        if (cleared) {
          broadcast({
            type: "quotas.updated",
            timestamp: nowMs,
            payload: { clearedModelId: modelId },
          });
        }
        sendJson(res, 200, { ok: true, cleared, modelId });
        return;
      }

      if (req.method === "POST" && pathname === "/api/open-config") {
        let targetPath = paths.opencodeConfigPath;
        if (!fs.existsSync(targetPath)) {
          const siblingJson = targetPath.replace(/\.jsonc$/i, ".json");
          if (siblingJson !== targetPath && fs.existsSync(siblingJson)) {
            targetPath = siblingJson;
          }
        }
        const exists = fs.existsSync(targetPath);
        const openTarget = exists ? targetPath : path.dirname(targetPath);
        const openable = fs.existsSync(openTarget);

        if (!openable) {
          sendJson(res, 200, {
            ok: false,
            opened: false,
            path: targetPath,
            exists: false,
            error: "Archivo de configuración no encontrado.",
          });
          return;
        }

        const opener = options.openConfigFn ?? defaultOpenPathInOs;
        const openRes = await opener(openTarget);
        sendJson(res, 200, {
          ok: true,
          opened: openRes.opened,
          path: targetPath,
          exists,
          ...(openRes.error ? { error: openRes.error } : {}),
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal server error";
      const status = message.includes("too large")
        ? 413
        : message.includes("Invalid JSON")
          ? 400
          : 500;
      const safeError = status === 500 ? "Internal server error" : message;
      sendJson(res, status, { error: safeError });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${host}:${boundPort}`);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const runBackgroundSyncCheck = async (): Promise<void> => {
    try {
      const nowMs = nowFn();
      const cat = await getCachedDynamicCatalog({
        onlyFree: true,
        forceRefresh: true,
        nowMs,
      });
      lastCatalogCount = cat.models.length;

      // If startup discovery returned 0 models (or fell back due to CLI failure), schedule a short retry
      if ((cat.models.length === 0 || cat.cliFailed) && startupRetryCount < 5) {
        const delayMs = [5_000, 10_000, 20_000, 30_000, 60_000][startupRetryCount] ?? 30_000;
        startupRetryCount += 1;
        if (startupRetryTimer) clearTimeout(startupRetryTimer);
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = null;
          void runBackgroundSyncCheck();
        }, delayMs);
        startupRetryTimer.unref();
      } else if (cat.models.length > 0 && !cat.cliFailed) {
        startupRetryCount = 0;
      }

      if (cat.changed) {
        broadcast({
          type: "catalog.changed",
          timestamp: nowMs,
          payload: { hash: cat.hash, added: cat.added, removed: cat.removed },
        });
      }
      if (cat.models.length > 0 && !cat.fromFallback) {
        const needsUpgrade =
          benchmarkCache !== null && benchmarkCache.version < BENCHMARK_CACHE_VERSION;
        if (cat.changed || needsUpgrade || shouldRefreshBenchmarks(benchmarkCache, cat.hash, nowMs)) {
          triggerBackgroundBenchmarkRefresh(cat.models, cat.hash, needsUpgrade);
        }
      }
    } catch {
      // Never crash daemon if offline during scheduled sync
    }
  };

  const start = async (): Promise<{ host: string; port: number }> => {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(boundPort, host, () => {
        server.off("error", reject);
        const addr = server.address();
        if (addr && typeof addr === "object") {
          boundPort = addr.port;
        }
        // Proactive non-blocking sync at startup + automatic 6h background loop
        void runBackgroundSyncCheck();
        if (!periodicRefreshTimer) {
          periodicRefreshTimer = setInterval(() => {
            void runBackgroundSyncCheck();
          }, PERIODIC_SYNC_INTERVAL_MS);
          periodicRefreshTimer.unref();
        }
        resolve({ host, port: boundPort });
      });
    });
  };

  const stop = async (): Promise<void> => {
    if (periodicRefreshTimer) {
      clearInterval(periodicRefreshTimer);
      periodicRefreshTimer = null;
    }
    if (startupRetryTimer) {
      clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
    }
    pendingBenchmarkRefresh = null;
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    server,
    wss,
    host,
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${host}:${boundPort}`;
    },
    get wsUrl() {
      return `ws://${host}:${boundPort}/ws`;
    },
    start,
    stop,
    broadcast,
  };
}
