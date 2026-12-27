import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BENCHMARK_TTL_MS,
  type BenchmarkCacheFile,
  type BenchmarkEntry,
  type CatalogModel,
} from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";

export const MODELS_DEV_FEED_URL = "https://models.dev/api.json";
export const SWE_BENCH_FEED_URL =
  "https://raw.githubusercontent.com/swe-bench/swe-bench.github.io/master/data/leaderboards.json";
export const LIVECODEBENCH_FEED_URL =
  "https://livecodebench.github.io/performances_generation.json";
export const TERMINAL_BENCH_FEED_URL =
  "https://www.tbench.ai/leaderboard/terminal-bench/4.0";
export const SWE_REBENCH_FEED_URL = "https://swe-rebench.com/";
export const OPENROUTER_FEED_URL = "https://openrouter.ai/api/v1/models";

export const BENCHMARK_CACHE_VERSION = 3;
const DEFAULT_FETCH_TIMEOUT_MS = 6500;

const KNOWN_PROVIDER_PREFIXES = new Set([
  "opencode",
  "nvidia",
  "openrouter",
  "z-ai",
  "zai",
  "deepseek",
  "deepseek-ai",
  "moonshotai",
  "minimaxai",
  "qwen",
  "stepfun-ai",
  "poolside",
  "thinkingmachines",
  "openai",
  "anthropic",
  "google",
  "meta-llama",
  "mistralai",
  "x-ai",
  "cohere",
  "together",
  "fireworks",
]);

export interface RefreshBenchmarksOptions {
  cachePath?: string;
  fetchFn?: typeof fetch;
  force?: boolean;
  timeoutMs?: number;
  nowMs?: number;
}

export interface RefreshBenchmarksResult {
  cache: BenchmarkCacheFile;
  modelsDevData?: Record<string, unknown>;
}

interface ParsedScoreEntry {
  rawName: string;
  normalizedKey: string;
  score: number;
}

interface ParsedMetadataEntry {
  providerId?: string;
  rawName: string;
  normalizedKey: string;
  supportsVision?: boolean;
  contextWindow?: number;
}

/**
 * Normalizes a model identifier across OpenCode, NVIDIA NIM, models.dev, SWE-bench,
 * LiveCodeBench, and OpenRouter into a consistent comparable key.
 */
export function normalizeModelKey(id: string): string {
  let working = id.trim().toLowerCase();
  if (!working) return "";

  // Strip parenthetical & bracket annotations e.g. "DeepSeek V3 (0324)", "DeepSeek-V4.1 Flash [max]", "Model (free)"
  working = working.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " ");

  // Strip known provider/vendor path prefixes iteratively
  const segments = working.split("/").map((s) => s.trim()).filter(Boolean);
  while (segments.length > 1 && KNOWN_PROVIDER_PREFIXES.has(segments[0]!)) {
    segments.shift();
  }
  working = segments.join("-");

  // Normalize separators
  working = working.replace(/[:_\s]+/g, "-");

  // Strip trailing free/date/build/chat/instruct tags (including MMDD builds like -1214, -1017)
  working = working
    .replace(/-free$/g, "")
    .replace(/-\d{8}$/g, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/g, "")
    .replace(/-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/g, "")
    .replace(/-(instruct|chat|preview|exp|experimental)$/g, "")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return working;
}

export function loadBenchmarkCache(
  cachePath: string = resolvePreFlightPaths().benchmarkCachePath,
): BenchmarkCacheFile | null {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) return null;
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BenchmarkCacheFile>;
    if (
      typeof parsed.version !== "number" ||
      typeof parsed.catalogHash !== "string" ||
      typeof parsed.updatedAt !== "number" ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      return null;
    }
    return parsed as BenchmarkCacheFile;
  } catch {
    return null;
  }
}

