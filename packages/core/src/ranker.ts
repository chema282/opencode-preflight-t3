import {
  formatTokenCountShort,
  isOpenCodeProvider,
  LOW_QUOTA_CORAL_THRESHOLD_PCT,
  type BenchmarkCacheFile,
  type BenchmarkEntry,
  type CatalogModel,
  type CooldownRecord,
  type ModelQuotaStats,
  type PreFlightModalState,
  type PreFlightRequest,
  type PreFlightResponse,
  type PromptCategory,
  type RankedModelCandidate,
} from "@opencode-preflight/shared";
import { normalizeModelKey } from "./benchmarks.js";
import { analyzeThreadContext, classifyPrompt } from "./classifier.js";

export interface EvaluatePreFlightDeps {
  catalog: CatalogModel[];
  catalogHash: string;
  quotas: Record<string, ModelQuotaStats>;
  cooldowns: Record<string, CooldownRecord>;
  benchmarks: BenchmarkCacheFile | null;
  benchmarkRefreshing?: boolean;
  nowMs?: number;
}

const DEFAULT_REMAINING_PCT = 100;
const DEFAULT_CEILING_TOKENS = 750_000;
/** Empirically calibrated baseline weighted tokens per assistant step across OpenCode models */
const BASELINE_MEDIAN_STEP_TOKENS = 13_500;

function computeModelVerbosityFactor(quota?: ModelQuotaStats): number {
  if (!quota || quota.sampleCount < 3 || !quota.medianStepTokens || quota.medianStepTokens <= 0) {
    return 1;
  }
  const raw = quota.medianStepTokens / BASELINE_MEDIAN_STEP_TOKENS;
  return Math.max(0.72, Math.min(1.45, raw));
}

function lookupByModelId<T>(
  record: Record<string, T> | undefined,
  model: CatalogModel,
): T | undefined {
  if (!record) return undefined;
  return (
    record[model.id] ??
    record[model.modelId] ??
    record[model.id.toLowerCase()] ??
    record[model.modelId.toLowerCase()]
  );
}

function lookupBenchmark(
  cache: BenchmarkCacheFile | null,
  model: CatalogModel,
): BenchmarkEntry | undefined {
  if (!cache?.entries) return undefined;
  const norm = normalizeModelKey(model.id);
  return (
    cache.entries[model.id] ??
    cache.entries[model.modelId] ??
    cache.entries[norm]
  );
}

