import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CatalogModel, PreFlightRequest } from "@opencode-preflight/shared";

const execFileAsync = promisify(execFile);

const NON_CODING_CHAT_PATTERNS: RegExp[] = [
  /safety[-_ ]?guard/i,
  /riva[-_ ]?translate/i,
  /ising[-_ ]?calibration/i,
  /\bembedding(s)?\b/i,
  /[-_/]embed(ding)?\b/i,
  /\brerank(er|ing)?\b/i,
  /\btts\b/i,
  /\bstt\b/i,
  /\bwhisper\b/i,
  /\baudio\b/i,
  /\bflux\b/i,
  /image[-_ ]?edit/i,
  /qwen[-_ ]?image/i,
  /\bmoderation\b/i,
  /(^|[-_/])guard([-_/]|$)/i,
  /\bclassifier\b/i,
  /\breward\b/i,
  /\btranslate\b/i,
  /\bdiffusion\b/i,
  /\btext-to-image\b/i,
  /\bspeech\b/i,
];

const VISION_ID_PATTERN = /(^|[-_/])(vl|vision|omni|multimodal|pixtral|llava)([-_/]|$)/i;
const REASONING_ID_PATTERN = /(^|[-_/])(reasoning|think|thinking|r1|o1|o3|qwq|deepseek-r|nemotron-3-ultra)([-_/]|$)/i;

const TOKEN_DISPLAY_MAP: Record<string, string> = {
  deepseek: "DeepSeek",
  glm: "GLM",
  nemotron: "Nemotron",
  vl: "VL",
  hy4: "HY4",
  mimo: "MiMo",
  qwen: "Qwen",
  qwen3: "Qwen3",
  qwen4: "Qwen4",
  kimi: "Kimi",
  minimax: "MiniMax",
  muse: "Muse",
  flint: "Flint",
  iceman: "Iceman",
  ember: "Ember",
  lightning: "Lightning",
  super: "Super",
  flash: "Flash",
  pro: "Pro",
  ultra: "Ultra",
  nano: "Nano",
  mini: "Mini",
  small: "Small",
  bolt: "Bolt",
  omni: "Omni",
  laguna: "Laguna",
  inkling: "Inkling",
  step: "Step",
  preview: "Preview",
  reasoning: "Reasoning",
  big: "Big",
  pickle: "Pickle",
  xs: "XS",
  xl: "XL",
  e4b: "E4B",
};

interface ModelsDevModelMeta {
  name?: string;
  description?: string;
  tool_call?: boolean;
  reasoning?: boolean;
  cost?: { input?: number; output?: number };
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
}

interface CatalogStateFile {
  hash: string;
  ids: string[];
  updatedAt: number;
}

export interface LoadDynamicCatalogOptions {
  hostCatalog?: PreFlightRequest["hostCatalog"];
  execModelsFn?: () => Promise<string[]>;
  modelsDevData?: Record<string, unknown>;
  catalogStatePath?: string;
  onlyFree?: boolean;
}

export interface LoadDynamicCatalogResult {
  models: CatalogModel[];
  hash: string;
  changed: boolean;
  added: string[];
  removed: string[];
  /** True when live CLI discovery failed and we fell back to cached catalog-state.json */
  fromFallback?: boolean;
  /** True when the opencode CLI discovery command failed/timed out */
  cliFailed?: boolean;
}

export function isCodingChatModel(
  modelId: string,
  meta?: { description?: string; modalities?: string[] },
): boolean {
  const id = modelId.trim();
  if (!id) return false;

  for (const pattern of NON_CODING_CHAT_PATTERNS) {
    if (pattern.test(id)) return false;
  }

  if (meta?.modalities && meta.modalities.length > 0) {
    const normalized = meta.modalities.map((m) => m.toLowerCase());
    if (!normalized.includes("text")) {
      return false;
    }
  }

  if (meta?.description) {
    const desc = meta.description.toLowerCase();
    if (
      /\b(embedding model|reranking model|text-to-speech|speech-to-text|image generation|safety classifier|content moderation)\b/.test(
        desc,
      )
    ) {
      return false;
    }
  }

  return true;
}