export function shouldRefreshBenchmarks(
  cache: BenchmarkCacheFile | null,
  catalogHash: string,
  nowMs: number = Date.now(),
): boolean {
  if (!cache) return true;
  if (cache.version < BENCHMARK_CACHE_VERSION) return true;
  if (cache.catalogHash !== catalogHash) return true;
  if (nowMs - cache.updatedAt > BENCHMARK_TTL_MS) return true;
  return false;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data: unknown = await res.json();
    return { ok: true, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "text/html,application/json;q=0.9,*/*;q=0.8" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const text = await res.text();
    return { ok: true, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

function parseTerminalBenchFeed(rawText: string): ParsedScoreEntry[] {
  const bestByKey = new Map<string, ParsedScoreEntry>();
  if (!rawText) return [];

  const unescaped = rawText.replace(/\\"/g, '"');
  const re =
    /"model_display":\{[^}]*"label":"([^"]+)"[^}]*\}[\s\S]{0,600}?"metrics":\{[^}]*"accuracy":([0-9.]+)/g;

  let match: RegExpExecArray | null;
  while ((match = re.exec(unescaped)) !== null) {
    const rawName = match[1]?.trim();
    const rawAcc = Number(match[2]);
    if (!rawName || !Number.isFinite(rawAcc)) continue;
    const score = toPercentScore(rawAcc);
    if (score === undefined) continue;
    const key = normalizeModelKey(rawName);
    if (!key) continue;
    const existing = bestByKey.get(key);
    if (!existing || score > existing.score) {
      bestByKey.set(key, { rawName, normalizedKey: key, score });
    }
  }

  return Array.from(bestByKey.values());
}

function parseSweRebenchFeed(rawText: string): ParsedScoreEntry[] {
  const bestByKey = new Map<string, ParsedScoreEntry>();
  if (!rawText || !rawText.includes("rank-table__model-name")) return [];

  const rows = rawText.split("<tr");
  for (const row of rows) {
    const nameMatch = row.match(/rank-table__model-name[^>]*>([^<]+)</);
    if (!nameMatch?.[1]) continue;
    const rawName = nameMatch[1].trim();
    // Strip the model name before scanning table cells so version numbers like "5.4" or "4.1" aren't mistaken for scores
    const afterNameIdx = row.indexOf(nameMatch[0]);
    const restHtml = afterNameIdx >= 0 ? row.slice(afterNameIdx + nameMatch[0].length) : row;
    const restText = restHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    // First resolved-rate percentage/decimal in the row cells (e.g. "55.0", "48.7", "43.8")
    const numMatch = restText.match(/\b(\d{1,2}\.\d)%?\b/);
    if (!numMatch?.[1]) continue;
    const score = toPercentScore(Number(numMatch[1]));
    if (score === undefined || score <= 0) continue;
    const key = normalizeModelKey(rawName);
    if (!key) continue;
    const existing = bestByKey.get(key);
    if (!existing || score > existing.score) {
      bestByKey.set(key, { rawName, normalizedKey: key, score });
    }
  }

  return Array.from(bestByKey.values());
}

function parseSweBenchFeed(data: unknown): ParsedScoreEntry[] {
  const bestByKey = new Map<string, ParsedScoreEntry>();

  const recordScore = (name: unknown, scoreVal: unknown) => {
    if (typeof name !== "string" || !name.trim()) return;
    const score = toPercentScore(scoreVal);
    if (score === undefined) return;
    const key = normalizeModelKey(name);
    if (!key) return;
    const existing = bestByKey.get(key);
    if (!existing || score > existing.score) {
      bestByKey.set(key, { rawName: name.trim(), normalizedKey: key, score });
    }
  };

  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const boards = Array.isArray(obj.leaderboards) ? obj.leaderboards : [];
    for (const board of boards) {
      if (!board || typeof board !== "object") continue;
      const results = (board as { results?: unknown }).results;
      if (!Array.isArray(results)) continue;
      for (const item of results) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        recordScore(
          rec.model_display ?? rec.name ?? rec.model,
          rec.resolved ?? rec.score ?? rec.percent_resolved,
        );
      }
    }
  } else if (Array.isArray(data)) {
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      recordScore(rec.name ?? rec.model, rec.resolved ?? rec.score);
    }
  }

  return Array.from(bestByKey.values());
}