function stripUiDecorations(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\b(low|medium|high|xhigh|max|default)\b/g, " ")
    .replace(/\b\d{4}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchesSelectedModel(model: CatalogModel, selectedModelId?: string): boolean {
  if (!selectedModelId) return false;
  const target = selectedModelId.trim().toLowerCase();
  if (!target) return false;
  if (
    model.id.toLowerCase() === target ||
    model.modelId.toLowerCase() === target ||
    normalizeModelKey(model.id) === normalizeModelKey(target)
  ) {
    return true;
  }
  const cleanTarget = normalizeModelKey(stripUiDecorations(target));
  const cleanModel = normalizeModelKey(model.id);
  const cleanDisplay = normalizeModelKey(model.displayName);
  return (
    Boolean(cleanTarget) &&
    (cleanTarget === cleanModel || cleanTarget === cleanDisplay)
  );
}

function isDedicatedVisionModel(model: CatalogModel): boolean {
  return /(\bvl\b|-vl\b|vision|omni)/i.test(`${model.id} ${model.displayName}`);
}

function formatContextCompact(maxK: number): string {
  if (maxK >= 1000) return `${Math.round(maxK / 100) / 10}M`;
  return `${maxK}k`;
}

function formatEstimatedTokensBadge(estimatedTokens: number): string {
  if (estimatedTokens < 1000) {
    return `~${Math.max(100, Math.round(estimatedTokens / 100) * 100)} tok`;
  }
  if (estimatedTokens < 10_000) {
    return `~${(estimatedTokens / 1000).toFixed(1)}k tokens`;
  }
  return `~${Math.round(estimatedTokens / 1000)}k tokens`;
}

function buildNormalSubtitle(
  topShortName: string,
  category: PromptCategory,
  estimatedTaskTokens: number,
  estimatedSteps: number,
  hasPromptText: boolean,
): string {
  const tokLabel = formatEstimatedTokensBadge(estimatedTaskTokens);
  const stepsPart =
    hasPromptText && estimatedSteps >= 3 ? ` (~${estimatedSteps} pasos)` : "";
  const detailSuffix = hasPromptText ? ` · ${tokLabel}${stepsPart}` : "";

  switch (category) {
    case "coding_refactor":
      return `${topShortName} para código${detailSuffix}.`;
    case "debugging":
      return `${topShortName} para depurar${detailSuffix}.`;
    case "architecture":
      return `${topShortName} para diseño${detailSuffix}.`;
    case "quick_edit":
      return `${topShortName} para cambio corto${detailSuffix}.`;
    case "vision":
      return `${topShortName} con visión${detailSuffix}.`;
    default:
      return `${topShortName} encaja mejor${detailSuffix}.`;
  }
}

function shortModelBrandName(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return "Este modelo";
  const tokens = trimmed.split(/\s+/);
  if (tokens.length <= 2) return trimmed;
  // E.g. "DeepSeek V4.1 Flash" -> "DeepSeek", "Nemotron 3.5 Super VL" -> "Nemotron"
  return tokens[0]!;
}

function computeModelScore(params: {
  model: CatalogModel;
  category: PromptCategory;
  hasImages: boolean;
  isSelected: boolean;
  benchmark?: BenchmarkEntry;
  quota?: ModelQuotaStats;
  pct: number;
  estimatedAfterPct?: number;
  estimatedTokens: number;
}): number {
  const {
    model,
    category,
    hasImages,
    isSelected,
    benchmark,
    quota,
    pct,
    estimatedAfterPct,
    estimatedTokens,
  } = params;

  // Base quality score from public benchmarks (or neutral baseline when unranked)
  let score = 52;

  if (benchmark && !benchmark.unranked) {
    const swe = benchmark.sweBench;
    const lcb = benchmark.liveCodeBench;
    const composite = benchmark.codingScore ?? swe ?? lcb ?? 55;
    // Stronger confidence discount when score comes from a previous-gen family fallback vs an exact 2026 benchmark
    const lineagePenalty = benchmark.familyReference ? 10 : 0;
    const hasExact2026 =
      benchmark.terminalBench !== undefined || benchmark.sweRebench !== undefined;

    switch (category) {
      case "coding_refactor":
      case "debugging":
        score =
          (hasExact2026
            ? composite
            : swe !== undefined && lcb !== undefined
              ? swe * 0.6 + lcb * 0.4
              : composite) - lineagePenalty;
        break;
      case "architecture":
        score =
          (hasExact2026
            ? composite
            : swe !== undefined
              ? swe * 0.75 + (lcb ?? swe) * 0.25
              : composite) - lineagePenalty;
        break;
      case "quick_edit":
        score = composite * 0.65 + 18 - lineagePenalty;
        break;
      case "vision":
        score = (benchmark.visionScore ?? composite) * 0.75 + 12 - lineagePenalty;
        break;
      default:
        score = composite * 0.8 + 10 - lineagePenalty;
        break;
    }
  } else {
    // Honest capability signals for unranked models without fabricating rankings
    if (model.supportsReasoning && (category === "architecture" || category === "debugging")) {
      score += 4;
    }
    if (model.supportsTools && (category === "coding_refactor" || category === "debugging")) {
      score += 3;
    }
    if (model.contextWindow >= 200_000) {
      score += 2.5;
    } else if (model.contextWindow >= 128_000) {
      score += 1.5;
    }
  }

  // Vision requirement / bonus
  if (hasImages || category === "vision") {
    if (model.supportsVision) {
      score += 28;
      if (isDedicatedVisionModel(model)) {
        score += 6;
      }
    } else {
      score -= 22;
    }
  }

  // Local opencode.db metrics (Bayesian-smoothed reliability & speed so 843 turns @ 99% beats 2 turns @ 100%)
  if (quota && quota.sampleCount > 0) {
    if (quota.successRate !== undefined) {
      const priorWeight = 10;
      const priorMean = 0.88;
      const smoothed =
        (quota.successRate * quota.sampleCount + priorMean * priorWeight) /
        (quota.sampleCount + priorWeight);
      score += (smoothed - priorMean) * 28;
    }
    if (quota.medianTtftMs !== undefined) {
      const speedWeight = category === "quick_edit" ? 2.2 : 0.8;
      if (quota.medianTtftMs <= 900) {
        score += 9 * speedWeight;
      } else if (quota.medianTtftMs <= 1800) {
        score += 6 * speedWeight;
      } else if (quota.medianTtftMs <= 3000) {
        score += 2.5 * speedWeight;
      } else if (quota.medianTtftMs >= 8000) {
        score -= 5 * speedWeight;
      }
    }
  }

  // Context window fit
  if (estimatedTokens > model.contextWindow) {
    score -= 40;
  } else if (estimatedTokens >= 30_000 && model.contextWindow >= 200_000) {
    score += 6;
  } else if (estimatedTokens >= 30_000 && model.contextWindow >= 128_000) {
    score += 4;
  }

  // Remaining quota balance (both current and projected post-task)
  if (pct <= LOW_QUOTA_CORAL_THRESHOLD_PCT) {
    score -= 16;
  } else if (pct <= 30) {
    score -= 6;
  } else if (pct >= 60) {
    score += 5;
  } else {
    score += 2;
  }

  if (estimatedAfterPct !== undefined) {
    if (estimatedAfterPct === 0 && pct > 0) {
      score -= 10;
    } else if (estimatedAfterPct <= LOW_QUOTA_CORAL_THRESHOLD_PCT && pct > LOW_QUOTA_CORAL_THRESHOLD_PCT) {
      score -= 4;
    }
  }

  // Respect user's currently chosen model on close ties when it is healthy & fits the prompt
  const fitsVision = !(hasImages || category === "vision") || model.supportsVision;
  const fitsContext = estimatedTokens <= model.contextWindow;
  if (isSelected && pct > 25 && fitsVision && fitsContext) {
    score += 3.5;
  }

  // Slight preference for native opencode/* models on exact ties
  if (model.providerId === "opencode") {
    score += 0.5;
  }

  return Math.round(score * 10) / 10;
}

function buildHumanWhy(params: {
  model: CatalogModel;
  category: PromptCategory;
  hasImages: boolean;
  isRecommended: boolean;
  quota?: ModelQuotaStats;
  pct: number;
  inCooldown: boolean;
  cooldownMinutesRemaining?: number;
  estimatedTokens: number;
  estimatedSpendPct?: number;
  topSpendPct?: number;
  hasPromptText: boolean;
}): string {
  const {
    model,
    category,
    hasImages,
    isRecommended,
    quota,
    pct,
    inCooldown,
    cooldownMinutesRemaining,
    estimatedTokens,
    estimatedSpendPct,
    topSpendPct,
    hasPromptText,
  } = params;

  if (inCooldown) {
    const mins = cooldownMinutesRemaining ?? 30;
    return `En pausa (429) · vuelve en ${mins} min`;
  }

  if (estimatedTokens > model.contextWindow) {
    return `Ventana ${formatContextCompact(model.contextWindowK)} insuficiente para este hilo`;
  }

  const ctxShort = formatContextCompact(model.contextWindowK);
  const ctxText = `${ctxShort} contexto`;
  const localSpeedText = formatLocalLatency(quota?.medianTtftMs);
  const isLocallyProven =
    Boolean(quota) &&
    quota!.sampleCount >= 10 &&
    (quota!.successRate ?? 0) >= 0.94;
  const used24h = quota?.windowTokensUsed ?? 0;
  const usedLabel = used24h > 0 ? undefined : "Sin uso hoy";

  if (hasImages || category === "vision") {
    if (model.supportsVision) {
      const parts: string[] = ["Visión nativa"];
      if (localSpeedText) parts.push(localSpeedText);
      else if (usedLabel) parts.push(usedLabel);
      else parts.push(ctxShort);
      return parts.join(" · ");
    }
    return `Sin entrada de imagen · solo texto`;
  }

  const parts: string[] = [];

  if (isRecommended) {
    switch (category) {
      case "coding_refactor":
      case "debugging":
        parts.push(isLocallyProven ? "Más fiable en código" : "Mejor en código");
        break;
      case "architecture":
        parts.push("Mejor para diseño y plan");
        break;
      case "quick_edit":
        parts.push(
          quota?.medianTtftMs && quota.medianTtftMs <= 1200
            ? "Rápido en cambios cortos"
            : "Ideal para cambio corto",
        );
        break;
      default:
        parts.push(isLocallyProven ? "Tu opción más fiable" : "Mejor equilibrio");
        break;
    }
    if (localSpeedText) {
      parts.push(localSpeedText);
    } else if (model.contextWindowK >= 500) {
      parts.push(`${ctxShort} contexto`);
    } else {
      parts.push(ctxShort);
    }
    return parts.join(" · ");
  }

  // Non-recommended alternatives: highlight concrete real trade-offs (no fake quota %)
  if (model.contextWindowK >= 500) {
    parts.push(`${ctxShort} contexto para hilos largos`);
  } else if (quota?.medianTtftMs !== undefined && quota.medianTtftMs <= 900) {
    parts.push(`Muy rápido (${localSpeedText})`);
    parts.push(ctxShort);
  } else if (usedLabel && localSpeedText) {
    parts.push(usedLabel);
    parts.push(localSpeedText);
  } else if (usedLabel) {
    parts.push(usedLabel);
    parts.push(ctxText);
  } else if (localSpeedText) {
    parts.push(localSpeedText);
    parts.push(ctxText);
  } else {
    parts.push(ctxText);
  }

  void estimatedSpendPct;
  void topSpendPct;
  void hasPromptText;
  void pct;

  return parts.join(" · ");
}

function formatHumanSpeed(ttftMs?: number): string | undefined {
  if (ttftMs === undefined || !Number.isFinite(ttftMs) || ttftMs <= 0) return undefined;
  if (ttftMs < 950) return `muy rápido (${Math.round(ttftMs)} ms)`;
  if (ttftMs <= 2000) return `rápido (${(ttftMs / 1000).toFixed(1)} s)`;
  if (ttftMs <= 4500) return `velocidad normal (${(ttftMs / 1000).toFixed(1)} s)`;
  return `más lento (${(ttftMs / 1000).toFixed(1)} s)`;
}

function buildWhyDetails(params: {
  model: CatalogModel;
  category: PromptCategory;
  hasImages: boolean;
  isRecommended: boolean;
  benchmark?: BenchmarkEntry;
  quota?: ModelQuotaStats;
  pct: number;
  estimatedSpendPct?: number;
  estimatedAfterPct?: number;
  inCooldown: boolean;
  cooldownMinutesRemaining?: number;
  hasPromptText: boolean;
}): string[] {
  const {
    model,
    category,
    hasImages,
    isRecommended,
    benchmark,
    quota,
    pct,
    estimatedSpendPct,
    estimatedAfterPct,
    inCooldown,
    cooldownMinutesRemaining,
    hasPromptText,
  } = params;

  if (inCooldown) {
    return [
      `Está en pausa porque llegó a su límite gratuito. Vuelve en unos ${cooldownMinutesRemaining ?? 30} min.`,
      "Mientras tanto, conviene usar otro de los modelos de arriba.",
    ];
  }

  const lines: string[] = [];

  // 1. Plain-Spanish verdict: why this model is (or isn't) recommended
  const speedText = formatHumanSpeed(quota?.medianTtftMs);
  const sampleCount = quota?.sampleCount ?? 0;
  const successPct =
    quota?.successRate !== undefined ? Math.round(quota.successRate * 100) : undefined;

  if (sampleCount >= 10 && successPct !== undefined) {
    if (successPct >= 95) {
      lines.push(
        speedText
          ? `Es de tus más fiables: acierta el ${successPct}% en ${sampleCount} usos y es ${speedText}.`
          : `Es de tus más fiables: ha funcionado el ${successPct}% de las veces (${sampleCount} usos).`,
      );
    } else if (successPct >= 80) {
      lines.push(
        speedText
          ? `Te ha funcionado bien (${successPct}% en ${sampleCount} usos) y es ${speedText}.`
          : `Te ha funcionado bien (${successPct}% en ${sampleCount} usos).`,
      );
    } else {
      lines.push(`Últimamente te ha fallado más de la cuenta (${successPct}% en ${sampleCount} usos).`);
    }
  } else if (sampleCount >= 3) {
    const unit = sampleCount === 1 ? "uso" : "usos";
    if (successPct !== undefined && successPct >= 80) {
      lines.push(
        speedText
          ? `Lo has probado ${sampleCount} ${unit}, va bien (${successPct}%) y es ${speedText}.`
          : `Lo has probado ${sampleCount} ${unit} y ha respondido bien (${successPct}%).`,
      );
    } else if (successPct !== undefined) {
      lines.push(`Lo has probado ${sampleCount} ${unit} y falló en parte de ellos (${successPct}% bien).`);
    }
  } else if (sampleCount > 0) {
    if (successPct !== undefined && successPct < 50) {
      lines.push(
        sampleCount === 1
          ? "Solo lo probaste 1 vez y falló; es muy poco para juzgarlo."
          : `Solo lo probaste ${sampleCount} veces y hubo algún fallo; todavía hay pocos datos.`,
      );
    } else {
      lines.push(
        speedText
          ? `Apenas lo has usado (${sampleCount} ${sampleCount === 1 ? "vez" : "veces"}), pero pinta bien y es ${speedText}.`
          : `Apenas lo has usado aquí (${sampleCount} ${sampleCount === 1 ? "vez" : "veces"}), así que se apoya en su capacidad general.`,
      );
    }
  } else if (benchmark && !benchmark.unranked) {
    lines.push("Aún no lo has usado aquí. Va bien posicionado por sus pruebas públicas y su capacidad.");
  } else {
    lines.push("Aún no lo has usado aquí ni tiene ranking público todavía.");
  }

  // 2. Real 2026 benchmark standing (plain Spanish, exact scores only — no stale previous-gen noise)
  if (benchmark && !benchmark.unranked && !benchmark.familyReference) {
    const benchBits: string[] = [];
    if (benchmark.terminalBench !== undefined) {
      benchBits.push(`${benchmark.terminalBench}% en Terminal-Bench 4`);
    }
    if (benchmark.sweRebench !== undefined) {
      benchBits.push(`${benchmark.sweRebench}% en SWE-rebench`);
    }
    if (benchBits.length === 0 && benchmark.sweBench !== undefined) {
      benchBits.push(`${benchmark.sweBench}% en SWE-bench`);
    }
    if (benchBits.length > 0) {
      const lead =
        (benchmark.codingScore ?? 0) >= 70
          ? "En pruebas públicas actuales de código destaca arriba"
          : "En pruebas públicas actuales de código saca";
      lines.push(`${lead}: ${benchBits.join(" y ")}.`);
    }
  }

  // 3. Concrete fit for THIS prompt (only mention what actually matters)
  const fitNotes: string[] = [];
  if (hasImages || category === "vision") {
    fitNotes.push(model.supportsVision ? "puede leer imágenes y capturas" : "solo lee texto (no imágenes)");
  }
  if (model.contextWindowK >= 500) {
    fitNotes.push(`aguanta conversaciones muy largas (${formatContextCompact(model.contextWindowK)})`);
  } else if (isRecommended && category === "coding_refactor") {
    fitNotes.push("encaja especialmente bien con tareas de código");
  } else if (isRecommended && category === "debugging") {
    fitNotes.push("encaja bien para encontrar y arreglar fallos");
  } else if (isRecommended && category === "architecture") {
    fitNotes.push("suele dar mejores respuestas para diseñar y planificar");
  } else if (!isRecommended && model.contextWindowK >= 200) {
    fitNotes.push(`tiene buen espacio para hilos largos (${formatContextCompact(model.contextWindowK)})`);
  }
  if (fitNotes.length > 0) {
    const sentence = fitNotes.join(" y ");
    lines.push(`${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`);
  }

  // 4. Honest 24h usage (never pretend free models expose a remaining quota balance)
  const used24h = quota?.windowTokensUsed ?? 0;
  if (used24h > 0) {
    lines.push(
      `Consumo real últimas 24 h: ${formatTokenCountShort(used24h)} tokens. OpenCode no publica saldo restante para modelos gratuitos; si devuelve un 429 real se pausa automáticamente.`,
    );
  } else {
    lines.push(
      "Sin uso en las últimas 24 h. OpenCode no publica saldo restante para modelos gratuitos; si devuelve un 429 real se pausa automáticamente.",
    );
  }

  void pct;
  void estimatedSpendPct;
  void estimatedAfterPct;
  void hasPromptText;

  return lines;
}

function formatLocalLatency(ttftMs?: number): string | undefined {
  if (ttftMs === undefined || !Number.isFinite(ttftMs) || ttftMs <= 0) return undefined;
  if (ttftMs < 1000) return `${Math.round(ttftMs)} ms`;
  return `${(ttftMs / 1000).toFixed(1)} s`;
}

export function evaluatePreFlight(
  req: PreFlightRequest,
  deps: EvaluatePreFlightDeps,
): PreFlightResponse {
  const nowMs = deps.nowMs ?? Date.now();
  const benchmarkUpdatedAt = deps.benchmarks?.updatedAt;
  const benchmarkRefreshing = Boolean(deps.benchmarkRefreshing);

  // HARD RULE: Antigravity 100% isolated. Never intercept or touch non-OpenCode providers.
  if (!isOpenCodeProvider(req.activeProvider)) {
    return {
      state: "normal",
      shouldIntercept: false,
      triggerReason: "none",
      title: "",
      subtitle: "",
      category: "general",
      context: {
        estimatedTokens: 0,
        estimatedTokensK: 0,
        coldCache: false,
        coldCacheReason: "none",
        estimatedQuotaImpactPct: 0,
        isHeavyThread: false,
        cleanThreadTokens: 0,
        cleanThreadTokensK: 0,
        savingsPct: 0,
      },
      models: [],
      selectedIndex: 0,
      catalogHash: deps.catalogHash,
      benchmarkUpdatedAt,
      benchmarkRefreshing: false,
      generatedAt: nowMs,
    };
  }

  const { category } = classifyPrompt(req.prompt, { hasImages: req.hasImages });

  // Reference remaining tokens from selected model (if known) for accurate quota impact %
  const selectedCatalogModel = deps.catalog.find((m) =>
    matchesSelectedModel(m, req.selectedModelId),
  );
  const selectedQuota = selectedCatalogModel
    ? lookupByModelId(deps.quotas, selectedCatalogModel)
    : undefined;
  const refCeiling = selectedQuota?.estimatedCeilingTokens ?? DEFAULT_CEILING_TOKENS;
  const refUsed = selectedQuota?.windowTokensUsed ?? 0;
  const refRemainingTokens = Math.max(100_000, refCeiling - refUsed);

  const context = analyzeThreadContext({
    prompt: req.prompt,
    category,
    messages: req.messages,
    estimatedThreadTokens: req.estimatedThreadTokens,
    coldCache: req.coldCache,
    activeProvider: req.activeProvider,
    previousProvider: req.previousProvider,
    lastMessageAt: req.lastMessageAt,
    hasImages: req.hasImages,
    referenceRemainingTokens: refRemainingTokens,
    nowMs,
  });

  const hasPromptText = req.prompt.trim().length > 0;
  const estimatedTaskTokens = context.estimatedTaskTokens ?? context.estimatedTokens;
  const cleanTaskTokens = context.cleanTaskTokens ?? context.cleanThreadTokens;

  if (deps.catalog.length === 0) {
    return {
      state: "vacio",
      shouldIntercept: true,
      triggerReason: "no-models",
      title: "Sin modelos gratuitos",
      subtitle: "Activa al menos uno en opencode.jsonc.",
      category,
      context,
      models: [],
      selectedIndex: 0,
      catalogHash: deps.catalogHash,
      benchmarkUpdatedAt,
      benchmarkRefreshing,
      generatedAt: nowMs,
    };
  }

  interface CandidateWithMeta {
    candidate: RankedModelCandidate;
    effectiveModel: CatalogModel;
    quota?: ModelQuotaStats;
    benchmark?: BenchmarkEntry;
    modelTaskTokens: number;
    modelCeiling: number;
  }

  const candidateRecords: CandidateWithMeta[] = deps.catalog.map((rawModel) => {
    const quota = lookupByModelId(deps.quotas, rawModel);
    const liveCooldown = lookupByModelId(deps.cooldowns, rawModel);
    const benchmark = lookupBenchmark(deps.benchmarks, rawModel);

    // Hydrate real capabilities persisted from models.dev/OpenRouter cache
    const effectiveContextWindow = benchmark?.contextWindow ?? rawModel.contextWindow;
    const effectiveContextWindowK = Math.max(1, Math.round(effectiveContextWindow / 1000));
    const effectiveSupportsVision = Boolean(rawModel.supportsVision || benchmark?.supportsVision);
    const model: CatalogModel = {
      ...rawModel,
      contextWindow: effectiveContextWindow,
      contextWindowK: effectiveContextWindowK,
      supportsVision: effectiveSupportsVision,
    };

    const isSelected = matchesSelectedModel(model, req.selectedModelId);

    const hasActiveLiveCooldown =
      liveCooldown !== undefined && liveCooldown.cooldownUntil > nowMs;
    const hasActiveDbCooldown =
      Boolean(quota?.inCooldown) &&
      (quota?.cooldownUntil === undefined || quota.cooldownUntil > nowMs);

    const inCooldown = hasActiveLiveCooldown || hasActiveDbCooldown;

    let cooldownMinutesRemaining: number | undefined;
    if (inCooldown) {
      const liveUntil = hasActiveLiveCooldown ? liveCooldown!.cooldownUntil : 0;
      const dbUntil = hasActiveDbCooldown ? (quota?.cooldownUntil ?? 0) : 0;
      const effectiveUntil = Math.max(liveUntil, dbUntil);
      cooldownMinutesRemaining =
        effectiveUntil > nowMs
          ? Math.max(1, Math.ceil((effectiveUntil - nowMs) / 60_000))
          : (quota?.cooldownMinutesRemaining ?? 30);
    }

    const hasRealQuota = Boolean(quota?.hasRealQuota);
    const pct = inCooldown ? 0 : hasRealQuota ? (quota?.remainingPct ?? 0) : 0;
    const disabled = inCooldown;
    const unranked = !benchmark || benchmark.unranked;

    const modelCeiling = Math.max(100_000, quota?.estimatedCeilingTokens ?? DEFAULT_CEILING_TOKENS);
    const verbosityFactor = computeModelVerbosityFactor(quota);
    const modelTaskTokens = Math.round(estimatedTaskTokens * verbosityFactor);
    const modelCleanTaskTokens = Math.round(cleanTaskTokens * verbosityFactor);
    const rawSpendPct =
      !hasRealQuota || inCooldown || pct <= 0 || !hasPromptText
        ? 0
        : Math.max(1, Math.min(pct, Math.round((modelTaskTokens / modelCeiling) * 100)));
    const estimatedSpendPct = rawSpendPct;
    const estimatedAfterPct = hasRealQuota ? Math.max(0, pct - estimatedSpendPct) : 0;
    const cleanEstimatedSpendPct =
      !hasRealQuota || inCooldown || pct <= 0 || !hasPromptText
        ? 0
        : Math.max(1, Math.min(pct, Math.round((modelCleanTaskTokens / modelCeiling) * 100)));

    const score = inCooldown
      ? -1000
      : computeModelScore({
          model,
          category,
          hasImages: Boolean(req.hasImages),
          isSelected,
          benchmark,
          quota,
          pct: hasRealQuota ? pct : DEFAULT_REMAINING_PCT,
          estimatedAfterPct: hasRealQuota ? estimatedAfterPct : DEFAULT_REMAINING_PCT,
          estimatedTokens: context.estimatedTokens,
        });

    return {
      effectiveModel: model,
      quota,
      benchmark,
      modelTaskTokens,
      modelCeiling,
      candidate: {
        id: model.id,
        providerId: model.providerId,
        modelId: model.modelId,
        displayName: model.displayName,
        recommended: false,
        why: "",
        hasRealQuota,
        pct,
        estimatedExhausted: quota?.estimatedExhausted === true,
        ...(hasRealQuota
          ? { estimatedSpendPct, estimatedAfterPct, cleanEstimatedSpendPct }
          : {}),
        windowTokensUsed: quota?.windowTokensUsed ?? 0,
        disabled,
        maxK: model.contextWindowK,
        supportsVision: model.supportsVision,
        inCooldown,
        cooldownMinutesRemaining,
        unranked,
        score,
        benchmark: benchmark
          ? {
              sweBench: benchmark.sweBench,
              liveCodeBench: benchmark.liveCodeBench,
              terminalBench: benchmark.terminalBench,
              sweRebench: benchmark.sweRebench,
              codingScore: benchmark.codingScore,
              sources: benchmark.sources,
            }
          : undefined,
        localMetrics: quota
          ? {
              medianTtftMs: quota.medianTtftMs,
              successRate: quota.successRate,
              sampleCount: quota.sampleCount,
              calibratedFrom429: quota.calibratedFrom429,
            }
          : undefined,
      },
    };
  });

  const metaById = new Map<string, CandidateWithMeta>(
    candidateRecords.map((r) => [r.candidate.id, r]),
  );
  const candidates = candidateRecords.map((r) => r.candidate);

  const healthy = candidates
    .filter((c) => !c.disabled)
    .sort((a, b) => b.score - a.score || b.pct - a.pct || a.displayName.localeCompare(b.displayName));

  const paused = candidates
    .filter((c) => c.disabled)
    .sort(
      (a, b) =>
        (a.cooldownMinutesRemaining ?? 999) - (b.cooldownMinutesRemaining ?? 999) ||
        a.displayName.localeCompare(b.displayName),
    );

  // Identify whether the currently selected model is in 429 cooldown
  const selectedPausedIdx = paused.findIndex((c) =>
    matchesSelectedModel(
      {
        id: c.id,
        providerId: c.providerId,
        modelId: c.modelId,
        displayName: c.displayName,
        isFree: true,
        contextWindow: c.maxK * 1000,
        contextWindowK: c.maxK,
        supportsVision: c.supportsVision,
        supportsTools: true,
        supportsReasoning: false,
        source: "merged",
      },
      req.selectedModelId,
    ),
  );

  let ordered: RankedModelCandidate[];
  if (selectedPausedIdx !== -1) {
    const selectedPaused = paused[selectedPausedIdx]!;
    const remainingPaused = paused.filter((_, i) => i !== selectedPausedIdx);

    // Put top 2 healthy replacements first, then the paused selected model at position 3
    // so the user immediately sees why their model is paused in the top 3 rows!
    const topTwoHealthy = healthy.slice(0, 2);
    const restHealthy = healthy.slice(2);
    ordered = [...topTwoHealthy, selectedPaused, ...restHealthy, ...remainingPaused];
  } else {
    ordered = [...healthy, ...paused];
  }

  const firstHealthyIndex = ordered.findIndex((m) => !m.disabled);
  if (firstHealthyIndex !== -1) {
    ordered[firstHealthyIndex]!.recommended = true;
    const secondHealthyIndex = ordered.findIndex(
      (m, idx) => idx > firstHealthyIndex && !m.disabled,
    );
    if (secondHealthyIndex !== -1) {
      ordered[secondHealthyIndex]!.secondRecommended = true;
    }
  }
  const selectedIndex = firstHealthyIndex !== -1 ? firstHealthyIndex : 0;

  const topHealthy = firstHealthyIndex !== -1 ? ordered[firstHealthyIndex] : undefined;
  const topShortName = topHealthy ? shortModelBrandName(topHealthy.displayName) : "OpenCode";

  // Populate concise, human-readable reasons now that rank & recommended status are known
  for (const item of ordered) {
    const meta = metaById.get(item.id);
    if (!meta) continue;
    item.why = buildHumanWhy({
      model: meta.effectiveModel,
      category,
      hasImages: Boolean(req.hasImages),
      isRecommended: item.recommended,
      quota: meta.quota,
      pct: item.pct,
      inCooldown: item.inCooldown,
      cooldownMinutesRemaining: item.cooldownMinutesRemaining,
      estimatedTokens: context.estimatedTokens,
      estimatedSpendPct: item.estimatedSpendPct,
      topSpendPct: topHealthy?.estimatedSpendPct,
      hasPromptText,
    });
    item.whyDetails = buildWhyDetails({
      model: meta.effectiveModel,
      category,
      hasImages: Boolean(req.hasImages),
      isRecommended: item.recommended,
      benchmark: meta.benchmark,
      quota: meta.quota,
      pct: item.pct,
      estimatedSpendPct: item.estimatedSpendPct,
      estimatedAfterPct: item.estimatedAfterPct,
      inCooldown: item.inCooldown,
      cooldownMinutesRemaining: item.cooldownMinutesRemaining,
      hasPromptText,
    });
  }

  const selectedPausedModel =
    selectedPausedIdx !== -1 ? paused[selectedPausedIdx] : undefined;
  const allPaused = healthy.length === 0 && paused.length > 0;

  const isProviderSwitch =
    Boolean(req.previousProvider) && !isOpenCodeProvider(req.previousProvider);

  const normalSubtitle = buildNormalSubtitle(
    topShortName,
    category,
    estimatedTaskTokens,
    context.estimatedSteps ?? 1,
    hasPromptText,
  );

  let state: PreFlightModalState = "normal";
  let shouldIntercept = false;
  let triggerReason: PreFlightResponse["triggerReason"] = "none";
  let title = "Enviar con OpenCode";
  let subtitle = normalSubtitle;

  if (selectedPausedModel || allPaused) {
    const targetPaused = selectedPausedModel ?? paused[0]!;
    state = "e429";
    shouldIntercept = true;
    triggerReason = "model-429";
    title = `${targetPaused.displayName} está en pausa`;
    subtitle = `Límite gratuito · vuelve en ${targetPaused.cooldownMinutesRemaining ?? 30} min.`;
  } else if (context.isHeavyThread) {
    state = "cargado";
    shouldIntercept = true;
    triggerReason = "heavy-thread";
    title = "Este hilo pesa mucho";
    subtitle = `${context.estimatedTokensK}k tokens, ${context.coldCache ? "caché fría" : "contexto amplio"}.`;
  } else if (isProviderSwitch) {
    state = "normal";
    shouldIntercept = true;
    triggerReason = "provider-switch";
    title = "Enviar con OpenCode";
    subtitle = normalSubtitle;
  } else if (req.manualTrigger) {
    state = "normal";
    shouldIntercept = true;
    triggerReason = "manual";
    title = "Enviar con OpenCode";
    subtitle = normalSubtitle;
  }

  return {
    state,
    shouldIntercept,
    triggerReason,
    title,
    subtitle,
    category,
    context,
    models: ordered,
    selectedIndex,
    catalogHash: deps.catalogHash,
    benchmarkUpdatedAt,
    benchmarkRefreshing,
    generatedAt: nowMs,
  };
}