export function computeCatalogHash(ids: string[]): string {
  const canonical = Array.from(
    new Set(ids.map((id) => id.trim().toLowerCase()).filter(Boolean)),
  ).sort();
  return crypto.createHash("sha256").update(canonical.join("\n")).digest("hex");
}

export function formatModelDisplayName(canonicalId: string, metaName?: string): string {
  if (metaName && metaName.trim().length > 0) {
    const cleaned = metaName
      .trim()
      .replace(/^(opencode|nvidia)\s*[:/]\s*/i, "")
      .replace(/\s*\(free\)\s*$/i, "")
      .replace(/\s+\d{4}(?=\s+free$|\s*$)/i, "")
      .replace(/\s+free$/i, (m, offset, full) =>
        // Keep "Free" for short names like "Flint 1.1 Free", drop on long names to avoid truncation next to "Recomendado"
        String(full).slice(0, offset).length > 16 ? "" : m,
      )
      .trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  const parts = canonicalId.trim().split("/").filter(Boolean);
  const slug = (parts[parts.length - 1] ?? canonicalId).replace(/(:free|-free)$/i, "");

  // Keep GLM-style hyphenated names tidy (e.g. glm-5.3-flash -> GLM-5.3-Flash)
  if (/^glm-/i.test(slug)) {
    return slug
      .split("-")
      .filter(Boolean)
      .map((tok) => formatDisplayToken(tok))
      .join("-");
  }

  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((tok) => formatDisplayToken(tok))
    .join(" ");
}

function formatDisplayToken(token: string): string {
  const lower = token.toLowerCase();
  const mapped = TOKEN_DISPLAY_MAP[lower];
  if (mapped) return mapped;

  // Version tokens like v4.1, v2.6, v1.1 -> V4.1
  if (/^v\d+(\.\d+)*$/i.test(token)) {
    return `V${token.slice(1)}`;
  }

  // Parameter size tokens like 30b, a3b, 120b, a12b, 550b, 35b -> 30B, A3B
  if (/^a?\d+(\.\d+)?b$/i.test(token)) {
    return token.toUpperCase();
  }

  // Short model codes like k3.1, m3.1, r1 -> K3.1, M3.1, R1
  if (/^[a-z]\d+(\.\d+)*$/i.test(token)) {
    return token.toUpperCase();
  }

  // Pure numeric / dotted version
  if (/^\d+(\.\d+)*$/.test(token)) {
    return token;
  }

  return token.charAt(0).toUpperCase() + token.slice(1);
}

export function inferFreeModel(
  canonicalId: string,
  metaCost?: { input?: number; output?: number },
  exactProvider = false,
): boolean {
  const lower = canonicalId.trim().toLowerCase();
  // Explicit free markers or OpenCode/NVIDIA NIM free catalog entries
  const hasExplicitFreeMarker =
    lower.endsWith("-free") ||
    lower.endsWith(":free") ||
    lower === "opencode/big-pickle" ||
    lower === "big-pickle";

  if (hasExplicitFreeMarker) return true;
  if (lower.startsWith("nvidia/")) return true;

  // Only trust models.dev pricing when the match came from the exact same provider
  // (cross-provider matches return paid provider costs for free models)
  if (
    exactProvider &&
    metaCost &&
    typeof metaCost.input === "number" &&
    typeof metaCost.output === "number" &&
    Number.isFinite(metaCost.input) &&
    Number.isFinite(metaCost.output)
  ) {
    return metaCost.input === 0 && metaCost.output === 0;
  }

  return false;
}

export function parseOpencodeModelsOutput(stdout: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  // Strip ANSI escape codes if any
  const clean = stdout.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    // Canonical opencode model ids always look like provider/model-slug with no whitespace
    if (!line.includes("/") || /\s/.test(line)) continue;
    if (!/^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(line)) continue;

    if (!seen.has(line)) {
      seen.add(line);
      result.push(line);
    }
  }

  return result;
}

