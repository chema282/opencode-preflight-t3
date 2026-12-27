import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  type CatalogModel,
  type CleanThreadRequest,
  type CleanThreadResponse,
  type CooldownRecord,
  type CooldownReportRequest,
  type DaemonWsEvent,
  type ModelQuotaStats,
  type PreFlightRequest,
  type PreFlightResponse,
  type RegisterBudgetRequest,
  type TaskBudgetRecord,
} from "@opencode-preflight/shared";

declare global {
  interface Window {
    __OPENCODE_PREFLIGHT_DAEMON_URL__?: string;
  }
}

export interface OpenConfigResponse {
  ok: boolean;
  opened?: boolean;
  path?: string;
  exists?: boolean;
  error?: string;
  message?: string;
}

export interface DaemonHealthResponse {
  ok: boolean;
  status?: string;
  version?: string;
  catalogCount?: number;
}

export interface PreFlightClient {
  baseUrl: string;
  wsUrl: string;
  checkHealth: () => Promise<DaemonHealthResponse>;
  fetchCatalog: () => Promise<CatalogModel[]>;
  fetchQuotas: () => Promise<ModelQuotaStats[]>;
  fetchBudgets: () => Promise<TaskBudgetRecord[]>;
  evaluate: (req: PreFlightRequest) => Promise<PreFlightResponse>;
  requestCleanThread: (req: CleanThreadRequest) => Promise<CleanThreadResponse>;
  registerBudget: (req: RegisterBudgetRequest) => Promise<TaskBudgetRecord>;
  reportCooldown: (req: CooldownReportRequest) => Promise<CooldownRecord>;
  clearCooldown: (modelId: string) => Promise<{ ok: boolean }>;
  openConfig: () => Promise<OpenConfigResponse>;
}

export function resolveDaemonBaseUrl(overrideUrl?: string): string {
  if (overrideUrl && overrideUrl.trim()) {
    return overrideUrl.replace(/\/+$/, "");
  }
  if (typeof window !== "undefined" && window.__OPENCODE_PREFLIGHT_DAEMON_URL__) {
    return window.__OPENCODE_PREFLIGHT_DAEMON_URL__.replace(/\/+$/, "");
  }
  const envUrl =
    typeof import.meta !== "undefined" &&
    (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_PREFLIGHT_DAEMON_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.replace(/\/+$/, "");
  }
  return `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
}

export function toDaemonWsUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  const wsBase = normalized.startsWith("https://")
    ? normalized.replace(/^https:\/\//, "wss://")
    : normalized.replace(/^http:\/\//, "ws://");
  return `${wsBase}/ws`;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const signal =
    init?.signal ??
    (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(15_000)
      : undefined);
  const response = await fetch(url, {
    ...init,
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Daemon HTTP ${response.status}: ${text || response.statusText}`);
  }
  return (await response.json()) as T;
}

