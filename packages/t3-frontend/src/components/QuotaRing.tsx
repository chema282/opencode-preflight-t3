import { formatCooldownShort, LOW_QUOTA_CORAL_THRESHOLD_PCT } from "@opencode-preflight/shared";

export interface QuotaRingProps {
  /** Remaining quota percentage (0..100) */
  pct: number;
  /** Optional estimated quota % points this prompt/task will consume (visualized as a bite on the ring) */
  spendPct?: number;
  /** Local quota estimate exhausted without a provider 429 (provider still responds) */
  estimatedExhausted?: boolean;
  /** Active 429 cooldown minutes remaining — renders coral countdown ring ("42m", "1h") */
  cooldownMinutes?: number;
  /** "md" = 46x46px modal row ring, "sm" = 18x18px composer mini-pill ring */
  size?: "md" | "sm";
  className?: string;
}

const MD_RADIUS = 20;
const MD_CIRCUMFERENCE = 125.7;
const SM_RADIUS = 7;
const SM_CIRCUMFERENCE = Number((2 * Math.PI * SM_RADIUS).toFixed(2)); // 43.98

const ACCENT_BLUE = "#a8c7fa";
const SPEND_AMBER = "#f5d98b";
const LOW_QUOTA_CORAL = "#f28b82";

export function getQuotaRingColor(pct: number): string {
  return pct <= LOW_QUOTA_CORAL_THRESHOLD_PCT ? LOW_QUOTA_CORAL : ACCENT_BLUE;
}

export function QuotaRing({
  pct,
  spendPct = 0,
  estimatedExhausted = false,
  cooldownMinutes,
  size = "md",
  className,
}: QuotaRingProps) {
  const isCooldown = typeof cooldownMinutes === "number" && cooldownMinutes > 0;
  const clamped = isCooldown
    ? 0
    : Math.max(0, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 0)));
  const clampedSpend = isCooldown
    ? 0
    : Math.max(0, Math.min(clamped, Math.round(Number.isFinite(spendPct) ? spendPct : 0)));
  const afterPct = Math.max(0, clamped - clampedSpend);
  const strokeColor = isCooldown ? LOW_QUOTA_CORAL : getQuotaRingColor(clamped);

  if (size === "sm") {
    const dash = isCooldown
      ? (SM_CIRCUMFERENCE * 0.65).toFixed(1)
      : ((SM_CIRCUMFERENCE * clamped) / 100).toFixed(1);
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 18 18"
        className={className ? `ocpf-ring-svg ${className}` : "ocpf-ring-svg"}
        aria-hidden="true"
        data-testid="quota-ring-sm"
        data-pct={clamped}
        data-color={strokeColor}
      >
        <circle
          cx="9"
          cy="9"
          r={SM_RADIUS}
          fill="none"
          stroke={isCooldown ? "rgba(242, 139, 130, 0.22)" : "rgba(255, 255, 255, 0.12)"}
          strokeWidth="2"
        />
        <circle
          cx="9"
          cy="9"
          r={SM_RADIUS}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${SM_CIRCUMFERENCE}`}
          strokeOpacity={isCooldown || clamped > 0 ? 1 : 0}
        />
      </svg>
    );
  }

  if (isCooldown) {
    const cooldownText = formatCooldownShort(cooldownMinutes);
    const cooldownArc = (MD_CIRCUMFERENCE * 0.65).toFixed(1);
    const ariaLabel = `En pausa (429) · vuelve en ${Math.max(1, Math.round(cooldownMinutes))} min`;
    return (
      <span
        className={className ? `ocpf-ring ocpf-ring--paused ${className}` : "ocpf-ring ocpf-ring--paused"}
        data-testid="quota-ring"
        data-pct={0}
        data-color={LOW_QUOTA_CORAL}
        data-cooldown-minutes={Math.round(cooldownMinutes)}
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        <svg width="46" height="46" viewBox="0 0 46 46" className="ocpf-ring-svg" aria-hidden="true">
          <circle
            cx="23"
            cy="23"
            r={MD_RADIUS}
            fill="none"
            stroke="rgba(242, 139, 130, 0.18)"
            strokeWidth="3.5"
          />
          <circle
            cx="23"
            cy="23"
            r={MD_RADIUS}
            fill="none"
            stroke={LOW_QUOTA_CORAL}
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeDasharray={`${cooldownArc} ${MD_CIRCUMFERENCE}`}
          />
        </svg>
        <b className="ocpf-ring-val ocpf-ring-val--paused">{cooldownText}</b>
      </span>
    );
  }

  const fullRemainingArc = (MD_CIRCUMFERENCE * afterPct) / 100;
  const hasBoundaryNotch = clampedSpend > 0 && afterPct > 0;
  const notchPx = hasBoundaryNotch ? Math.min(1.6, fullRemainingArc * 0.4) : 0;
  const remainingDash = Math.max(0, fullRemainingArc - notchPx).toFixed(1);
  const spendDash = ((MD_CIRCUMFERENCE * clampedSpend) / 100).toFixed(1);
  const spendOffset = -fullRemainingArc;
  const spendColor = afterPct <= LOW_QUOTA_CORAL_THRESHOLD_PCT ? LOW_QUOTA_CORAL : SPEND_AMBER;
  const ariaLabel =
    estimatedExhausted && clampedSpend === 0
      ? "Estimación local de cuota agotada (0%). El proveedor aún responde; solo se pausa con un 429"
      : clampedSpend > 0
        ? `Cuota restante ${clamped}%, este prompt gastaría ~${clampedSpend}% (quedarían ${afterPct}%)`
        : `Cuota restante ${clamped}%`;

  return (
    <span
      className={className ? `ocpf-ring ${className}` : "ocpf-ring"}
      data-testid="quota-ring"
      data-pct={clamped}
      data-spend-pct={clampedSpend}
      data-after-pct={afterPct}
      data-color={strokeColor}
      aria-label={ariaLabel}
      title={ariaLabel}
    >
      <svg width="46" height="46" viewBox="0 0 46 46" className="ocpf-ring-svg" aria-hidden="true">
        <circle
          cx="23"
          cy="23"
          r={MD_RADIUS}
          fill="none"
          stroke="rgba(255, 255, 255, 0.09)"
          strokeWidth="3.5"
        />
        <circle
          cx="23"
          cy="23"
          r={MD_RADIUS}
          fill="none"
          stroke={strokeColor}
          strokeWidth="3.5"
          strokeLinecap={clampedSpend > 0 ? "butt" : "round"}
          strokeDasharray={`${remainingDash} ${MD_CIRCUMFERENCE}`}
          strokeOpacity={afterPct > 0 ? 1 : 0}
        />
        {clampedSpend > 0 && (
          <circle
            cx="23"
            cy="23"
            r={MD_RADIUS}
            fill="none"
            stroke={spendColor}
            strokeWidth="3.5"
            strokeLinecap="butt"
            strokeDasharray={`${spendDash} ${MD_CIRCUMFERENCE}`}
            strokeDashoffset={spendOffset.toFixed(1)}
            strokeOpacity={0.92}
            data-testid="quota-ring-spend"
          />
        )}
      </svg>
      <b className={clamped >= 100 ? "ocpf-ring-val ocpf-ring-val--full" : "ocpf-ring-val"}>
        {clamped}
        <small>%</small>
      </b>
    </span>
  );
}