const OPENCODE_MODELS_TIMEOUT_MS = 15_000;

export function resolveOpencodeBinCandidates(): string[] {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const exe = isWin ? "opencode.exe" : "opencode";
  const candidates: Array<string | undefined> = [
    process.env.OPENCODE_BIN,
    "opencode",
    path.join(home, ".opencode", "bin", exe),
    path.join(home, ".local", "bin", exe),
  ];
  if (isWin) {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(home, ".opencode", "bin", "opencode.cmd"),
      path.join(appData, "npm", "opencode.cmd"),
      path.join(localAppData, "opencode", "opencode.exe"),
      path.join(home, "scoop", "shims", "opencode.exe"),
      path.join(home, "scoop", "shims", "opencode.cmd"),
      "opencode.cmd",
    );
  } else {
    candidates.push("/opt/homebrew/bin/opencode", "/usr/local/bin/opencode");
  }

  const seen = new Set<string>();
  return candidates
    .filter((p): p is string => Boolean(p && p.trim()))
    .filter((p) => {
      if (seen.has(p)) return false;
      seen.add(p);
      return p === "opencode" || p === "opencode.cmd" || fs.existsSync(p);
    });
}

async function defaultExecOpencodeModels(): Promise<{
  ok: boolean;
  ids: string[];
  error?: string;
}> {
  const bins = resolveOpencodeBinCandidates();
  let lastError = "opencode CLI not found";

  for (const bin of bins) {
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    // Prefer `--standalone` first: OpenCode v2.6.7 resolves models in ~0.5s without probing/blocking
    // on a cold or stale background service socket (which can otherwise exceed 5s).
    for (const args of [["models", "--standalone"], ["models"]]) {
      try {
        const { stdout } = await execFileAsync(bin, args, {
          timeout: OPENCODE_MODELS_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          shell: needsShell,
        });
        const ids = parseOpencodeModelsOutput(stdout);
        if (ids.length > 0) {
          return { ok: true, ids };
        }
        // If `--standalone` returned 0 lines, try plain `opencode models` once before concluding empty
        if (args.includes("--standalone")) {
          continue;
        }
        return { ok: true, ids: [] };
      } catch (err) {
        const e = err as { code?: string; killed?: boolean; signal?: string; message?: string };
        lastError = e.killed
          ? `${bin} ${args.join(" ")} timed out (${e.signal ?? "SIGTERM"})`
          : (e.message ?? String(err));
        if (e.code === "ENOENT") {
          break; // Try next binary path
        }
        // Otherwise try fallback args (`opencode models` without `--standalone`)
      }
    }
  }

  console.warn(`[opencode-preflight] catalog discovery failed: ${lastError}`);
  return { ok: false, ids: [], error: lastError };
}

function splitCanonicalId(canonicalId: string): { providerId: string; modelId: string } {
  const trimmed = canonicalId.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { providerId: "opencode", modelId: trimmed };
  }
  return {
    providerId: trimmed.slice(0, slashIdx),
    modelId: trimmed.slice(slashIdx + 1),
  };
}

