import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  FIXED_TASK_CAP_LIMITS,
  formatTaskCapLabel,
  formatTokenCountShort,
  type BudgetCapPercent,
  type ContextAnalysis,
  type PreFlightModalState,
  type RankedModelCandidate,
} from "@opencode-preflight/shared";
import { QuotaRing } from "./QuotaRing";

export interface PreFlightConfirmPayload {
  model: RankedModelCandidate;
  capPercent: BudgetCapPercent;
  cleanThread: boolean;
}

export interface OpenCodePreFlightModalProps {
  open: boolean;
  state: PreFlightModalState;
  title?: string;
  subtitle?: string;
  models: RankedModelCandidate[];
  selectedIndex?: number;
  defaultCap?: BudgetCapPercent;
  context?: ContextAnalysis;
  /** Controlled clean-thread toggle (optional; falls back to internal state if omitted) */
  cleanThreadActive?: boolean;
  onToggleCleanThread?: (nextClean: boolean) => void;
  onSelectModel?: (model: RankedModelCandidate, index: number) => void;
  onCapChange?: (cap: BudgetCapPercent) => void;
  onConfirm: (payload: PreFlightConfirmPayload) => void;
  onCancel: () => void;
  onOpenConfig?: () => void;
  /** Optional override label for the primary button in vacio state (defaults to "Abrir archivo") */
  emptyActionLabel?: string;
  /** When false, renders the modal card inline without the fixed viewport backdrop (useful for stories/tests) */
  withBackdrop?: boolean;
}

const CAP_OPTIONS: ReadonlyArray<{ value: BudgetCapPercent; label: string; title: string }> = [
  {
    value: 10,
    label: formatTaskCapLabel(10),
    title: `Tope fijo: ${formatTokenCountShort(FIXED_TASK_CAP_LIMITS[10].maxTokens)} tokens · máx. ${FIXED_TASK_CAP_LIMITS[10].maxSteps} pasos`,
  },
  {
    value: 25,
    label: formatTaskCapLabel(25),
    title: `Tope fijo: ${formatTokenCountShort(FIXED_TASK_CAP_LIMITS[25].maxTokens)} tokens · máx. ${FIXED_TASK_CAP_LIMITS[25].maxSteps} pasos`,
  },
  {
    value: 50,
    label: formatTaskCapLabel(50),
    title: `Tope fijo: ${formatTokenCountShort(FIXED_TASK_CAP_LIMITS[50].maxTokens)} tokens · máx. ${FIXED_TASK_CAP_LIMITS[50].maxSteps} pasos`,
  },
  {
    value: 0,
    label: "Libre",
    title: "Sin tope de tokens ni pasos",
  },
];

const COLLAPSED_MODEL_COUNT = 3;

function findFirstEnabledIndex(models: RankedModelCandidate[]): number {
  const idx = models.findIndex((m) => !m.disabled);
  return idx >= 0 ? idx : -1;
}

function getDefaultHeader(
  state: PreFlightModalState,
  models: RankedModelCandidate[],
  context?: ContextAnalysis,
): { title: string; subtitle: string } {
  switch (state) {
    case "cargado": {
      const k = context?.estimatedTokensK ?? 68;
      return {
        title: "Este hilo pesa mucho",
        subtitle: `${k}k tokens${context?.coldCache !== false ? ", caché fría." : "."}`,
      };
    }
    case "e429": {
      const paused = models.find((m) => m.disabled || m.inCooldown);
      const shortName = paused?.displayName.split(/\s+/)[0] ?? "El modelo";
      const mins = paused?.cooldownMinutesRemaining;
      return {
        title: `${shortName} está en pausa`,
        subtitle:
          mins && mins > 0
            ? `Límite gratuito · vuelve en ${mins} min.`
            : "Límite gratuito · en enfriamiento.",
      };
    }
    case "cargando":
      return {
        title: "Consultando cuotas",
        subtitle: "Leyendo opencode.db y benchmarks…",
      };
    case "vacio":
      return {
        title: "Sin modelos gratuitos",
        subtitle: "Activa al menos uno en opencode.jsonc.",
      };
    case "normal":
    default: {
      const top = models.find((m) => m.recommended && !m.disabled) ?? models.find((m) => !m.disabled);
      const shortName = top?.displayName.split(/\s+/)[0];
      return {
        title: "Enviar con OpenCode",
        subtitle: shortName
          ? `${shortName} encaja mejor con este prompt.`
          : "Elige un modelo gratuito de OpenCode.",
      };
    }
  }
}

