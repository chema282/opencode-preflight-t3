import { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatTaskCapLabel,
  isOpenCodeProvider,
  type BudgetCapPercent,
  type CatalogModel,
  type ModelQuotaStats,
  type PreFlightModalState,
  type PreFlightResponse,
  type TaskBudgetRecord,
  type ThreadMessageSummary,
} from "@opencode-preflight/shared";
import {
  OpenCodePreFlightModal,
  type PreFlightConfirmPayload,
} from "../components/OpenCodePreFlightModal";
import { OpenCodeQuotaPill } from "../components/OpenCodeQuotaPill";
import { usePreFlightClient } from "../hooks/usePreFlightClient";
import { shouldTriggerPreFlight } from "../hooks/usePreFlightTrigger";
import "../styles/preflight.css";
import "../styles/workbench.css";

type EffortLevel = "Low" | "Medium" | "High" | "Max";

type ScenarioId =
  | "antigravity"
  | "switch-to-opencode"
  | "opencode-light"
  | "heavy-thread"
  | "simulate-429"
  | "loading"
  | "empty";

interface DispatchRecord {
  timestamp: string;
  provider: string;
  modelId: string;
  modelName: string;
  preservedEffort: EffortLevel;
  capPercent: BudgetCapPercent | null;
  cleanThread: boolean;
  interceptedByPreFlight: boolean;
  reason: string;
  sentPrompt: string;
}

const ANTIGRAVITY_MODEL = {
  id: "antigravity/gemini-neon-high",
  providerId: "antigravity",
  displayName: "Gemini Neon High",
};

const HEAVY_THREAD_MESSAGES: ThreadMessageSummary[] = [
  {
    role: "user",
    provider: "antigravity",
    text: "Analiza toda la arquitectura de planificación de trayectorias ROS 2 Nav2 y refactoriza el controlador C++ eliminando asignaciones en el bucle de control.",
    tokenEstimate: 18_500,
  },
  {
    role: "assistant",
    provider: "antigravity",
    text: "Se revisaron los nodos de costmap, planner_server y controller_server, junto con las dependencias de colcon y benchmarks de latencia.",
    tokenEstimate: 31_000,
  },
  {
    role: "user",
    provider: "antigravity",
    text: "Ahora pasa los cambios concretos del controlador a una implementación modular con tests unitarios en GoogleTest.",
    tokenEstimate: 18_500,
  },
];

