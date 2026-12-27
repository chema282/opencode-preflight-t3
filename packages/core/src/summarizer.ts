import { execFile } from "node:child_process";
import type {
  BenchmarkCacheFile,
  CatalogModel,
  CleanThreadRequest,
  CleanThreadResponse,
  CooldownRecord,
  ModelQuotaStats,
  ThreadMessageSummary,
} from "@opencode-preflight/shared";
import { resolveOpencodeBinCandidates } from "./catalog.js";
import { estimateTokens } from "./classifier.js";

const MAX_TRANSCRIPT_CHARS = 24_000;
const SUMMARY_TIMEOUT_MS = 12_000;
const MIN_USEFUL_SUMMARY_CHARS = 80;

export interface PickSummarizerModelParams {
  catalog: CatalogModel[];
  quotas: Record<string, ModelQuotaStats>;
  cooldowns: Record<string, CooldownRecord>;
  benchmarks: BenchmarkCacheFile | null;
  excludeModelId?: string;
  minContextTokens?: number;
  nowMs?: number;
}

function normalizeId(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function isSameModel(a: CatalogModel, targetId: string | undefined): boolean {
  const normTarget = normalizeId(targetId);
  if (!normTarget) return false;
  return (
    normalizeId(a.id) === normTarget ||
    normalizeId(a.modelId) === normTarget ||
    normalizeId(a.displayName) === normTarget
  );
}

/**
 * Picks the best healthy alternate free OpenCode model for one-shot clean-thread
 * summarization so the user's chosen main model quota stays completely untouched.
 * 100% dynamic catalog (zero hardcoded model names), strictly excludes Antigravity.
 */
export function pickSummarizerModel(params: PickSummarizerModelParams): CatalogModel | null {
  const nowMs = params.nowMs ?? Date.now();
  const minCtx = Math.max(32_000, params.minContextTokens ?? 32_000);

  const candidates = params.catalog.filter((m) => {
    if (!m.isFree) return false;
    if (/antigravity/i.test(m.id) || /antigravity/i.test(m.providerId)) return false;
    if (isSameModel(m, params.excludeModelId)) return false;

    const cd = params.cooldowns[m.id] ?? params.cooldowns[m.modelId];
    if (cd && cd.cooldownUntil > nowMs) return false;
    const quota = params.quotas[m.id] ?? params.quotas[m.modelId];
    if (quota?.inCooldown && (!quota.cooldownUntil || quota.cooldownUntil > nowMs)) return false;
    if (m.contextWindow < minCtx) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  const scored = candidates.map((m) => {
    const quota = params.quotas[m.id] ?? params.quotas[m.modelId];
    const bench =
      params.benchmarks?.entries[m.id] ??
      params.benchmarks?.entries[m.modelId];

    let score = 0;
    // Prefer quality models capable of coherent synthesis (not tiny weak models)
    if (bench?.codingScore !== undefined) {
      score += bench.codingScore * 0.6;
    } else if (m.supportsReasoning) {
      score += 36;
    } else {
      score += 28;
    }

    // Prefer fast median TTFT observed locally in opencode.db
    if (quota?.medianTtftMs !== undefined) {
      if (quota.medianTtftMs <= 1800) score += 20;
      else if (quota.medianTtftMs <= 3500) score += 12;
      else if (quota.medianTtftMs <= 8000) score += 4;
      else score -= 12;
    } else {
      score += 8;
    }

    // Prefer models with low recent 24h usage so we don't crowd the user's busy model
    const used = quota?.windowTokensUsed ?? 0;
    if (used === 0) score += 12;
    else if (used < 300_000) score += 8;
    else if (used < 1_000_000) score += 3;
    else score -= 6;

    // Slight bonus for huge context window
    if (m.contextWindow >= 500_000) score += 6;
    else if (m.contextWindow >= 200_000) score += 3;

    // Reliability signal
    if (quota?.successRate !== undefined && quota.sampleCount >= 5) {
      score += (quota.successRate - 0.85) * 40;
    }

    return { model: m, score };
  });

  scored.sort((a, b) => b.score - a.score || a.model.displayName.localeCompare(b.model.displayName));
  return scored[0]?.model ?? null;
}

function buildCompactTranscript(messages: ThreadMessageSummary[], maxChars: number): string {
  const valid = messages.filter(
    (m) => m && typeof m.text === "string" && (m.text.trim().length > 0 || m.hasImages),
  );
  if (valid.length === 0) return "";

  const formatMsg = (m: ThreadMessageSummary, cap: number): string => {
    const role = m.role === "user" ? "USER" : m.role === "assistant" ? "ASSISTANT" : "SYSTEM";
    const body = m.text.trim().replace(/\s+/g, " ");
    const clipped = body.length > cap ? `${body.slice(0, cap - 1).trimEnd()}…` : body;
    const imgNote = m.hasImages ? " [IMAGE ATTACHED]" : "";
    return `[${role}] ${clipped}${imgNote}`;
  };

  // Always preserve opening context + newest turns, sampling evenly from the middle when huge
  const totalRaw = valid.reduce((acc, m) => acc + (m.text?.length ?? 0), 0);
  if (totalRaw <= maxChars) {
    return valid.map((m) => formatMsg(m, 4_000)).join("\n\n");
  }

  const head = valid.slice(0, 2);
  const tail = valid.slice(-6);
  const middle = valid.slice(2, Math.max(2, valid.length - 6));

  const headParts = head.map((m) => formatMsg(m, 1_500));
  const tailParts = tail.map((m) => formatMsg(m, 2_000));
  let budget = maxChars - headParts.join("\n\n").length - tailParts.join("\n\n").length - 200;

  const middleParts: string[] = [];
  if (middle.length > 0 && budget > 1_000) {
    const stride = Math.max(1, Math.ceil(middle.length / 8));
    const perMsgCap = Math.max(300, Math.min(1_200, Math.floor(budget / Math.ceil(middle.length / stride))));
    for (let i = 0; i < middle.length && budget > 250; i += stride) {
      const part = formatMsg(middle[i]!, perMsgCap);
      middleParts.push(part);
      budget -= part.length + 2;
    }
  }

  return [
    ...headParts,
    ...(middleParts.length > 0 ? ["[... mensajes intermedios resumidos ...]", ...middleParts] : []),
    ...tailParts,
  ].join("\n\n");
}

function extractRealFileLinks(messages: ThreadMessageSummary[]): string[] {
  const bestByBase = new Map<string, string>();
  const scores = new Map<string, number>();
  const mdRe = /\[([^\]]{1,80})\]\(((?:file:\/\/\/|\/)[^)\s]{2,260})\)/gi;
  const pathRe =
    /(?:^|[\s`('"\[])((?:file:\/\/\/[^\s`)'"\]]+|\/(?:[\w.@~-]+\/)+[\w.-]+|(?:[\w.@~-]+\/)*[\w.-]+)\.(?:tsx|ts|jsx|js|mjs|cjs|py|cpp|cc|cxx|hpp|h|rs|go|java|md|jsonc|json|yaml|yml|toml|html|scss|css|sql|sh|xml|cmake|launch|c)(?::\d+(?:-\d+)?|#L\d+(?:-L\d+)?)?)(?![a-z0-9_])/gi;

  const richness = (p: string) =>
    p.startsWith("file:///") ? 4 : p.startsWith("/") ? 3 : p.includes("/") ? 2 : 1;

  const record = (raw: string, weight: number) => {
    const clean = raw.trim();
    if (!clean || clean.length > 260) return;
    const base = (clean.replace(/^file:\/\//, "").replace(/[:#][L]?\d+(?:-[L]?\d+)?$/i, "").split("/").pop() ?? clean).toLowerCase();
    const prev = bestByBase.get(base);
    if (!prev || richness(clean) > richness(prev) || (richness(clean) === richness(prev) && clean.length > prev.length)) {
      bestByBase.set(base, clean);
    }
    scores.set(base, (scores.get(base) ?? 0) + weight);
  };

  for (let i = 0; i < messages.length; i += 1) {
    const text = typeof messages[i]?.text === "string" ? messages[i]!.text : "";
    const w = 1 + i / Math.max(1, messages.length);
    mdRe.lastIndex = 0;
    let mm: RegExpExecArray | null;
    while ((mm = mdRe.exec(text)) !== null) {
      if (mm[2]) record(mm[2], w * 1.2);
    }
    pathRe.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = pathRe.exec(text)) !== null) {
      if (pm[1]) record(pm[1], w);
    }
  }

  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([base]) => {
      const p = bestByBase.get(base) ?? base;
      if (p.startsWith("file:///")) {
        const label = p.replace(/#L\d+(?:-L\d+)?$/i, "").split("/").pop() || p;
        return `[${label}](${p})`;
      }
      if (p.startsWith("/")) {
        const label = p.replace(/[:#][L]?\d+(?:-[L]?\d+)?$/i, "").split("/").pop() || p;
        return `[${label}](file://${p.replace(/:(\d+)(?:-\d+)?$/, "#L$1")})`;
      }
      return `\`${p}\``;
    });
}

export function buildSemanticSummaryPrompt(req: CleanThreadRequest): string {
  const transcript = buildCompactTranscript(req.messages, MAX_TRANSCRIPT_CHARS);
  const titleLine = req.threadTitle?.trim() ? `Título del hilo: ${req.threadTitle.trim()}\n` : "";
  const nextTask = req.prompt.trim() ? `\nTarea nueva que va a pedir el usuario: ${req.prompt.trim().slice(0, 400)}\n` : "";
  const fileRefs = extractRealFileLinks(req.messages);
  const filesHint =
    fileRefs.length > 0
      ? `Archivos/enlaces reales detectados en el historial (usa estos exactos si son necesarios, no inventes rutas): ${fileRefs.join(", ")}\n`
      : "";

  return [
    "Resume esta conversación para traspasarla a un hilo limpio sin perder contexto útil.",
    "REGLAS ESTRICTAS:",
    "- NO uses herramientas ni ejecutes comandos.",
    "- Responde en el mismo idioma que la conversación.",
    "- Ignora quejas, insultos, saludos y charla trivial; extrae solo sustancia técnica o temática real.",
    "- NO inventes datos ni rutas de archivo que no aparezcan en el historial.",
    "- Empieza directamente con **Contexto transferido (Hilo limpio)** (sin encabezados ##).",
    "- Usa como máximo estas secciones concisas:",
    "  **Objetivo:** (1-2 frases con el propósito real del hilo)",
    "  **Qué se ha hecho:** (máx. 5 bullets concretos)",
    "  **Archivos necesarios:** (solo los relevantes, conservando enlaces clicables `[nombre](file:///ruta)` o rutas exactas del historial; omitir si no aplica)",
    "  **Decisiones vigentes:** (máx. 4 bullets, omitir si no hay reglas reales)",
    "  **Pendientes / estado actual:** (1-3 bullets)",
    "- Sé muy conciso (objetivo: 150-320 palabras en total).",
    "",
    titleLine + filesHint + nextTask,
    "--- HISTORIAL ---",
    transcript,
    "--- FIN HISTORIAL ---",
  ].join("\n");
}

export function stripOpenCodeRunBanner(stdout: string): string {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0) {
    const first = lines[0]?.trim() ?? "";
    if (!first || /^>\s+\S+\s*·\s*\S+/.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  return lines.join("\n").trim();
}

export type ExecOpenCodeRunFn = (args: {
  modelId: string;
  prompt: string;
  timeoutMs: number;
}) => Promise<string>;

const defaultExecOpenCodeRun: ExecOpenCodeRunFn = async ({ modelId, prompt, timeoutMs }) => {
  const bins = resolveOpencodeBinCandidates();
  let lastErr: Error = new Error("opencode CLI not found");
  for (const bin of bins) {
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          bin,
          ["run", "--archived", "--title", "opencode-preflight-summary", "-m", modelId, prompt],
          {
            timeout: timeoutMs,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
            shell: needsShell,
          },
          (err, out) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(out);
          },
        );
      });
      return stdout;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      lastErr = e instanceof Error ? e : new Error(String(err));
      if (e.code === "ENOENT") {
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
};

export interface SummarizeWithAlternateModelOptions {
  request: CleanThreadRequest;
  heuristic: CleanThreadResponse;
  catalog: CatalogModel[];
  quotas: Record<string, ModelQuotaStats>;
  cooldowns: Record<string, CooldownRecord>;
  benchmarks: BenchmarkCacheFile | null;
  nowMs?: number;
  timeoutMs?: number;
  execRunFn?: ExecOpenCodeRunFn;
}

export async function summarizeThreadWithAlternateModel(
  opts: SummarizeWithAlternateModelOptions,
): Promise<CleanThreadResponse> {
  if (opts.request.useLlm === false) {
    return opts.heuristic;
  }
  if (opts.request.messages.length < 3 || opts.heuristic.originalTokens < 600) {
    return opts.heuristic;
  }

  const summarizer = pickSummarizerModel({
    catalog: opts.catalog,
    quotas: opts.quotas,
    cooldowns: opts.cooldowns,
    benchmarks: opts.benchmarks,
    excludeModelId: opts.request.targetModelId,
    minContextTokens: Math.min(128_000, Math.max(32_000, Math.round(MAX_TRANSCRIPT_CHARS / 3))),
    nowMs: opts.nowMs,
  });

  if (!summarizer || /antigravity/i.test(summarizer.id)) {
    return opts.heuristic;
  }

  const summaryPrompt = buildSemanticSummaryPrompt(opts.request);
  const runFn = opts.execRunFn ?? defaultExecOpenCodeRun;

  try {
    const raw = await runFn({
      modelId: summarizer.id,
      prompt: summaryPrompt,
      timeoutMs: opts.timeoutMs ?? SUMMARY_TIMEOUT_MS,
    });
    const cleaned = stripOpenCodeRunBanner(raw);
    if (cleaned.length < MIN_USEFUL_SUMMARY_CHARS) {
      return opts.heuristic;
    }

    const headerSafe = cleaned.startsWith("**Contexto transferido")
      ? cleaned
      : `**Contexto transferido (Hilo limpio)**\n\n${cleaned.replace(/^#{1,3}\s+.*contexto transferido.*\n*/i, "").trim()}`;

    const userPrompt = opts.request.prompt.trim();
    const transferPrompt = userPrompt
      ? `${headerSafe}\n\n**Tarea actual**\n${userPrompt}`
      : headerSafe;

    const compactTokens = estimateTokens(transferPrompt);
    // If the LLM summary is somehow not smaller than original, fall back to heuristic
    if (compactTokens >= opts.heuristic.originalTokens) {
      return opts.heuristic;
    }

    const compactTokensK = Math.round((compactTokens / 1000) * 10) / 10;
    const savingsPct =
      opts.heuristic.originalTokens > 0
        ? Math.max(0, Math.min(99, Math.round((1 - compactTokens / opts.heuristic.originalTokens) * 100)))
        : 0;

    return {
      transferPrompt,
      summaryText: headerSafe,
      originalTokens: opts.heuristic.originalTokens,
      compactTokens,
      compactTokensK,
      savingsPct,
      summarySource: "llm",
      summaryModel: summarizer.id,
    };
  } catch {
    return opts.heuristic;
  }
}