function lookupModelsDevMeta(
  canonicalId: string,
  modelsDevData?: Record<string, unknown>,
): { meta: ModelsDevModelMeta; exactProvider: boolean } | undefined {
  if (!modelsDevData || typeof modelsDevData !== "object") return undefined;

  const { providerId, modelId } = splitCanonicalId(canonicalId);
  const directProvider = modelsDevData[providerId];
  if (directProvider && typeof directProvider === "object") {
    const providerModels = (directProvider as { models?: Record<string, unknown> }).models;
    if (providerModels && typeof providerModels === "object") {
      const exact = providerModels[modelId] ?? providerModels[canonicalId];
      if (exact && typeof exact === "object") {
        return { meta: exact as ModelsDevModelMeta, exactProvider: true };
      }
    }
  }

  // Fallback: match by normalized slug across providers in models.dev (metadata only, NOT cost)
  const normalizedTarget = normalizeSlugForMeta(modelId);
  for (const providerVal of Object.values(modelsDevData)) {
    if (!providerVal || typeof providerVal !== "object") continue;
    const providerModels = (providerVal as { models?: Record<string, unknown> }).models;
    if (!providerModels || typeof providerModels !== "object") continue;
    for (const [mKey, mVal] of Object.entries(providerModels)) {
      if (!mVal || typeof mVal !== "object") continue;
      if (normalizeSlugForMeta(mKey) === normalizedTarget) {
        return { meta: mVal as ModelsDevModelMeta, exactProvider: false };
      }
    }
  }

  return undefined;
}

function normalizeSlugForMeta(raw: string): string {
  const parts = raw.trim().toLowerCase().split("/").filter(Boolean);
  const tail = parts[parts.length - 1] ?? raw.toLowerCase();
  return tail.replace(/(:free|-free)$/i, "").replace(/[_\s]+/g, "-");
}