function parseLiveCodeBenchFeed(data: unknown): ParsedScoreEntry[] {
  const accum = new Map<string, { rawName: string; sum: number; count: number }>();

  const pushScore = (name: unknown, val: unknown) => {
    if (typeof name !== "string" || !name.trim()) return;
    const score = toPercentScore(val);
    if (score === undefined) return;
    const key = normalizeModelKey(name);
    if (!key) return;
    const curr = accum.get(key) ?? { rawName: name.trim(), sum: 0, count: 0 };
    curr.sum += score;
    curr.count += 1;
    accum.set(key, curr);
  };

  const rows: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? ((data as { performances?: unknown[]; models?: unknown[]; data?: unknown[] }).performances ??
        (data as { models?: unknown[] }).models ??
        (data as { data?: unknown[] }).data ??
        [])
      : [];

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const name = rec.model ?? rec.name ?? rec.model_name;
    const rawScore = rec["pass@1"] ?? rec.pass_at_1 ?? rec.score ?? rec.overall;
    pushScore(name, rawScore);
  }

  const out: ParsedScoreEntry[] = [];
  for (const [key, v] of accum.entries()) {
    if (v.count > 0) {
      out.push({
        rawName: v.rawName,
        normalizedKey: key,
        score: Math.round((v.sum / v.count) * 10) / 10,
      });
    }
  }
  return out;
}

function parseOpenRouterFeed(data: unknown): ParsedMetadataEntry[] {
  const out: ParsedMetadataEntry[] = [];
  if (!data || typeof data !== "object") return out;
  const rows = (data as { data?: unknown }).data;
  if (!Array.isArray(rows)) return out;

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : undefined;
    if (!id) continue;
    const key = normalizeModelKey(id);
    if (!key) continue;

    const arch = rec.architecture as
      | { input_modalities?: unknown; modality?: unknown }
      | undefined;
    const inputMods = Array.isArray(arch?.input_modalities)
      ? arch.input_modalities.map((x) => String(x).toLowerCase())
      : [];
    const modalityStr = typeof arch?.modality === "string" ? arch.modality.toLowerCase() : "";
    const supportsVision = inputMods.includes("image") || modalityStr.includes("image");
    const contextWindow =
      typeof rec.context_length === "number" && Number.isFinite(rec.context_length)
        ? rec.context_length
        : undefined;

    out.push({
      rawName: id,
      normalizedKey: key,
      supportsVision,
      contextWindow,
    });
  }

  return out;
}

function parseModelsDevMetaEntries(data: unknown): ParsedMetadataEntry[] {
  const out: ParsedMetadataEntry[] = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;

  for (const [providerKey, providerVal] of Object.entries(data as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== "object") continue;
    const models = (providerVal as { models?: Record<string, unknown> }).models;
    if (!models || typeof models !== "object") continue;
    const normProvider = providerKey.trim().toLowerCase();
    for (const [modelKey, modelVal] of Object.entries(models)) {
      if (!modelVal || typeof modelVal !== "object") continue;
      const rec = modelVal as {
        limit?: { context?: number };
        modalities?: { input?: string[] };
      };
      const normalizedKey = normalizeModelKey(modelKey);
      if (!normalizedKey) continue;
      const inputMods = Array.isArray(rec.modalities?.input)
        ? rec.modalities.input.map((x) => x.toLowerCase())
        : [];
      out.push({
        providerId: normProvider,
        rawName: modelKey,
        normalizedKey,
        supportsVision: inputMods.includes("image"),
        contextWindow: typeof rec.limit?.context === "number" ? rec.limit.context : undefined,
      });
    }
  }

  return out;
}

function toPercentScore(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  if (val < 0) return undefined;
  // Normalize 0..1 fractional ratios (excluding exact 1 which is ambiguous on 0..100 scales)
  const scaled = val > 0 && val < 1 ? val * 100 : val;
  if (scaled > 100) return undefined;
  return Math.round(scaled * 10) / 10;
}

function tokenizeNormalized(key: string): string[] {
  return key
    .split("-")
    .map((t) => t.trim())
    .filter(Boolean);
}

function extractVersionTokens(tokens: string[]): string[] {
  return tokens.filter((t) => /\d/.test(t));
}