export function OpenCodePreFlightModal({
  open,
  state,
  title,
  subtitle,
  models,
  selectedIndex,
  defaultCap = 25,
  context,
  cleanThreadActive,
  onToggleCleanThread,
  onSelectModel,
  onCapChange,
  onConfirm,
  onCancel,
  onOpenConfig,
  emptyActionLabel,
  withBackdrop = true,
}: OpenCodePreFlightModalProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const [sel, setSel] = useState<number>(() => {
    if (
      typeof selectedIndex === "number" &&
      selectedIndex >= 0 &&
      selectedIndex < models.length &&
      !models[selectedIndex]?.disabled
    ) {
      return selectedIndex;
    }
    return findFirstEnabledIndex(models);
  });

  const [cap, setCap] = useState<BudgetCapPercent>(defaultCap);
  const [expanded, setExpanded] = useState(false);
  const [showWhyDetails, setShowWhyDetails] = useState(false);
  const [internalClean, setInternalClean] = useState(false);

  const isClean = cleanThreadActive !== undefined ? cleanThreadActive : internalClean;
  const isCleanControlledRef = useRef(cleanThreadActive !== undefined);
  isCleanControlledRef.current = cleanThreadActive !== undefined;

  // Synchronize transient UI states only when modal opens or state changes
  // (NOT when toggling cleanThreadActive, so "Ver más modelos" and "¿Por qué?" stay open)
  useEffect(() => {
    if (!open) return;
    setExpanded(false);
    setShowWhyDetails(false);
    if (!isCleanControlledRef.current) {
      setInternalClean(false);
    }
  }, [open, state]);

  useEffect(() => {
    setCap(defaultCap);
  }, [defaultCap]);

  useEffect(() => {
    if (!models.length) {
      setSel(-1);
      return;
    }
    if (
      typeof selectedIndex === "number" &&
      selectedIndex >= 0 &&
      selectedIndex < models.length &&
      !models[selectedIndex]?.disabled
    ) {
      setSel(selectedIndex);
      return;
    }
    setSel((prev) => {
      if (prev >= 0 && prev < models.length && !models[prev]?.disabled) {
        return prev;
      }
      return findFirstEnabledIndex(models);
    });
  }, [models, selectedIndex, state]);

  // Focus dialog container on open for immediate keyboard navigation without forcing an outline
  useEffect(() => {
    if (open) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  const shownModels = useMemo(
    () => (expanded ? models : models.slice(0, COLLAPSED_MODEL_COUNT)),
    [expanded, models],
  );

  const selectedModel = sel >= 0 && sel < models.length ? models[sel] : undefined;
  const canSend =
    state !== "cargando" &&
    state !== "vacio" &&
    selectedModel !== undefined &&
    !selectedModel.disabled;

  const handleSelectRow = useCallback(
    (index: number) => {
      const candidate = models[index];
      if (!candidate || candidate.disabled) return;
      setSel(index);
      onSelectModel?.(candidate, index);
    },
    [models, onSelectModel],
  );

  const handleCapClick = useCallback(
    (nextCap: BudgetCapPercent) => {
      setCap(nextCap);
      onCapChange?.(nextCap);
    },
    [onCapChange],
  );

  const handleToggleClean = useCallback(() => {
    const next = !isClean;
    if (cleanThreadActive === undefined) {
      setInternalClean(next);
    }
    onToggleCleanThread?.(next);
  }, [cleanThreadActive, isClean, onToggleCleanThread]);

  const handleConfirm = useCallback(() => {
    if (!canSend || !selectedModel) return;
    onConfirm({
      model: selectedModel,
      capPercent: cap,
      cleanThread: state === "cargado" ? isClean : false,
    });
  }, [canSend, selectedModel, onConfirm, cap, state, isClean]);

  // Keyboard navigation: ArrowDown, ArrowUp (skipping disabled 429 rows), Enter, Escape
  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }

      const visibleCount = shownModels.length;

      if (event.key === "ArrowDown" && visibleCount > 0 && state !== "cargando" && state !== "vacio") {
        event.preventDefault();
        event.stopPropagation();
        const start = sel < 0 ? -1 : sel;
        for (let idx = start + 1; idx < visibleCount; idx++) {
          const candidate = shownModels[idx];
          if (candidate && !candidate.disabled) {
            handleSelectRow(idx);
            break;
          }
        }
        return;
      }

      if (event.key === "ArrowUp" && visibleCount > 0 && state !== "cargando" && state !== "vacio") {
        event.preventDefault();
        event.stopPropagation();
        const start = sel < 0 ? visibleCount : sel;
        for (let idx = start - 1; idx >= 0; idx--) {
          const candidate = shownModels[idx];
          if (candidate && !candidate.disabled) {
            handleSelectRow(idx);
            break;
          }
        }
        return;
      }

      if (event.key === "Enter") {
        const target = event.target as HTMLElement | null;
        if (state === "vacio" || state === "cargando") {
          const isExplicitButton =
            target instanceof HTMLButtonElement &&
            (target.dataset.testid === "preflight-close" ||
              target.dataset.testid === "preflight-cancel" ||
              target.dataset.testid === "preflight-open-config");
          if (!isExplicitButton) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        // Let dedicated secondary buttons execute their own click if explicitly focused via Tab
        const isSecondaryControl =
          target instanceof HTMLButtonElement &&
          (target.dataset.testid === "preflight-cancel" ||
            target.dataset.testid === "preflight-more-models" ||
            target.dataset.testid === "preflight-why-toggle" ||
            target.dataset.testid === "preflight-clean-toggle" ||
            target.dataset.testid?.startsWith("preflight-cap-"));

        if (!isSecondaryControl) {
          event.preventDefault();
          event.stopPropagation();
          handleConfirm();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, shownModels, sel, state, handleSelectRow, handleConfirm, onCancel]);

  if (!open) {
    return null;
  }

  const defaults = getDefaultHeader(state, models, context);
  const resolvedTitle = title ?? defaults.title;
  const resolvedSubtitle = subtitle ?? defaults.subtitle;

  const estimatedK = context?.estimatedTokensK ?? 0;
  const compactK = context?.cleanThreadTokensK ?? 0;
  const savingsPct = context?.savingsPct ?? 0;
  const isOverflow =
    state === "cargado" &&
    !isClean &&
    estimatedK > 0 &&
    selectedModel !== undefined &&
    selectedModel.maxK < estimatedK;

  const dialogNode = (
    <div
      ref={dialogRef}
      className="ocpf-pop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      tabIndex={-1}
      data-testid="opencode-preflight-modal"
      data-state={state}
    >
      <h2 id={titleId} className="ocpf-title" data-testid="preflight-title">
        {resolvedTitle}
      </h2>
      <p id={descId} className="ocpf-lede" data-testid="preflight-subtitle">
        <span>{resolvedSubtitle}</span>
        {state !== "cargando" &&
          state !== "vacio" &&
          selectedModel?.whyDetails &&
          selectedModel.whyDetails.length > 0 && (
            <button
              type="button"
              className="ocpf-why-toggle"
              data-testid="preflight-why-toggle"
              aria-expanded={showWhyDetails}
              onClick={() => setShowWhyDetails((prev) => !prev)}
            >
              {showWhyDetails ? "Ocultar" : "¿Por qué?"}
            </button>
          )}
      </p>

      {showWhyDetails &&
        state !== "cargando" &&
        state !== "vacio" &&
        selectedModel?.whyDetails &&
        selectedModel.whyDetails.length > 0 && (
          <div className="ocpf-why-panel" data-testid="preflight-why-panel">
            <div className="ocpf-why-panel-head">
              {selectedModel.recommended
                ? `Por qué te recomiendo ${selectedModel.displayName}`
                : selectedModel.secondRecommended
                  ? `Por qué es la 2ª opción: ${selectedModel.displayName}`
                  : selectedModel.displayName}
            </div>
            <div className="ocpf-why-panel-list">
              {selectedModel.whyDetails.map((line, i) => (
                <p key={i} className="ocpf-why-panel-item">
                  {line}
                </p>
              ))}
            </div>
          </div>
        )}

      {state === "cargado" && (
        <div
          className={
            isClean
              ? "ocpf-ctx ocpf-ctx--clean"
              : isOverflow
                ? "ocpf-ctx ocpf-ctx--danger"
                : "ocpf-ctx"
          }
          data-testid="preflight-context-banner"
          data-variant={isClean ? "clean" : isOverflow ? "danger" : "warning"}
        >
          <span className="ocpf-ctx-text">
            {isClean
              ? savingsPct > 0
                ? `Hilo limpio · ~${compactK}k tokens (−${savingsPct}%)`
                : `Hilo limpio · ~${compactK}k tokens`
              : isOverflow && selectedModel
                ? `El hilo (${estimatedK}k) excede ${selectedModel.displayName} (${selectedModel.maxK}k)`
                : `${estimatedK}k tokens · ${context?.coldCache !== false ? "caché fría" : "contexto amplio"}`}
          </span>
          <button
            type="button"
            className="ocpf-ctx-btn"
            data-testid="preflight-clean-toggle"
            onClick={handleToggleClean}
          >
            {isClean ? "Deshacer" : "Hilo limpio →"}
          </button>
        </div>
      )}

      {state === "cargando" ? (
        <div className="ocpf-list" aria-busy="true" data-testid="preflight-skeleton-list">
          {[0, 1, 2].map((idx) => (
            <div className="ocpf-skel-row" key={idx} data-testid="preflight-skeleton-row">
              <div className="ocpf-sk ocpf-sk--radio" />
              <div className="ocpf-skel-info">
                <div className="ocpf-sk ocpf-sk--title" />
                <div className="ocpf-sk ocpf-sk--sub" />
              </div>
              <div className="ocpf-sk ocpf-sk--ring" />
            </div>
          ))}
        </div>
      ) : state !== "vacio" ? (
        <>
          <div className="ocpf-list" role="radiogroup" aria-label="Modelos gratuitos de OpenCode">
            {shownModels.map((model, idx) => {
              const isSelected = idx === sel && !model.disabled;
              return (
                <button
                  key={model.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={model.disabled}
                  tabIndex={isSelected ? 0 : -1}
                  className={isSelected ? "ocpf-row ocpf-row--selected" : "ocpf-row"}
                  data-testid="preflight-model-row"
                  data-model-id={model.id}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => handleSelectRow(idx)}
                >
                  <span className="ocpf-radio" aria-hidden="true" />
                  <div className="ocpf-info">
                    <div className="ocpf-name">
                      <span className="ocpf-name-label">{model.displayName}</span>
                      {model.recommended && <span className="ocpf-rec">Recomendado</span>}
                      {!model.recommended && model.secondRecommended && (
                        <span className="ocpf-rec-second">2º recomendado</span>
                      )}
                    </div>
                    <div className="ocpf-why" title={model.why}>
                      {model.why}
                    </div>
                  </div>
                  {model.inCooldown || model.disabled ? (
                    <QuotaRing
                      pct={0}
                      cooldownMinutes={model.cooldownMinutesRemaining ?? 30}
                      size="md"
                    />
                  ) : (
                    (() => {
                      const used24h = model.windowTokensUsed ?? 0;
                      const formatted = formatTokenCountShort(used24h);
                      const isZero = used24h <= 0;
                      const label = isZero
                        ? "Sin uso en las últimas 24 h"
                        : `Consumo real últimas 24 h: ${formatted} tokens`;
                      return (
                        <span
                          className="ocpf-stat"
                          data-testid="model-usage-24h"
                          data-tokens-24h={used24h}
                          aria-label={label}
                          title={label}
                        >
                          <strong className={isZero ? "ocpf-stat-zero" : undefined}>
                            {formatted}
                          </strong>
                          <span>24 h</span>
                        </span>
                      );
                    })()
                  )}
                </button>
              );
            })}
          </div>
          {models.length > COLLAPSED_MODEL_COUNT && (
            <button
              type="button"
              className="ocpf-more"
              data-testid="preflight-more-models"
              onClick={() => {
                setExpanded((prev) => {
                  const nextExpanded = !prev;
                  if (!nextExpanded && sel >= COLLAPSED_MODEL_COUNT) {
                    const fallbackIdx = findFirstEnabledIndex(
                      models.slice(0, COLLAPSED_MODEL_COUNT),
                    );
                    if (fallbackIdx >= 0) {
                      setSel(fallbackIdx);
                      const fallbackModel = models[fallbackIdx];
                      if (fallbackModel) onSelectModel?.(fallbackModel, fallbackIdx);
                    }
                  }
                  return nextExpanded;
                });
              }}
            >
              {expanded ? "Ver menos" : "Ver más modelos"}
            </button>
          )}
        </>
      ) : null}

      {state === "vacio" ? (
        <div className="ocpf-foot ocpf-foot--actions">
          <button
            type="button"
            className="ocpf-btn ocpf-btn--cancel"
            data-testid="preflight-close"
            onClick={onCancel}
          >
            Cerrar
          </button>
          <button
            type="button"
            className="ocpf-btn ocpf-btn--go"
            data-testid="preflight-open-config"
            onClick={onOpenConfig}
          >
            {emptyActionLabel ?? "Abrir archivo"}
          </button>
        </div>
      ) : (
        <>
          <div className="ocpf-foot">
            <span className="ocpf-lab">Tope por tarea</span>
            <div className="ocpf-seg" role="group" aria-label="Tope por tarea">
              {CAP_OPTIONS.map((option) => {
                const active = cap === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={active ? "ocpf-seg-btn ocpf-seg-btn--on" : "ocpf-seg-btn"}
                    aria-pressed={active}
                    title={option.title}
                    data-testid={`preflight-cap-${option.value}`}
                    onClick={() => handleCapClick(option.value)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="ocpf-foot ocpf-foot--actions">
            <button
              type="button"
              className="ocpf-btn ocpf-btn--cancel"
              data-testid="preflight-cancel"
              onClick={onCancel}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="ocpf-btn ocpf-btn--go"
              data-testid="preflight-send"
              disabled={!canSend}
              onClick={handleConfirm}
            >
              Enviar
            </button>
          </div>
        </>
      )}
    </div>
  );

  if (!withBackdrop) {
    return dialogNode;
  }

  return (
    <div
      className="ocpf-backdrop"
      data-testid="preflight-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      {dialogNode}
    </div>
  );
}