function readCatalogState(statePath: string): CatalogStateFile | null {
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<CatalogStateFile>;
    if (typeof parsed.hash === "string" && Array.isArray(parsed.ids)) {
      return {
        hash: parsed.hash,
        ids: parsed.ids.filter((x): x is string => typeof x === "string"),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeCatalogStateAtomic(statePath: string, state: CatalogStateFile): void {
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, statePath);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function loadDynamicCatalog(
  options: LoadDynamicCatalogOptions = {},
): Promise<LoadDynamicCatalogResult> {
  let cliIds: string[] = [];
  let cliFailed = false;

  if (options.execModelsFn) {
    try {
      cliIds = await options.execModelsFn();
    } catch {
      cliIds = [];
      cliFailed = true;
    }
  } else {
    const discovery = await defaultExecOpencodeModels();
    cliIds = discovery.ids;
    cliFailed = !discovery.ok;
  }

  const prev = options.catalogStatePath ? readCatalogState(options.catalogStatePath) : null;
  let fromFallback = false;

  // Treat empty CLI output (even with exit code 0) as unavailable so we rehydrate last-known-good models
  // from catalog-state.json instead of falsely showing "Sin modelos gratuitos".
  const cliEmpty = cliIds.length === 0;
  if (
    (cliFailed || cliEmpty) &&
    (!options.hostCatalog || options.hostCatalog.length === 0) &&
    prev &&
    prev.ids.length > 0
  ) {
    cliIds = [...prev.ids];
    fromFallback = true;
  }

  const mergedMap = new Map<
    string,
    {
      id: string;
      source: CatalogModel["source"];
      hostItem?: NonNullable<PreFlightRequest["hostCatalog"]>[number];
    }
  >();

  for (const rawId of cliIds) {
    const id = rawId.trim();
    if (!id || /antigravity/i.test(id)) continue;
    mergedMap.set(id, { id, source: "opencode-cli" });
  }

const CANONICAL_MODEL_ID_REGEX = /^[a-z0-9._-]+(?:\/[a-z0-9._:-]+)+$/i;

  if (options.hostCatalog && options.hostCatalog.length > 0) {
    for (const item of options.hostCatalog.slice(0, 200)) {
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.trim();
      if (!id || id.length > 160 || !CANONICAL_MODEL_ID_REGEX.test(id) || /antigravity/i.test(id)) {
        continue;
      }
      const safeItem = {
        id,
        displayName:
          typeof item.displayName === "string" ? item.displayName.trim().slice(0, 120) : undefined,
        contextWindow:
          typeof item.contextWindow === "number" &&
          Number.isFinite(item.contextWindow) &&
          item.contextWindow > 0 &&
          item.contextWindow <= 10_000_000
            ? Math.round(item.contextWindow)
            : undefined,
        supportsVision: typeof item.supportsVision === "boolean" ? item.supportsVision : undefined,
        isFree: typeof item.isFree === "boolean" ? item.isFree : undefined,
      };
      const existing = mergedMap.get(id);
      if (existing) {
        existing.source = "merged";
        existing.hostItem = safeItem;
      } else {
        mergedMap.set(id, { id, source: "t3-catalog", hostItem: safeItem });
      }
    }
  }

  const allFilteredIds: string[] = [];
  const models: CatalogModel[] = [];

  for (const entry of mergedMap.values()) {
    const lookup = lookupModelsDevMeta(entry.id, options.modelsDevData);
    const meta = lookup?.meta;
    const exactProvider = Boolean(lookup?.exactProvider);
    const outputModalities = meta?.modalities?.output;
    if (
      !isCodingChatModel(entry.id, {
        description: meta?.description,
        modalities: outputModalities,
      })
    ) {
      continue;
    }

    allFilteredIds.push(entry.id);

    const { providerId, modelId } = splitCanonicalId(entry.id);
    const contextWindow =
      entry.hostItem?.contextWindow && entry.hostItem.contextWindow > 0
        ? entry.hostItem.contextWindow
        : meta?.limit?.context && meta.limit.context > 0
          ? meta.limit.context
          : 128_000;

    const inputModalities = meta?.modalities?.input?.map((m) => m.toLowerCase()) ?? [];
    const supportsVision =
      typeof entry.hostItem?.supportsVision === "boolean"
        ? entry.hostItem.supportsVision
        : inputModalities.includes("image") || VISION_ID_PATTERN.test(entry.id);

    const supportsTools = typeof meta?.tool_call === "boolean" ? meta.tool_call : true;
    const supportsReasoning =
      typeof meta?.reasoning === "boolean" ? meta.reasoning : REASONING_ID_PATTERN.test(entry.id);

    const isFree =
      typeof entry.hostItem?.isFree === "boolean"
        ? entry.hostItem.isFree
        : inferFreeModel(entry.id, meta?.cost, exactProvider);

    if (options.onlyFree && !isFree) {
      continue;
    }

    const displayName = formatModelDisplayName(
      entry.id,
      entry.hostItem?.displayName ?? meta?.name,
    );

    models.push({
      id: entry.id,
      providerId,
      modelId,
      displayName,
      isFree,
      contextWindow,
      contextWindowK: Math.max(1, Math.round(contextWindow / 1000)),
      supportsVision,
      supportsTools,
      supportsReasoning,
      source: entry.source,
    });
  }

  // Compute catalog hash over the full coding catalog so onlyFree toggles never thrash disk state
  const ids = allFilteredIds;
  const hash = computeCatalogHash(ids);

  let changed = false;
  let added: string[] = [];
  let removed: string[] = [];

  if (options.catalogStatePath && !fromFallback && !cliFailed && !cliEmpty) {
    if (!prev) {
      changed = ids.length > 0;
      added = [...ids];
      removed = [];
    } else if (prev.hash !== hash) {
      // Never wipe a previously non-empty catalog-state.json if discovery unexpectedly returned 0
      if (ids.length > 0 || prev.ids.length === 0) {
        changed = true;
        const prevSet = new Set(prev.ids);
        const currSet = new Set(ids);
        added = ids.filter((id) => !prevSet.has(id));
        removed = prev.ids.filter((id) => !currSet.has(id));
      }
    }

    if ((changed || !prev) && ids.length > 0) {
      writeCatalogStateAtomic(options.catalogStatePath, {
        hash,
        ids,
        updatedAt: Date.now(),
      });
    }
  }

  return {
    models,
    hash,
    changed,
    added,
    removed,
    fromFallback,
    cliFailed,
  };
}