function findBestScoreMatch(
  targetKey: string,
  entries: ParsedScoreEntry[],
): ParsedScoreEntry | undefined {
  if (!targetKey || entries.length === 0) return undefined;

  // 1. Exact normalized match
  const exact = entries.find((e) => e.normalizedKey === targetKey);
  if (exact) return exact;

  // 2. Strict token overlap with matching version numbers (prevents false cross-version matches)
  const targetTokens = tokenizeNormalized(targetKey);
  const targetSet = new Set(targetTokens);
  const targetVersions = extractVersionTokens(targetTokens);
  if (targetTokens.length < 2) return undefined;

  let best: { entry: ParsedScoreEntry; overlap: number } | undefined;

  for (const entry of entries) {
    const candTokens = tokenizeNormalized(entry.normalizedKey);
    if (candTokens.length === 0) continue;

    // Require first family token to match (e.g. "deepseek", "glm", "qwen", "nemotron")
    if (candTokens[0] !== targetTokens[0]) continue;

    // If target has explicit version numbers, candidate must contain all of them
    if (targetVersions.length > 0) {
      const candSet = new Set(candTokens);
      const versionsMatch = targetVersions.every((v) => candSet.has(v));
      if (!versionsMatch) continue;
    }

    let intersection = 0;
    for (const tok of candTokens) {
      if (targetSet.has(tok)) intersection += 1;
    }
    const union = new Set([...targetTokens, ...candTokens]).size;
    const jaccard = union > 0 ? intersection / union : 0;

    if (jaccard >= 0.72 && (!best || jaccard > best.overlap)) {
      best = { entry, overlap: jaccard };
    }
  }

  return best?.entry;
}

const KNOWN_BENCHMARK_FAMILIES = new Set([
  "deepseek",
  "glm",
  "minimax",
  "kimi",
  "qwen",
  "claude",
  "gpt",
  "gemini",
  "llama",
  "mistral",
]);

function findFamilyScoreFallback(
  targetKey: string,
  entries: ParsedScoreEntry[],
): ParsedScoreEntry | undefined {
  if (!targetKey || entries.length === 0) return undefined;
  const targetTokens = tokenizeNormalized(targetKey);
  const family = targetTokens[0];
  if (!family || !KNOWN_BENCHMARK_FAMILIES.has(family)) return undefined;

  let best: ParsedScoreEntry | undefined;
  for (const entry of entries) {
    const candTokens = tokenizeNormalized(entry.normalizedKey);
    if (candTokens[0] !== family) continue;
    if (!best || entry.score > best.score) {
      best = entry;
    }
  }
  return best;
}

function findBestMetaMatch(
  targetKey: string,
  entries: ParsedMetadataEntry[],
  preferredProvider?: string,
  preferredModelId?: string,
): ParsedMetadataEntry | undefined {
  if (!targetKey || entries.length === 0) return undefined;
  const prov = preferredProvider?.trim().toLowerCase();
  const rawModel = preferredModelId?.trim().toLowerCase();
  if (prov && rawModel) {
    const exactProviderModel = entries.find(
      (e) => e.providerId === prov && e.rawName.toLowerCase() === rawModel,
    );
    if (exactProviderModel) return exactProviderModel;
  }
  if (prov) {
    const exactProviderKey = entries.find(
      (e) => e.providerId === prov && e.normalizedKey === targetKey,
    );
    if (exactProviderKey) return exactProviderKey;
  }
  return entries.find((e) => e.normalizedKey === targetKey);
}