export function createPreFlightClient(overrideBaseUrl?: string): PreFlightClient {
  const baseUrl = resolveDaemonBaseUrl(overrideBaseUrl);
  const wsUrl = toDaemonWsUrl(baseUrl);

  return {
    baseUrl,
    wsUrl,

    async checkHealth() {
      return fetchJson<DaemonHealthResponse>(`${baseUrl}/health`, { method: "GET" });
    },

    async fetchCatalog() {
      const data = await fetchJson<CatalogModel[] | { models?: CatalogModel[] }>(
        `${baseUrl}/api/catalog`,
        { method: "GET" },
      );
      if (Array.isArray(data)) return data;
      return Array.isArray(data.models) ? data.models : [];
    },

    async fetchQuotas() {
      const data = await fetchJson<
        ModelQuotaStats[] | { quotas?: ModelQuotaStats[] | Record<string, ModelQuotaStats> }
      >(`${baseUrl}/api/quotas`, { method: "GET" });
      if (Array.isArray(data)) return data;
      if (Array.isArray(data.quotas)) return data.quotas;
      if (data.quotas && typeof data.quotas === "object") {
        const seen = new Set<string>();
        const list: ModelQuotaStats[] = [];
        for (const stat of Object.values(data.quotas)) {
          if (stat && typeof stat.modelId === "string" && !seen.has(stat.modelId)) {
            seen.add(stat.modelId);
            list.push(stat);
          }
        }
        return list;
      }
      return [];
    },

    async fetchBudgets() {
      const data = await fetchJson<TaskBudgetRecord[] | { budgets?: TaskBudgetRecord[] }>(
        `${baseUrl}/api/budgets`,
        { method: "GET" },
      );
      if (Array.isArray(data)) return data;
      return Array.isArray(data.budgets) ? data.budgets : [];
    },

    async evaluate(req) {
      return fetchJson<PreFlightResponse>(`${baseUrl}/api/preflight`, {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    async requestCleanThread(req) {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(25_000)
          : undefined;
      return fetchJson<CleanThreadResponse>(`${baseUrl}/api/clean-thread`, {
        method: "POST",
        body: JSON.stringify(req),
        signal,
      });
    },

    async registerBudget(req) {
      const data = await fetchJson<TaskBudgetRecord | { budget: TaskBudgetRecord }>(
        `${baseUrl}/api/budgets`,
        {
          method: "POST",
          body: JSON.stringify(req),
        },
      );
      return "budget" in data ? data.budget : data;
    },

    async reportCooldown(req) {
      const data = await fetchJson<CooldownRecord | { cooldown: CooldownRecord }>(
        `${baseUrl}/api/cooldowns`,
        {
          method: "POST",
          body: JSON.stringify(req),
        },
      );
      return "cooldown" in data ? data.cooldown : data;
    },

    async clearCooldown(modelId) {
      return fetchJson<{ ok: boolean }>(
        `${baseUrl}/api/cooldowns/${encodeURIComponent(modelId)}`,
        { method: "DELETE" },
      );
    },

    async openConfig() {
      return fetchJson<OpenConfigResponse>(`${baseUrl}/api/open-config`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    },
  };
}

export interface UsePreFlightClientOptions {
  baseUrl?: string;
  enableWebSocket?: boolean;
  onEvent?: (event: DaemonWsEvent) => void;
}

export interface UsePreFlightClientResult extends PreFlightClient {
  wsConnected: boolean;
  lastEvent: DaemonWsEvent | null;
}

export function usePreFlightClient(
  options: UsePreFlightClientOptions = {},
): UsePreFlightClientResult {
  const { baseUrl: overrideBaseUrl, enableWebSocket = true, onEvent } = options;
  const client = useMemo(() => createPreFlightClient(overrideBaseUrl), [overrideBaseUrl]);
  const [wsConnected, setWsConnected] = useState(false);
  const [lastEvent, setLastEvent] = useState<DaemonWsEvent | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!enableWebSocket || typeof WebSocket === "undefined") return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let retryDelayMs = 1000;

    const connect = () => {
      if (disposed) return;
      try {
        socket = new WebSocket(client.wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      socket.onopen = () => {
        if (disposed) return;
        retryDelayMs = 1000;
        setWsConnected(true);
      };

      socket.onmessage = (msg) => {
        if (disposed) return;
        try {
          const parsed = JSON.parse(String(msg.data)) as DaemonWsEvent;
          if (parsed && typeof parsed.type === "string") {
            setLastEvent(parsed);
            onEventRef.current?.(parsed);
          }
        } catch {
          // Ignore malformed frames
        }
      };

      socket.onerror = () => {
        // Handled by onclose
      };

      socket.onclose = () => {
        if (disposed) return;
        setWsConnected(false);
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      reconnectTimer = window.setTimeout(() => {
        retryDelayMs = Math.min(retryDelayMs * 2, 10_000);
        connect();
      }, retryDelayMs);
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close();
      }
    };
  }, [client.wsUrl, enableWebSocket]);

  const checkHealth = useCallback(() => client.checkHealth(), [client]);
  const fetchCatalog = useCallback(() => client.fetchCatalog(), [client]);
  const fetchQuotas = useCallback(() => client.fetchQuotas(), [client]);
  const fetchBudgets = useCallback(() => client.fetchBudgets(), [client]);
  const evaluate = useCallback((req: PreFlightRequest) => client.evaluate(req), [client]);
  const requestCleanThread = useCallback(
    (req: CleanThreadRequest) => client.requestCleanThread(req),
    [client],
  );
  const registerBudget = useCallback(
    (req: RegisterBudgetRequest) => client.registerBudget(req),
    [client],
  );
  const reportCooldown = useCallback(
    (req: CooldownReportRequest) => client.reportCooldown(req),
    [client],
  );
  const clearCooldown = useCallback((modelId: string) => client.clearCooldown(modelId), [client]);
  const openConfig = useCallback(() => client.openConfig(), [client]);

  return useMemo(
    () => ({
      baseUrl: client.baseUrl,
      wsUrl: client.wsUrl,
      wsConnected,
      lastEvent,
      checkHealth,
      fetchCatalog,
      fetchQuotas,
      fetchBudgets,
      evaluate,
      requestCleanThread,
      registerBudget,
      reportCooldown,
      clearCooldown,
      openConfig,
    }),
    [
      client.baseUrl,
      client.wsUrl,
      wsConnected,
      lastEvent,
      checkHealth,
      fetchCatalog,
      fetchQuotas,
      fetchBudgets,
      evaluate,
      requestCleanThread,
      registerBudget,
      reportCooldown,
      clearCooldown,
      openConfig,
    ],
  );
}