export function T3WorkbenchApp() {
  const [daemonOnline, setDaemonOnline] = useState(false);
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [quotas, setQuotas] = useState<ModelQuotaStats[]>([]);
  const [budgets, setBudgets] = useState<TaskBudgetRecord[]>([]);

  // Composer state (simulates T3 Code native composer)
  const [activeProvider, setActiveProvider] = useState<string>("antigravity");
  const [previousProvider, setPreviousProvider] = useState<string | null>(null);
  const [selectedOpenCodeModelId, setSelectedOpenCodeModelId] = useState<string>("");
  const [effort, setEffort] = useState<EffortLevel>("High");
  const [prompt, setPrompt] = useState<string>(
    "Refactoriza el controlador C++ del planner para reducir copias de memoria en el ciclo de 50 Hz.",
  );
  const [hasImages, setHasImages] = useState(false);
  const [estimatedTokens, setEstimatedTokens] = useState<number>(3_200);
  const [coldCache, setColdCache] = useState<boolean>(false);
  const [activeCap, setActiveCap] = useState<BudgetCapPercent>(25);

  // Workbench scenario & modal state
  const [activeScenario, setActiveScenario] = useState<ScenarioId>("antigravity");
  const [simulatedCooldownModelId, setSimulatedCooldownModelId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalState, setModalState] = useState<PreFlightModalState>("normal");
  const [modalData, setModalData] = useState<PreFlightResponse | null>(null);
  const [cleanThreadActive, setCleanThreadActive] = useState(false);

  const [lastDispatch, setLastDispatch] = useState<DispatchRecord | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const refreshDaemonState = useCallback(
    async (clientRef: {
      checkHealth: () => Promise<{ ok: boolean }>;
      fetchCatalog: () => Promise<CatalogModel[]>;
      fetchQuotas: () => Promise<ModelQuotaStats[]>;
      fetchBudgets: () => Promise<TaskBudgetRecord[]>;
    }) => {
      try {
        const health = await clientRef.checkHealth();
        setDaemonOnline(Boolean(health.ok));
        const [nextCatalog, nextQuotas, nextBudgets] = await Promise.all([
          clientRef.fetchCatalog().catch(() => []),
          clientRef.fetchQuotas().catch(() => []),
          clientRef.fetchBudgets().catch(() => []),
        ]);
        setCatalog(nextCatalog);
        setQuotas(nextQuotas);
        setBudgets(nextBudgets);
        setSelectedOpenCodeModelId((prev) => {
          if (prev && nextCatalog.some((m) => m.id === prev)) return prev;
          return nextCatalog[0]?.id ?? prev;
        });
      } catch {
        setDaemonOnline(false);
      }
    },
    [],
  );

  const client = usePreFlightClient({
    enableWebSocket: true,
    onEvent: () => {
      void refreshDaemonState(client);
    },
  });

  const { checkHealth, fetchCatalog, fetchQuotas, fetchBudgets } = client;

  useEffect(() => {
    void refreshDaemonState({ checkHealth, fetchCatalog, fetchQuotas, fetchBudgets });
  }, [checkHealth, fetchCatalog, fetchQuotas, fetchBudgets, refreshDaemonState]);

  const activeOpenCodeModel = useMemo(() => {
    return catalog.find((m) => m.id === selectedOpenCodeModelId) ?? catalog[0];
  }, [catalog, selectedOpenCodeModelId]);

  const activeOpenCodeQuota = useMemo(() => {
    if (!activeOpenCodeModel) return quotas[0];
    return (
      quotas.find(
        (q) =>
          q.modelId === activeOpenCodeModel.modelId ||
          `${q.providerId}/${q.modelId}` === activeOpenCodeModel.id ||
          q.modelId === activeOpenCodeModel.id,
      ) ?? quotas[0]
    );
  }, [activeOpenCodeModel, quotas]);

  const handleModelDropdownChange = (value: string) => {
    if (value === ANTIGRAVITY_MODEL.id) {
      setPreviousProvider(activeProvider);
      setActiveProvider("antigravity");
      setActiveScenario("antigravity");
    } else {
      setPreviousProvider(activeProvider);
      setActiveProvider("opencode");
      setSelectedOpenCodeModelId(value);
      setActiveScenario(
        !isOpenCodeProvider(activeProvider) ? "switch-to-opencode" : "opencode-light",
      );
    }
  };

  const evaluateAndOpenModal = useCallback(
    async (opts: {
      manualTrigger: boolean;
      overrideProvider?: string;
      overridePrevProvider?: string | null;
      overrideTokens?: number;
      overrideColdCache?: boolean;
      overrideModelId?: string;
    }) => {
      const provider = opts.overrideProvider ?? activeProvider;
      if (!isOpenCodeProvider(provider)) return;

      const tokens = opts.overrideTokens ?? estimatedTokens;
      const isCold = opts.overrideColdCache ?? coldCache;
      const modelId = opts.overrideModelId ?? selectedOpenCodeModelId;

      setCleanThreadActive(false);
      setModalData(null);
      setModalState("cargando");
      setModalOpen(true);

      try {
        const resp = await client.evaluate({
          prompt,
          selectedModelId: modelId || undefined,
          previousProvider:
            opts.overridePrevProvider !== undefined
              ? (opts.overridePrevProvider ?? undefined)
              : (previousProvider ?? undefined),
          activeProvider: "opencode",
          messages: tokens >= 40_000 ? HEAVY_THREAD_MESSAGES : [],
          estimatedThreadTokens: tokens,
          lastMessageAt: isCold ? Date.now() - 10 * 60 * 1000 : Date.now(),
          hasImages,
          manualTrigger: opts.manualTrigger,
        });
        setModalData(resp);
        setModalState(resp.state);
      } catch {
        setModalData(null);
        setModalState("vacio");
      }
    },
    [
      activeProvider,
      client,
      coldCache,
      estimatedTokens,
      hasImages,
      previousProvider,
      prompt,
      selectedOpenCodeModelId,
    ],
  );

  const handleSend = useCallback(async () => {
    const isCooldown = Boolean(
      activeOpenCodeQuota?.inCooldown ||
        (simulatedCooldownModelId &&
          (simulatedCooldownModelId === selectedOpenCodeModelId ||
            simulatedCooldownModelId === activeOpenCodeModel?.modelId)),
    );

    const decision = shouldTriggerPreFlight({
      activeProvider,
      previousProvider,
      estimatedThreadTokens: estimatedTokens,
      coldCache,
      selectedModelInCooldown: isCooldown,
      manualTrigger: false,
    });

    if (!decision.trigger) {
      const modelName = isOpenCodeProvider(activeProvider)
        ? (activeOpenCodeModel?.displayName ?? selectedOpenCodeModelId ?? "OpenCode")
        : ANTIGRAVITY_MODEL.displayName;
      const modelId = isOpenCodeProvider(activeProvider)
        ? (activeOpenCodeModel?.id ?? selectedOpenCodeModelId)
        : ANTIGRAVITY_MODEL.id;

      setLastDispatch({
        timestamp: new Date().toLocaleTimeString("es-ES", { hour12: false }),
        provider: activeProvider,
        modelId,
        modelName,
        preservedEffort: effort,
        capPercent: isOpenCodeProvider(activeProvider) ? activeCap : null,
        cleanThread: false,
        interceptedByPreFlight: false,
        reason: isOpenCodeProvider(activeProvider)
          ? "Envío directo (hilo ligero, modelo sano)"
          : "Antigravity aislado (0 intercepción)",
        sentPrompt: prompt,
      });
      showToast(
        isOpenCodeProvider(activeProvider)
          ? `Envío directo con ${modelName} (esfuerzo ${effort})`
          : `Envío directo en Antigravity (${ANTIGRAVITY_MODEL.displayName}, esfuerzo ${effort})`,
      );
      return;
    }

    await evaluateAndOpenModal({ manualTrigger: false });
  }, [
    activeCap,
    activeOpenCodeModel,
    activeOpenCodeQuota,
    activeProvider,
    coldCache,
    effort,
    estimatedTokens,
    evaluateAndOpenModal,
    previousProvider,
    prompt,
    selectedOpenCodeModelId,
    showToast,
    simulatedCooldownModelId,
  ]);

  const handleConfirmPreFlight = useCallback(
    async (payload: PreFlightConfirmPayload) => {
      setModalOpen(false);
      setActiveCap(payload.capPercent);
      setSelectedOpenCodeModelId(payload.model.id);
      setPreviousProvider("opencode");
      setColdCache(false);

      let finalPrompt = prompt;
      if (payload.cleanThread) {
        try {
          const cleanResp = await client.requestCleanThread({
            prompt,
            messages: HEAVY_THREAD_MESSAGES,
            targetModelId: payload.model.id,
          });
          finalPrompt = cleanResp.transferPrompt;
        } catch {
          finalPrompt = `[Hilo limpio]\n\n${prompt}`;
        }
      }

      try {
        await client.registerBudget({
          threadId: "workbench-thread",
          modelId: payload.model.id,
          capPercent: payload.capPercent,
          cleanThread: payload.cleanThread,
        });
        const nextBudgets = await client.fetchBudgets().catch(() => []);
        setBudgets(nextBudgets);
      } catch {
        // Non-fatal in offline preview
      }

      setLastDispatch({
        timestamp: new Date().toLocaleTimeString("es-ES", { hour12: false }),
        provider: "opencode",
        modelId: payload.model.id,
        modelName: payload.model.displayName,
        preservedEffort: effort,
        capPercent: payload.capPercent,
        cleanThread: payload.cleanThread,
        interceptedByPreFlight: true,
        reason: modalData?.triggerReason ?? "preflight",
        sentPrompt: finalPrompt,
      });

      const capLabel =
        payload.capPercent === 0 ? "Libre" : `tope ${formatTaskCapLabel(payload.capPercent)}`;
      showToast(
        `Enviado con ${payload.model.displayName} · ${capLabel} · esfuerzo ${effort}${
          payload.cleanThread ? " · hilo limpio" : ""
        }`,
      );
    },
    [client, effort, modalData?.triggerReason, prompt, showToast],
  );

  // Scenario handlers
  const applyScenario = async (scenario: ScenarioId) => {
    setActiveScenario(scenario);

    if (scenario === "antigravity") {
      setModalOpen(false);
      setActiveProvider("antigravity");
      setPreviousProvider("antigravity");
      setEstimatedTokens(3_200);
      setColdCache(false);
      return;
    }

    if (scenario === "switch-to-opencode") {
      setModalOpen(false);
      setPreviousProvider("antigravity");
      setActiveProvider("opencode");
      setEstimatedTokens(6_400);
      setColdCache(true);
      return;
    }

    if (scenario === "opencode-light") {
      setModalOpen(false);
      setPreviousProvider("opencode");
      setActiveProvider("opencode");
      setEstimatedTokens(2_400);
      setColdCache(false);
      return;
    }

    if (scenario === "heavy-thread") {
      setPreviousProvider("antigravity");
      setActiveProvider("opencode");
      setEstimatedTokens(68_000);
      setColdCache(true);
      await evaluateAndOpenModal({
        manualTrigger: false,
        overrideProvider: "opencode",
        overridePrevProvider: "antigravity",
        overrideTokens: 68_000,
        overrideColdCache: true,
      });
      return;
    }

    if (scenario === "simulate-429") {
      setPreviousProvider("opencode");
      setActiveProvider("opencode");
      const targetModel = activeOpenCodeModel?.id ?? catalog[0]?.id ?? "opencode/deepseek-v4.1-flash-free";
      try {
        await client.reportCooldown({
          modelId: targetModel,
          providerId: "opencode",
          reason: "provider.free-limit (simulación workbench)",
          cooldownMinutes: 14,
          source: "manual",
        });
        setSimulatedCooldownModelId(targetModel);
        await refreshDaemonState(client);
      } catch {
        showToast("No se pudo conectar al daemon para registrar 429");
      }
      await evaluateAndOpenModal({
        manualTrigger: false,
        overrideProvider: "opencode",
        overridePrevProvider: "opencode",
        overrideModelId: targetModel,
        overrideTokens: 4_000,
        overrideColdCache: false,
      });
      return;
    }

    if (scenario === "loading") {
      setActiveProvider("opencode");
      setModalData(null);
      setModalState("cargando");
      setModalOpen(true);
      return;
    }

    if (scenario === "empty") {
      setActiveProvider("opencode");
      setModalData(null);
      setModalState("vacio");
      setModalOpen(true);
    }
  };

  const handleClear429 = async () => {
    const target = simulatedCooldownModelId ?? activeOpenCodeModel?.id;
    if (!target) return;
    try {
      await client.clearCooldown(target);
      setSimulatedCooldownModelId(null);
      await refreshDaemonState(client);
      showToast("Cooldown 429 limpiado");
    } catch {
      showToast("No se pudo limpiar el cooldown 429");
    }
  };

  const handleOpenConfig = async () => {
    try {
      const resp = await client.openConfig();
      showToast(resp.path ? `Configuración: ${resp.path}` : "Abriendo opencode.jsonc…");
    } catch {
      showToast("Abriendo opencode.jsonc…");
    }
  };

  const dropdownValue = isOpenCodeProvider(activeProvider)
    ? selectedOpenCodeModelId || catalog[0]?.id || ""
    : ANTIGRAVITY_MODEL.id;

  return (
    <div className="wb-shell" data-testid="t3-workbench">
      <header className="wb-header">
        <div>
          <h1 className="wb-title">T3 Code · OpenCode Pre-Flight Workbench</h1>
          <p className="wb-sub">
            Entorno interactivo conectado al motor local para verificar aislamiento de Antigravity,
            cuotas reales y pop-up definitivo.
          </p>
        </div>

        <div className="wb-status-group">
          <span
            className={daemonOnline ? "wb-badge wb-badge--online" : "wb-badge wb-badge--offline"}
            data-testid="daemon-status-badge"
          >
            <span className="wb-dot" aria-hidden="true" />
            {daemonOnline ? `Daemon online (${catalog.length} modelos)` : "Daemon offline"}
          </span>
          <span
            className={
              client.wsConnected ? "wb-badge wb-badge--online" : "wb-badge"
            }
            data-testid="ws-status-badge"
          >
            WS {client.wsConnected ? "conectado" : "desconectado"}
          </span>
        </div>
      </header>

      <section className="wb-scenarios" aria-label="Controles de escenarios Workbench">
        <span className="wb-scenarios-label">
          Controles de verificación (Workbench · no existen en T3 Code real)
        </span>
        <div className="wb-scenarios-row">
          <button
            type="button"
            className={activeScenario === "antigravity" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"}
            data-testid="scenario-antigravity"
            onClick={() => void applyScenario("antigravity")}
          >
            Antigravity activo
          </button>
          <button
            type="button"
            className={
              activeScenario === "switch-to-opencode" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"
            }
            data-testid="scenario-switch-opencode"
            onClick={() => void applyScenario("switch-to-opencode")}
          >
            Cambio Antigravity → OpenCode
          </button>
          <button
            type="button"
            className={
              activeScenario === "opencode-light" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"
            }
            data-testid="scenario-opencode-light"
            onClick={() => void applyScenario("opencode-light")}
          >
            OpenCode hilo ligero
          </button>
          <button
            type="button"
            className={
              activeScenario === "heavy-thread" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"
            }
            data-testid="scenario-heavy-thread"
            onClick={() => void applyScenario("heavy-thread")}
          >
            Hilo cargado (68k)
          </button>
          <button
            type="button"
            className={
              activeScenario === "simulate-429"
                ? "wb-sc-btn wb-sc-btn--active"
                : "wb-sc-btn wb-sc-btn--coral"
            }
            data-testid="scenario-simulate-429"
            onClick={() => void applyScenario("simulate-429")}
          >
            Simular 429
          </button>
          {simulatedCooldownModelId && (
            <button
              type="button"
              className="wb-sc-btn"
              data-testid="scenario-clear-429"
              onClick={() => void handleClear429()}
            >
              Limpiar 429
            </button>
          )}
          <button
            type="button"
            className={activeScenario === "loading" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"}
            data-testid="scenario-loading"
            onClick={() => void applyScenario("loading")}
          >
            Estado Cargando
          </button>
          <button
            type="button"
            className={activeScenario === "empty" ? "wb-sc-btn wb-sc-btn--active" : "wb-sc-btn"}
            data-testid="scenario-empty"
            onClick={() => void applyScenario("empty")}
          >
            Estado Vacío
          </button>
        </div>
      </section>

      <main className="wb-grid">
        {/* Simulated T3 Code Composer */}
        <section className="wb-composer-card" aria-label="Composer simulado de T3 Code" data-testid="t3-composer">
          <div className="wb-thread-meta">
            <span>
              Proveedor activo:{" "}
              <strong data-testid="active-provider-label">
                {isOpenCodeProvider(activeProvider) ? "OpenCode" : "Antigravity"}
              </strong>
              {previousProvider ? ` (previo: ${previousProvider})` : ""}
            </span>
            <span
              className={
                estimatedTokens >= 40_000
                  ? "wb-thread-pill wb-thread-pill--heavy"
                  : "wb-thread-pill"
              }
              data-testid="thread-tokens-badge"
            >
              ~{(estimatedTokens / 1000).toFixed(1)}k tokens · {coldCache ? "caché fría" : "caché caliente"}
            </span>
          </div>

          <textarea
            className="wb-textarea"
            data-testid="composer-prompt-input"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !modalOpen) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="Escribe una instrucción para enviar desde T3 Code…"
          />

          <div className="wb-composer-bar">
            <div className="wb-controls-left">
              <select
                aria-label="Selector de modelo de T3 Code"
                className="wb-select"
                data-testid="composer-model-select"
                value={dropdownValue}
                onChange={(e) => handleModelDropdownChange(e.target.value)}
              >
                <optgroup label="Antigravity (aislado)">
                  <option value={ANTIGRAVITY_MODEL.id}>
                    Antigravity · {ANTIGRAVITY_MODEL.displayName}
                  </option>
                </optgroup>
                <optgroup label="OpenCode (catálogo dinámico)">
                  {catalog.length === 0 ? (
                    <option value="opencode/deepseek-v4.1-flash-free">
                      OpenCode · Esperando catálogo…
                    </option>
                  ) : (
                    catalog.map((m) => (
                      <option key={m.id} value={m.id}>
                        OpenCode · {m.displayName}
                      </option>
                    ))
                  )}
                </optgroup>
              </select>

              {/* Native T3 Code Effort selector — strictly outside the modal */}
              <select
                aria-label="Esfuerzo nativo de T3 Code"
                className="wb-select"
                data-testid="composer-effort-select"
                value={effort}
                onChange={(e) => setEffort(e.target.value as EffortLevel)}
              >
                <option value="Low">Esfuerzo: Low</option>
                <option value="Medium">Esfuerzo: Medium</option>
                <option value="High">Esfuerzo: High</option>
                <option value="Max">Esfuerzo: Max</option>
              </select>

              {/* Mini-ring pill: returns null (0 DOM nodes) when Antigravity is active */}
              <OpenCodeQuotaPill
                activeProvider={activeProvider}
                pct={activeOpenCodeQuota?.remainingPct ?? 0}
                hasRealQuota={activeOpenCodeQuota?.hasRealQuota === true}
                estimatedExhausted={activeOpenCodeQuota?.estimatedExhausted === true}
                windowTokensUsed={activeOpenCodeQuota?.windowTokensUsed ?? 0}
                inCooldown={Boolean(activeOpenCodeQuota?.inCooldown)}
                cooldownMinutesRemaining={activeOpenCodeQuota?.cooldownMinutesRemaining}
                modelLabel={activeOpenCodeModel?.displayName}
                capPercent={activeCap}
                onClick={() => void evaluateAndOpenModal({ manualTrigger: true })}
              />
            </div>

            <div className="wb-controls-right">
              <button
                type="button"
                className={hasImages ? "wb-chip-btn wb-chip-btn--on" : "wb-chip-btn"}
                data-testid="composer-attach-image"
                aria-pressed={hasImages}
                onClick={() => setHasImages((prev) => !prev)}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="3" y="5" width="18" height="14" rx="2" />
                  <circle cx="8.5" cy="10.5" r="1.5" />
                  <path d="M21 15l-5-5L5 19" />
                </svg>
                {hasImages ? "Captura adjunta" : "Adjuntar captura"}
              </button>

              <button
                type="button"
                className="wb-send-btn"
                data-testid="composer-send-button"
                aria-label="Enviar turno"
                onClick={() => void handleSend()}
              >
                ↑
              </button>
            </div>
          </div>
        </section>

        {/* Live Dispatch & Budget Inspector */}
        <aside className="wb-inspector" aria-label="Inspector de envíos y presupuestos" data-testid="dispatch-inspector">
          <div>
            <h2 className="wb-panel-title">Último turno enviado</h2>
            {lastDispatch ? (
              <dl className="wb-kv-list" data-testid="last-dispatch-details">
                <div className="wb-kv">
                  <dt>Hora</dt>
                  <dd>{lastDispatch.timestamp}</dd>
                </div>
                <div className="wb-kv">
                  <dt>Modelo</dt>
                  <dd data-testid="dispatch-model">{lastDispatch.modelName}</dd>
                </div>
                <div className="wb-kv">
                  <dt>Esfuerzo nativo T3</dt>
                  <dd data-testid="dispatch-effort">{lastDispatch.preservedEffort}</dd>
                </div>
                <div className="wb-kv">
                  <dt>Pre-Flight</dt>
                  <dd data-testid="dispatch-intercepted">
                    {lastDispatch.interceptedByPreFlight ? "Interceptado" : "Envío directo"}
                  </dd>
                </div>
                <div className="wb-kv">
                  <dt>Tope por tarea</dt>
                  <dd data-testid="dispatch-cap">
                    {lastDispatch.capPercent === null
                      ? "N/A (Antigravity)"
                      : formatTaskCapLabel(lastDispatch.capPercent)}
                  </dd>
                </div>
                <div className="wb-kv">
                  <dt>Hilo limpio</dt>
                  <dd data-testid="dispatch-clean">{lastDispatch.cleanThread ? "Sí" : "No"}</dd>
                </div>
                <div className="wb-kv">
                  <dt>Motivo</dt>
                  <dd>{lastDispatch.reason}</dd>
                </div>
              </dl>
            ) : (
              <p className="wb-muted">Aún no se ha enviado ningún turno.</p>
            )}
          </div>

          {lastDispatch && (
            <pre className="wb-prompt-preview" data-testid="dispatch-prompt-preview">
              {lastDispatch.sentPrompt}
            </pre>
          )}

          <div>
            <h2 className="wb-panel-title">Presupuestos activos (GET /api/budgets)</h2>
            {budgets.length === 0 ? (
              <p className="wb-muted" data-testid="budgets-empty">
                Sin presupuestos registrados todavía.
              </p>
            ) : (
              <div className="wb-budget-list" data-testid="budgets-list">
                {budgets.slice(0, 5).map((b) => (
                  <div className="wb-budget-item" key={b.id}>
                    <span>{b.modelId}</span>
                    <span>
                      {formatTaskCapLabel(b.capPercent)} · {b.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </main>

      <OpenCodePreFlightModal
        open={modalOpen}
        state={modalState}
        title={modalData?.title}
        subtitle={modalData?.subtitle}
        models={modalData?.models ?? []}
        selectedIndex={modalData?.selectedIndex}
        defaultCap={activeCap}
        context={modalData?.context}
        cleanThreadActive={cleanThreadActive}
        onToggleCleanThread={setCleanThreadActive}
        onConfirm={(payload) => void handleConfirmPreFlight(payload)}
        onCancel={() => {
          setModalOpen(false);
          showToast("Cerrado sin enviar");
        }}
        onOpenConfig={() => void handleOpenConfig()}
      />

      {toast && (
        <div className="wb-toast" role="status" data-testid="workbench-toast">
          {toast}
        </div>
      )}
    </div>
  );
}