function writeCacheAtomic(cachePath: string, cache: BenchmarkCacheFile): void {
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
    fs.renameSync(tmp, cachePath);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function refreshBenchmarks(
  models: CatalogModel[],
  catalogHash: string,
  options: RefreshBenchmarksOptions = {},
): Promise<RefreshBenchmarksResult> {
  const cachePath = options.cachePath ?? resolvePreFlightPaths().benchmarkCachePath;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const nowMs = options.nowMs ?? Date.now();

  const existing = loadBenchmarkCache(cachePath);
  // Never wipe a valid cached benchmark file when called with an empty catalog
  if (models.length === 0 && existing && Object.keys(existing.entries).length > 0) {
    return { cache: existing };
  }
  if (!options.force && !shouldRefreshBenchmarks(existing, catalogHash, nowMs) && existing) {
    return { cache: existing };
  }

  const [modelsDevRes, sweRes, lcbRes, tbRes, rebenchRes, openRouterRes] = await Promise.all([
    fetchJsonWithTimeout(MODELS_DEV_FEED_URL, fetchFn, timeoutMs),
    fetchJsonWithTimeout(SWE_BENCH_FEED_URL, fetchFn, timeoutMs),
    fetchJsonWithTimeout(LIVECODEBENCH_FEED_URL, fetchFn, timeoutMs),
    fetchTextWithTimeout(TERMINAL_BENCH_FEED_URL, fetchFn, timeoutMs),
    fetchTextWithTimeout(SWE_REBENCH_FEED_URL, fetchFn, timeoutMs),
    fetchJsonWithTimeout(OPENROUTER_FEED_URL, fetchFn, timeoutMs),
  ]);

  const modelsDevData =
    modelsDevRes.ok && modelsDevRes.data && typeof modelsDevRes.data === "object" && !Array.isArray(modelsDevRes.data)
      ? (modelsDevRes.data as Record<string, unknown>)
      : undefined;

  const sweEntries = sweRes.ok ? parseSweBenchFeed(sweRes.data) : [];
  const lcbEntries = lcbRes.ok ? parseLiveCodeBenchFeed(lcbRes.data) : [];
  const tbEntries = tbRes.ok ? parseTerminalBenchFeed(tbRes.text) : [];
  const rebenchEntries = rebenchRes.ok ? parseSweRebenchFeed(rebenchRes.text) : [];
  const openRouterEntries = openRouterRes.ok ? parseOpenRouterFeed(openRouterRes.data) : [];
  const modelsDevEntries = modelsDevData ? parseModelsDevMetaEntries(modelsDevData) : [];

  const entries: Record<string, BenchmarkEntry> = {};

  for (const model of models) {
    const normalizedId = normalizeModelKey(model.id);

    // 1. Prefer exact 2026 live benchmarks (Terminal-Bench 4.0 & SWE-rebench) over legacy feeds
    const exactTb = findBestScoreMatch(normalizedId, tbEntries);
    const exactRebench = findBestScoreMatch(normalizedId, rebenchEntries);
    const exactSwe = findBestScoreMatch(normalizedId, sweEntries);
    const exactLcb = findBestScoreMatch(normalizedId, lcbEntries);

    const hasExact2026 = Boolean(exactTb || exactRebench);
    const hasExactLegacy = Boolean(exactSwe || exactLcb);

    // Only use previous-gen family fallbacks when NO exact score exists for this exact model
    const familySwe = !hasExact2026 && !hasExactLegacy ? findFamilyScoreFallback(normalizedId, sweEntries) : undefined;
    const familyLcb = !hasExact2026 && !hasExactLegacy ? findFamilyScoreFallback(normalizedId, lcbEntries) : undefined;

    const sweMatch = exactSwe ?? familySwe;
    const lcbMatch = exactLcb ?? familyLcb;
    const familyReference = !hasExact2026 && !hasExactLegacy && Boolean(familySwe || familyLcb);

    const orMatch = findBestMetaMatch(normalizedId, openRouterEntries);
    const mdMatch = findBestMetaMatch(
      normalizedId,
      modelsDevEntries,
      model.providerId,
      model.modelId,
    );

    const sources: string[] = [];
    if (exactTb) sources.push("terminal-bench-4");
    if (exactRebench) sources.push("swe-rebench");
    if (exactSwe) sources.push("swe-bench");
    else if (familySwe) sources.push("swe-bench-family");
    if (exactLcb) sources.push("livecodebench");
    else if (familyLcb) sources.push("livecodebench-family");

    const hasPublicRanking = sources.length > 0;

    // Normalize 2026 harder benchmarks onto a unified 0..100 coding quality scale
    const tbNorm = exactTb
      ? Math.min(96, Math.round((28 + (exactTb.score / 65) * 60) * 10) / 10)
      : undefined;
    const rebenchNorm = exactRebench
      ? Math.min(96, Math.round((25 + (exactRebench.score / 82) * 70) * 10) / 10)
      : undefined;

    let codingScore: number | undefined;
    if (tbNorm !== undefined && rebenchNorm !== undefined) {
      codingScore = Math.round((tbNorm * 0.55 + rebenchNorm * 0.45) * 10) / 10;
    } else if (tbNorm !== undefined) {
      codingScore = tbNorm;
    } else if (rebenchNorm !== undefined) {
      codingScore = rebenchNorm;
    } else if (sweMatch && lcbMatch) {
      codingScore = Math.round((sweMatch.score * 0.58 + lcbMatch.score * 0.42) * 10) / 10;
    } else if (sweMatch) {
      codingScore = sweMatch.score;
    } else if (lcbMatch) {
      codingScore = lcbMatch.score;
    }

    const visionCapable = Boolean(
      model.supportsVision || orMatch?.supportsVision || mdMatch?.supportsVision,
    );
    const visionScore = visionCapable ? (codingScore ? Math.min(95, codingScore + 8) : 78) : undefined;
    const contextWindow = mdMatch?.contextWindow ?? orMatch?.contextWindow ?? model.contextWindow;

    // Preserve previous valid ranking if network is offline or individual score feeds failed
    const prevEntry = existing?.entries[model.id] ?? existing?.entries[normalizedId];
    const allFeedsFailed =
      !modelsDevRes.ok &&
      !sweRes.ok &&
      !lcbRes.ok &&
      !tbRes.ok &&
      !rebenchRes.ok &&
      !openRouterRes.ok;

    if (allFeedsFailed && prevEntry) {
      entries[model.id] = prevEntry;
      continue;
    }

    const finalSwe = sweMatch?.score ?? (!sweRes.ok ? prevEntry?.sweBench : undefined);
    const finalLcb = lcbMatch?.score ?? (!lcbRes.ok ? prevEntry?.liveCodeBench : undefined);
    const finalTb = exactTb?.score ?? (!tbRes.ok ? prevEntry?.terminalBench : undefined);
    const finalRebench =
      exactRebench?.score ?? (!rebenchRes.ok ? prevEntry?.sweRebench : undefined);
    const finalCodingScore =
      codingScore ??
      ((!tbRes.ok || !rebenchRes.ok || !sweRes.ok || !lcbRes.ok) ? prevEntry?.codingScore : undefined);
    const finalHasPublicRanking = Boolean(
      hasPublicRanking ||
        finalSwe !== undefined ||
        finalLcb !== undefined ||
        finalTb !== undefined ||
        finalRebench !== undefined ||
        finalCodingScore !== undefined,
    );
    const finalSources =
      sources.length > 0
        ? sources
        : finalHasPublicRanking && prevEntry?.sources
          ? prevEntry.sources
          : sources;

    const entry: BenchmarkEntry = {
      normalizedId,
      matchedFrom:
        exactTb?.rawName ??
        exactRebench?.rawName ??
        sweMatch?.rawName ??
        lcbMatch?.rawName ??
        mdMatch?.rawName ??
        orMatch?.rawName ??
        prevEntry?.matchedFrom ??
        model.id,
      sweBench: finalSwe,
      liveCodeBench: finalLcb,
      terminalBench: finalTb,
      sweRebench: finalRebench,
      codingScore: finalCodingScore,
      visionScore: visionCapable
        ? (finalCodingScore ? Math.min(95, finalCodingScore + 8) : 78)
        : undefined,
      contextWindow,
      supportsVision: visionCapable,
      familyReference: familyReference || prevEntry?.familyReference || undefined,
      sources: finalSources,
      unranked: !finalHasPublicRanking,
      updatedAt: nowMs,
    };

    entries[model.id] = entry;
  }

  const allScoreFeedsFailed = !sweRes.ok && !lcbRes.ok && !tbRes.ok && !rebenchRes.ok;
  // If all public score feeds failed (e.g. offline), retry in ~15 min instead of suppressing for 24h
  const cacheUpdatedAt = allScoreFeedsFailed
    ? Math.max(existing?.updatedAt ?? 0, nowMs - BENCHMARK_TTL_MS + 15 * 60_000)
    : nowMs;

  const cache: BenchmarkCacheFile = {
    version: BENCHMARK_CACHE_VERSION,
    catalogHash,
    updatedAt: cacheUpdatedAt,
    sourcesFetched: {
      modelsDev: modelsDevRes.ok
        ? { ok: true, updatedAt: nowMs, count: modelsDevEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: modelsDevRes.error },
      sweBench: sweRes.ok
        ? { ok: true, updatedAt: nowMs, count: sweEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: sweRes.error },
      liveCodeBench: lcbRes.ok
        ? { ok: true, updatedAt: nowMs, count: lcbEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: lcbRes.error },
      terminalBench: tbRes.ok
        ? { ok: true, updatedAt: nowMs, count: tbEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: tbRes.error },
      sweRebench: rebenchRes.ok
        ? { ok: true, updatedAt: nowMs, count: rebenchEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: rebenchRes.error },
      openRouter: openRouterRes.ok
        ? { ok: true, updatedAt: nowMs, count: openRouterEntries.length }
        : { ok: false, updatedAt: nowMs, count: 0, error: openRouterRes.error },
    },
    entries,
  };

  if (cachePath) {
    writeCacheAtomic(cachePath, cache);
  }

  return { cache, modelsDevData };
}
