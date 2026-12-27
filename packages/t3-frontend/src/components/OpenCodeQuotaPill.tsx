import {
  formatCooldownShort,
  formatTaskCapLabel,
  formatTokenCountShort,
  isOpenCodeProvider,
  type BudgetCapPercent,
} from "@opencode-preflight/shared";
import { QuotaRing } from "./QuotaRing";

export interface OpenCodeQuotaPillProps {
  /** Active provider in T3 Code composer. Returns null immediately if not OpenCode. */
  activeProvider: string | null | undefined;
  /** Remaining quota percentage (0..100) — only displayed when hasRealQuota is true */
  pct: number;
  /** True when the provider actually exposes a real remaining quota balance (e.g. Go/Console) */
  hasRealQuota?: boolean;
  /**
   * True when the local rolling-window estimate is exhausted (0%) without a
   * provider 429. Only relevant when hasRealQuota is true.
   */
  estimatedExhausted?: boolean;
  /** Real 24h weighted tokens consumed from opencode.db (shown for free models without a quota API) */
  windowTokensUsed?: number;
  /** True when the active model is currently in a real provider 429 cooldown */
  inCooldown?: boolean;
  /** Minutes remaining until 429 cooldown expires */
  cooldownMinutesRemaining?: number;
  /** Optional short model name displayed beside the indicator */
  modelLabel?: string;
  /** Optional active task cap shown in muted text ("tope 75k" or "libre") */
  capPercent?: BudgetCapPercent;
  /** Opens Pre-Flight manually when clicked */
  onClick?: () => void;
  className?: string;
  title?: string;
}

/**
 * Compact composer indicator shown strictly when OpenCode is the active provider.
 * When Antigravity (or any non-OpenCode provider) is active, renders null (0 DOM nodes, 0 pixels).
 *
 * Never displays invented percentages for free models:
 * - In real 429 cooldown: coral 18px ring + countdown ("DeepSeek · pausa 42m").
 * - When a real quota balance exists (hasRealQuota): 18px ring + real %.
 * - Otherwise (free models without balance API): clean tabular 24h token count ("DeepSeek · 2.8M · tope 75k").
 */
export function OpenCodeQuotaPill({
  activeProvider,
  pct,
  hasRealQuota = false,
  estimatedExhausted = false,
  windowTokensUsed = 0,
  inCooldown = false,
  cooldownMinutesRemaining,
  modelLabel,
  capPercent,
  onClick,
  className,
  title,
}: OpenCodeQuotaPillProps) {
  if (!isOpenCodeProvider(activeProvider)) {
    return null;
  }

  const shortModel = modelLabel ? modelLabel.trim().split(/\s+/)[0] : undefined;
  const capText =
    capPercent === undefined
      ? null
      : capPercent === 0
        ? "libre"
        : `tope ${formatTaskCapLabel(capPercent)}`;

  if (inCooldown) {
    const mins = Math.max(1, Math.round(cooldownMinutesRemaining ?? 30));
    const pauseText = `pausa ${formatCooldownShort(mins)}`;
    const primaryText = shortModel ? `${shortModel} · ${pauseText}` : pauseText;
    const resolvedTitle =
      title ?? `Límite gratuito (429) · vuelve en ${mins} min · Abrir Pre-Flight`;
    const ariaLabel = `Modelo OpenCode en pausa por 429, vuelve en ${mins} minutos. Abrir Pre-Flight`;

    return (
      <button
        type="button"
        className={
          className
            ? `ocpf-comp-pill ocpf-comp-pill--paused ${className}`
            : "ocpf-comp-pill ocpf-comp-pill--paused"
        }
        data-testid="opencode-quota-pill"
        data-mode="cooldown"
        onClick={onClick}
        title={resolvedTitle}
        aria-label={ariaLabel}
      >
        <QuotaRing pct={0} cooldownMinutes={mins} size="sm" />
        <span>{primaryText}</span>
      </button>
    );
  }

  if (hasRealQuota) {
    const clampedPct = Math.max(0, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 0)));
    const isEstimateExhausted = estimatedExhausted && clampedPct === 0;
    const pctText = isEstimateExhausted ? "est. agotada" : `${clampedPct}%`;
    const primaryText = shortModel ? `${shortModel} · ${pctText}` : pctText;
    const resolvedTitle = title ?? "Abrir OpenCode Pre-Flight";
    const ariaLabel = isEstimateExhausted
      ? "Cuota OpenCode agotada. Abrir Pre-Flight"
      : `Cuota OpenCode ${clampedPct}%. Abrir Pre-Flight`;

    return (
      <button
        type="button"
        className={className ? `ocpf-comp-pill ${className}` : "ocpf-comp-pill"}
        data-testid="opencode-quota-pill"
        data-mode="quota"
        onClick={onClick}
        title={resolvedTitle}
        aria-label={ariaLabel}
      >
        <QuotaRing pct={clampedPct} size="sm" />
        <span>{primaryText}</span>
        {capText !== null && <span className="ocpf-comp-pill-cap">{capText}</span>}
      </button>
    );
  }

  const usedText = formatTokenCountShort(windowTokensUsed);
  const primaryText = shortModel ? `${shortModel} · ${usedText}` : usedText;
  const resolvedTitle =
    title ??
    `Consumo real últimas 24 h: ${usedText} tokens (OpenCode no publica saldo para modelos gratis) · Abrir Pre-Flight`;
  const ariaLabel = `Consumo OpenCode últimas 24 horas: ${usedText} tokens. Abrir Pre-Flight`;

  return (
    <button
      type="button"
      className={
        className
          ? `ocpf-comp-pill ocpf-comp-pill--plain ${className}`
          : "ocpf-comp-pill ocpf-comp-pill--plain"
      }
      data-testid="opencode-quota-pill"
      data-mode="usage"
      onClick={onClick}
      title={resolvedTitle}
      aria-label={ariaLabel}
    >
      <span>{primaryText}</span>
      {capText !== null && <span className="ocpf-comp-pill-cap">{capText}</span>}
    </button>
  );
}
