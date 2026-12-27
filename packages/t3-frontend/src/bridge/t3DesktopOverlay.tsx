import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  COLD_CACHE_IDLE_MS,
  formatTaskCapLabel,
  isOpenCodeProvider,
  type BudgetCapPercent,
  type CatalogModel,
  type ContextAnalysis,
  type ModelQuotaStats,
  type PreFlightModalState,
  type PreFlightResponse,
  type RankedModelCandidate,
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

const COMPOSER_DRAFTS_KEY = "t3code:composer-drafts:v1";
const PILL_SLOT_ATTR = "data-ocpf-pill-slot";
const MODEL_TRIGGER_SELECTOR =
  'button[class*="group/model-trigger"], [data-chat-provider-model-picker="true"], [data-composer-model-trigger="true"]';
const SEND_BUTTON_SELECTOR =
  '[data-chat-composer-form="true"] button[type="submit"], [data-chat-composer-compact-send="true"] button[type="submit"], button[data-testid="composer-send-button"]';
const EDITOR_SELECTOR =
  '.ProseMirror[contenteditable="true"], [data-chat-composer-editor="true"] [contenteditable="true"]';
const NEW_THREAD_IN_PROJECT_SELECTOR =
  'button[aria-label^="New thread in "], button[aria-label^="Nuevo hilo en "]';

interface ComposerDomState {
  activeProvider: string;
  activeModelId: string;
  activeModelLabel: string;
  effortLabel: string | null;
  threadId: string;
}

interface DraftRecord {
  provider?: string;
  model?: string;
  modelId?: string;
  modelOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/^(opencode|nvidia)\//, "")
    .replace(/\b(low|medium|high|xhigh|max|default|free)\b/g, " ")
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();
}

function findMatchingQuota(
  quotas: ModelQuotaStats[],
  modelIdOrLabel: string,
): ModelQuotaStats | undefined {
  if (!quotas.length) return undefined;
  const exact = quotas.find(
    (q) =>
      q.modelId === modelIdOrLabel ||
      `${q.providerId}/${q.modelId}` === modelIdOrLabel,
  );
  if (exact) return exact;

  const targetNorm = normalizeMatchText(modelIdOrLabel);
  if (!targetNorm) return undefined;
  const targetTokens = targetNorm.split(/\s+/).filter((t) => t.length >= 2);
  if (targetTokens.length === 0) return undefined;

  let best: ModelQuotaStats | undefined;
  let bestRatio = 0;
  let bestHits = 0;
  for (const q of quotas) {
    const qNorm = normalizeMatchText(q.modelId);
    if (!qNorm) continue;
    if (qNorm === targetNorm) return q;
    let hits = 0;
    for (const tok of targetTokens) {
      if (qNorm.includes(tok)) hits += 1;
    }
    const ratio = hits / targetTokens.length;
    if (ratio >= 0.6 && (ratio > bestRatio || (ratio === bestRatio && hits > bestHits))) {
      bestRatio = ratio;
      bestHits = hits;
      best = q;
    }
  }
  return best;
}

function isAntigravityText(rawText: string): boolean {
  const lower = rawText.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("antigravity") ||
    lower.includes("gemini") ||
    /\bneon\b/.test(lower) ||
    /\bhelium\b/.test(lower) ||
    /\bcarbon\b/.test(lower) ||
    /\bhydrogen\b/.test(lower) ||
    /\bargon\b/.test(lower)
  );
}

/**
 * Recognizes non-OpenCode agent providers (Claude Code, Codex/OpenAI, Cursor, Copilot, etc.)
 * so names like "Claude Sonnet Free" or "Codex Free" never falsely match OpenCode's "-free" heuristic.
 */
function inferExplicitNonOpenCodeProvider(rawText: string): string | null {
  const lower = rawText.trim().toLowerCase();
  if (!lower) return null;
  if (isAntigravityText(lower)) return "antigravity";
  if (lower.includes("opencode")) return null;
  if (
    lower.includes("claude") ||
    lower.includes("anthropic") ||
    /\b(sonnet|opus|haiku)\b/.test(lower)
  ) {
    return "claude";
  }
  if (
    lower.includes("codex") ||
    lower.includes("openai") ||
    lower.includes("chatgpt") ||
    /\bgpt[-\s]?\d/.test(lower) ||
    /\bo[134](?:[-\s]|$)/.test(lower)
  ) {
    return "codex";
  }
  if (lower.includes("cursor") || lower.includes("copilot") || lower.includes("windsurf")) {
    return "other";
  }
  return null;
}

/**
 * Reads T3 Code's authoritative `driverKind` directly from the model picker's React fiber
 * (e.g. "opencode", "antigravity", "claude", "claudeAgent", "codex", "cursor").
 * Strictly read-only — never touches auth, tokens, or provider internals.
 */
function readPickerDriverKindFromFiber(triggerEl: HTMLElement | null): string | null {
  if (!triggerEl) return null;
  const iconEl = triggerEl.querySelector<HTMLElement>("[data-chat-provider-model-picker-icon]");
  const anchors: HTMLElement[] = iconEl ? [iconEl, triggerEl] : [triggerEl];

  type MiniFiber = {
    memoizedProps?: Record<string, unknown>;
    child?: unknown;
    sibling?: unknown;
    return?: unknown;
  };

  const extractDriverKind = (props: Record<string, unknown> | undefined): string | null => {
    if (!props) return null;
    for (const key of ["driverKind", "driver"] as const) {
      const val = props[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim().toLowerCase();
      }
    }
    return null;
  };

  for (const anchor of anchors) {
    const fiberKey = Object.keys(anchor).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
    );
    if (!fiberKey) continue;
    const rootFiber = (anchor as unknown as Record<string, unknown>)[fiberKey] as
      | MiniFiber
      | undefined;
    if (!rootFiber || typeof rootFiber !== "object") continue;

    // 1. Check descendants of [data-chat-provider-model-picker-icon] (T3 renders `<Icon driverKind={T.driverKind} />`)
    const queue: Array<{ node: MiniFiber; depth: number }> = [{ node: rootFiber, depth: 0 }];
    const visited = new Set<object>();
    while (queue.length > 0) {
      const { node, depth } = queue.shift()!;
      if (!node || typeof node !== "object" || visited.has(node)) continue;
      visited.add(node);
      const found = extractDriverKind(node.memoizedProps);
      if (found) return found;
      if (depth < 5) {
        if (node.child && typeof node.child === "object") {
          queue.push({ node: node.child as MiniFiber, depth: depth + 1 });
        }
        if (depth > 0 && node.sibling && typeof node.sibling === "object") {
          queue.push({ node: node.sibling as MiniFiber, depth });
        }
      }
    }

    // 2. Check immediate ancestors up to ProviderModelPicker (depth <= 8)
    let parent = rootFiber.return as MiniFiber | undefined;
    for (let depth = 0; parent && depth < 8; depth += 1) {
      if (typeof parent === "object" && !visited.has(parent)) {
        visited.add(parent);
        const found = extractDriverKind(parent.memoizedProps);
        if (found) return found;
      }
      parent = parent?.return as MiniFiber | undefined;
    }
  }
  return null;
}

function inferProviderFromText(
  rawText: string,
  catalogModels?: CatalogModel[],
): string {
  const lower = rawText.trim().toLowerCase();
  if (!lower) return "unknown";
  // Hard isolation: always check Antigravity & other native agents FIRST
  const explicitNonOpenCode = inferExplicitNonOpenCodeProvider(lower);
  if (explicitNonOpenCode) {
    return explicitNonOpenCode;
  }

  // Dynamic match against live OpenCode catalog (covers kimi, qwen4, minimax, laguna, step, inkling, etc.)
  if (catalogModels && catalogModels.length > 0) {
    const normLabel = normalizeMatchText(rawText);
    if (normLabel) {
      for (const m of catalogModels) {
        const normDisplay = normalizeMatchText(m.displayName);
        const tail = m.modelId.split("/").pop() ?? m.modelId;
        const normTail = normalizeMatchText(tail);
        if (
          (normDisplay && (normLabel === normDisplay || normLabel.includes(normDisplay))) ||
          (normTail && (normLabel === normTail || normLabel.includes(normTail)))
        ) {
          return "opencode";
        }
      }
    }
  }

  if (
    lower.includes("opencode") ||
    lower.includes("-free") ||
    lower.includes(" free") ||
    lower.includes("deepseek") ||
    lower.includes("big-pickle") ||
    lower.includes("big pickle") ||
    lower.includes("iceman") ||
    lower.includes("flint") ||
    lower.includes("mimo") ||
    lower.includes("muse-ember") ||
    lower.includes("muse ember") ||
    lower.includes("nemotron") ||
    lower.includes("glm-") ||
    lower.includes("glm ") ||
    lower.includes("hy4") ||
    lower.includes("kimi") ||
    lower.includes("minimax") ||
    lower.includes("qwen4") ||
    lower.includes("laguna") ||
    lower.includes("inkling")
  ) {
    return "opencode";
  }
  return "other";
}

const NON_THREAD_ROUTE_PREFIXES = new Set([
  "settings",
  "workflows",
  "new",
  "auth",
  "login",
  "pair",
  "browser",
]);

function getCurrentThreadId(): string {
  if (typeof window === "undefined") return "active-thread";
  const hash = window.location.hash.replace(/^#/, "");
  const route = hash.startsWith("/") ? hash : window.location.pathname;
  const cleanRoute = route.split("?")[0] ?? "";

  // Linked thread route: /linked/<viaEnv>/<linkedEnv>/<linkedThreadId>
  const linkedMatch = cleanRoute.match(/\/linked\/[^/]+\/[^/]+\/([a-zA-Z0-9._-]+)/);
  if (linkedMatch?.[1]) return linkedMatch[1];

  // Legacy/test route: /threads/<threadId> or /thread/<threadId>
  const legacyMatch = cleanRoute.match(/\/threads?\/([a-zA-Z0-9._-]+)/);
  if (legacyMatch?.[1]) return legacyMatch[1];

  // T3 Code v0.1.18 real route: /<environmentId>/<threadId>
  const segments = cleanRoute.split("/").filter(Boolean);
  if (
    segments.length >= 2 &&
    segments[0] &&
    segments[1] &&
    !NON_THREAD_ROUTE_PREFIXES.has(segments[0].toLowerCase())
  ) {
    return segments[1];
  }

  return "active-thread";
}

/**
 * Strictly read-only inspection of T3 Code's composer draft storage for provider/model detection.
 * Supports T3 Code v0.1.18 Zustand persist v9 schema (`state.draftsByThreadKey`).
 * NEVER writes to localStorage and NEVER accesses Antigravity credentials, auth keys, or endpoints.
 */
function readDraftProviderHint(threadId: string): {
  provider?: string;
  modelId?: string;
} {
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};

    // T3 Code v0.1.18 Zustand persist v9 schema: { version: 9, state: { draftsByThreadKey, draftThreadsByThreadKey, ... } }
    const state = parsed.state as Record<string, unknown> | undefined;
    if (state && typeof state === "object" && state.draftsByThreadKey && typeof state.draftsByThreadKey === "object") {
      const draftsByKey = state.draftsByThreadKey as Record<string, Record<string, unknown>>;
      const threadsByKey =
        state.draftThreadsByThreadKey && typeof state.draftThreadsByThreadKey === "object"
          ? (state.draftThreadsByThreadKey as Record<string, Record<string, unknown>>)
          : {};

      let matchedDraft: Record<string, unknown> | undefined = draftsByKey[threadId];
      if (!matchedDraft && threadId !== "active-thread") {
        for (const [key, val] of Object.entries(draftsByKey)) {
          if (key === threadId || key.endsWith(`:${threadId}`) || key.endsWith(`/${threadId}`)) {
            matchedDraft = val;
            break;
          }
        }
      }
      if (!matchedDraft && threadId !== "active-thread") {
        for (const [key, meta] of Object.entries(threadsByKey)) {
          if (meta && meta.threadId === threadId && draftsByKey[key]) {
            matchedDraft = draftsByKey[key];
            break;
          }
        }
      }

      if (matchedDraft) {
        const activeProv =
          typeof matchedDraft.activeProvider === "string"
            ? matchedDraft.activeProvider
            : typeof matchedDraft.provider === "string"
              ? matchedDraft.provider
              : undefined;
        const selByProv = matchedDraft.modelSelectionByProvider as
          | Record<string, { model?: string; modelId?: string }>
          | undefined;
        const sel = activeProv && selByProv ? selByProv[activeProv] : undefined;
        const modelId =
          typeof sel?.model === "string"
            ? sel.model
            : typeof sel?.modelId === "string"
              ? sel.modelId
              : typeof matchedDraft.model === "string"
                ? matchedDraft.model
                : undefined;
        return { provider: activeProv, modelId };
      }

      return {};
    }

    // Legacy / test flat map (strictly matched by threadId — never Object.values(map)[0])
    const map =
      "drafts" in parsed && parsed.drafts && typeof parsed.drafts === "object"
        ? (parsed.drafts as Record<string, DraftRecord>)
        : (parsed as Record<string, DraftRecord>);
    const entry = map[threadId];
    if (!entry || typeof entry !== "object") return {};
    const provider = typeof entry.provider === "string" ? entry.provider : undefined;
    const modelId =
      typeof entry.modelId === "string"
        ? entry.modelId
        : typeof entry.model === "string"
          ? entry.model
          : undefined;
    return { provider, modelId };
  } catch {
    return {};
  }
}

const SILENT_SWITCH_BODY_CLASS = "ocpf-silent-model-switch";
const MODEL_PICKER_CONTENT_SELECTOR = "[data-model-picker-content]";
const MODEL_LABEL_SELECTOR = '[data-chat-provider-model-picker-label="true"]';

export interface ModelSwitchResult {
  switched: boolean;
  alreadySelected: boolean;
  matchedLabel?: string;
}

function sleepFrame(ms = 24): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(() => {
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => resolve());
      } else {
        resolve();
      }
    }, ms);
  });
}

async function waitForElement<T extends Element>(
  selector: string,
  timeoutMs = 600,
): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = document.querySelector<T>(selector);
    if (found) return found;
    await sleepFrame(16);
  }
  return document.querySelector<T>(selector);
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function triggerBaseUiClick(el: HTMLElement): void {
  if (typeof PointerEvent === "function") {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
  }
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  el.click();
}

function doesLabelMatchModel(labelText: string, model: RankedModelCandidate): boolean {
  const normLabel = normalizeMatchText(labelText);
  if (!normLabel) return false;
  const normDisplay = normalizeMatchText(model.displayName);
  const lastSlug = (model.modelId.split("/").pop() ?? model.modelId).replace(/-free$/i, "");
  const normSlug = normalizeMatchText(lastSlug);
  if (normDisplay && normLabel === normDisplay) {
    return true;
  }
  if (normSlug && normLabel === normSlug) {
    return true;
  }
  const labelTokens = new Set(normLabel.split(/\s+/).filter((t) => t.length >= 2));
  const slugTokens = normSlug.split(/\s+/).filter((t) => t.length >= 2);
  const displayTokens = normDisplay.split(/\s+/).filter((t) => t.length >= 2);
  const matchesTokenSet = (target: string[]) => {
    if (target.length < 2 || !target.every((t) => labelTokens.has(t))) return false;
    if (target.length === labelTokens.size) return true;
    // Allow T3 Code build-date suffixes (e.g. "DeepSeek V4.1 Flash 1214 Free High")
    const targetSet = new Set(target);
    for (const tok of labelTokens) {
      if (!targetSet.has(tok) && !/^\d{4}(?:\d{4})?$/.test(tok)) {
        return false;
      }
    }
    return true;
  };
  return matchesTokenSet(slugTokens) || matchesTokenSet(displayTokens);
}

function scorePickerOptionMatch(optionEl: HTMLElement, model: RankedModelCandidate): number {
  const rawText = (optionEl.textContent ?? "").trim();
  const lowerText = rawText.toLowerCase();
  if (!lowerText) return -1;
  // Hard isolation: NEVER click an Antigravity model row
  if (lowerText.includes("antigravity")) return -1;
  // Skip disabled rows or collapsible sub-provider section headers
  if (
    optionEl.getAttribute("aria-disabled") === "true" ||
    optionEl.hasAttribute("disabled") ||
    optionEl.hasAttribute("data-disabled") ||
    optionEl.hasAttribute("aria-expanded")
  ) {
    return -1;
  }

  const normOption = normalizeMatchText(rawText);
  const normDisplay = normalizeMatchText(model.displayName);
  const lastSlug = (model.modelId.split("/").pop() ?? model.modelId).replace(/-free$/i, "");
  const normSlug = normalizeMatchText(lastSlug);

  let score = 0;
  if (normDisplay && normOption.includes(normDisplay)) {
    score += 50;
  }
  if (normSlug && normOption.includes(normSlug)) {
    score += 45;
  }

  const targetTokens = Array.from(
    new Set([...normDisplay.split(/\s+/), ...normSlug.split(/\s+/)].filter((t) => t.length >= 2)),
  );
  if (targetTokens.length > 0) {
    let matched = 0;
    for (const tok of targetTokens) {
      if (normOption.includes(tok)) matched += 1;
    }
    const ratio = matched / targetTokens.length;
    if (ratio < 0.6) return -1;
    score += Math.round(ratio * 40);
  }

  // Strongly prefer rows belonging to the OpenCode provider instance
  if (lowerText.includes("opencode")) {
    score += 25;
  }

  return score;
}

/**
 * Programmatically selects an OpenCode model inside T3 Code Desktop's real native
 * `ProviderModelPicker` while visually hiding the popover for ~40-80ms (zero flash).
 * Updates T3 Code's real in-memory React/Zustand state and preserves the user's native effort.
 * NEVER touches or selects Antigravity models.
 */
export async function selectOpenCodeModelInT3Picker(
  model: RankedModelCandidate,
): Promise<ModelSwitchResult> {
  if (model.id.toLowerCase().includes("antigravity")) {
    return { switched: false, alreadySelected: false };
  }

  const triggerEl = document.querySelector<HTMLElement>(MODEL_TRIGGER_SELECTOR);
  if (!triggerEl) {
    return { switched: false, alreadySelected: false };
  }

  const currentLabel =
    triggerEl.querySelector<HTMLElement>(MODEL_LABEL_SELECTOR)?.textContent?.trim() ??
    triggerEl.textContent?.trim() ??
    "";

  if (doesLabelMatchModel(currentLabel, model)) {
    return { switched: true, alreadySelected: true, matchedLabel: currentLabel };
  }

  const lastSlug = (model.modelId.split("/").pop() ?? model.modelId).replace(/-free$/i, "");
  const searchQueries = Array.from(
    new Set([lastSlug, model.displayName, model.modelId].map((q) => q.trim()).filter(Boolean)),
  );

  document.body.classList.add(SILENT_SWITCH_BODY_CLASS);
  try {
    // 1. Open T3 Code's native model picker popover if not already open
    let pickerEl = document.querySelector<HTMLElement>(MODEL_PICKER_CONTENT_SELECTOR);
    if (!pickerEl) {
      triggerEl.click();
      pickerEl = await waitForElement<HTMLElement>(MODEL_PICKER_CONTENT_SELECTOR, 650);
    }
    if (!pickerEl) {
      return { switched: false, alreadySelected: false };
    }

    const closeModelPicker = async () => {
      if (!document.querySelector(MODEL_PICKER_CONTENT_SELECTOR)) return;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleepFrame(24);
      if (document.querySelector(MODEL_PICKER_CONTENT_SELECTOR)) {
        triggerEl.click();
        await sleepFrame(24);
      }
    };

    // 1b. If T3 Code's provider sidebar is visible, focus OpenCode provider tab first
    // (handles both instanceId containing "opencode" and custom instanceIds labeled "OpenCode")
    let openCodeTab = pickerEl.querySelector<HTMLElement>(
      '[data-model-picker-sidebar="true"] [data-model-picker-provider*="opencode"] button, [data-model-picker-sidebar] [data-model-picker-provider*="opencode"]',
    );
    if (!openCodeTab) {
      const sidebarItems = Array.from(
        pickerEl.querySelectorAll<HTMLElement>(
          '[data-model-picker-sidebar] [data-model-picker-provider] button, [data-model-picker-sidebar] button',
        ),
      );
      openCodeTab =
        sidebarItems.find((el) => {
          const label = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""}`.toLowerCase();
          return label.includes("opencode");
        }) ?? null;
    }
    if (openCodeTab && openCodeTab.getAttribute("aria-pressed") !== "true") {
      triggerBaseUiClick(openCodeTab);
      await sleepFrame(28);
    }

    const searchInput = pickerEl.querySelector<HTMLInputElement>("input");

    // 2. Search for the chosen OpenCode model and pick the highest-scoring enabled option
    for (const query of searchQueries) {
      if (searchInput) {
        setNativeInputValue(searchInput, query);
        await sleepFrame(36);
        await sleepFrame(24);
      }

      const options = Array.from(pickerEl.querySelectorAll<HTMLElement>('[role="option"]'));
      let bestEl: HTMLElement | null = null;
      let bestScore = 0;

      for (const opt of options) {
        const s = scorePickerOptionMatch(opt, model);
        if (s > bestScore) {
          bestScore = s;
          bestEl = opt;
        }
      }

      if (bestEl && bestScore >= 40) {
        const matchedLabel = (bestEl.textContent ?? "").trim();
        triggerBaseUiClick(bestEl);

        // Give React/Zustand a tick to apply the new model, then explicitly close the popover
        // (in T3 Code v0.1.18, clicking a model focuses the effort column and keeps the popover open!)
        await sleepFrame(40);
        await closeModelPicker();
        await sleepFrame(16);
        return { switched: true, alreadySelected: false, matchedLabel };
      }
    }

    // Not found: close popover cleanly
    await closeModelPicker();
    return { switched: false, alreadySelected: false };
  } finally {
    document.body.classList.remove(SILENT_SWITCH_BODY_CLASS);
  }
}

/**
 * Notifies source-level host listeners of an OpenCode model choice.
 * NEVER writes into T3 Code's versioned `t3code:composer-drafts:v1` localStorage
 * (T3 Code's native picker updates its own Zustand store cleanly, avoiding schema corruption
 * or Antigravity isolation leaks).
 */
function applyOpenCodeModelSelection(threadId: string, model: RankedModelCandidate): void {
  if (model.id.toLowerCase().includes("antigravity")) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent("opencode-preflight:model-selected", {
      detail: {
        threadId,
        providerId: "opencode",
        modelId: model.id,
        displayName: model.displayName,
      },
    }),
  );
}

function readComposerDomState(catalogModels?: CatalogModel[]): ComposerDomState {
  const threadId = getCurrentThreadId();
  const triggerEl = document.querySelector<HTMLElement>(MODEL_TRIGGER_SELECTOR);
  const pickerLabelEl = triggerEl?.querySelector<HTMLElement>(MODEL_LABEL_SELECTOR);
  const triggerText = (pickerLabelEl?.textContent ?? triggerEl?.textContent ?? "").trim();
  const dataProvider = triggerEl?.getAttribute("data-provider") ?? "";
  const dataModel = triggerEl?.getAttribute("data-model-id") ?? "";
  const effortEl = document.querySelector<HTMLElement>('[data-composer-shortcut*="composer.effort"]');
  const effortLabel = effortEl?.textContent?.trim() || null;

  // Hard isolation: if live DOM clearly shows Antigravity or another native agent
  // (via T3's authoritative `driverKind` fiber prop or explicit text), never override with stale draft hints.
  const fiberDriverKind = readPickerDriverKindFromFiber(triggerEl);
  if (fiberDriverKind && !isOpenCodeProvider(fiberDriverKind)) {
    return {
      activeProvider: fiberDriverKind,
      activeModelId: dataModel || triggerText,
      activeModelLabel: triggerText || fiberDriverKind,
      effortLabel,
      threadId,
    };
  }

  const explicitNonOpenCode =
    inferExplicitNonOpenCodeProvider(dataProvider) ??
    inferExplicitNonOpenCodeProvider(dataModel) ??
    inferExplicitNonOpenCodeProvider(triggerText);
  if (explicitNonOpenCode) {
    return {
      activeProvider: explicitNonOpenCode,
      activeModelId: dataModel || triggerText,
      activeModelLabel: triggerText || explicitNonOpenCode,
      effortLabel,
      threadId,
    };
  }

  const draftHint = readDraftProviderHint(threadId);
  const domInferred =
    fiberDriverKind && isOpenCodeProvider(fiberDriverKind)
      ? "opencode"
      : inferProviderFromText(dataModel || triggerText, catalogModels);
  // Fail closed for Antigravity isolation: when live DOM shows a model label that does NOT
  // match any known OpenCode model and carries no explicit data-provider="opencode",
  // never trust a stale localStorage draftHint from an earlier draft.
  const hasUnmatchedLiveLabel =
    !dataProvider &&
    triggerText.length > 0 &&
    domInferred !== "opencode";
  const rawProvider = hasUnmatchedLiveLabel
    ? domInferred
    : dataProvider ||
      (domInferred === "opencode" ? "opencode" : undefined) ||
      draftHint.provider ||
      inferProviderFromText(draftHint.modelId || triggerText, catalogModels);

  const activeProvider = isOpenCodeProvider(rawProvider) ? "opencode" : rawProvider;
  const activeModelId = dataModel || draftHint.modelId || triggerText || "";
  const activeModelLabel = triggerText || activeModelId.split("/").pop() || "OpenCode";

  return {
    activeProvider,
    activeModelId,
    activeModelLabel,
    effortLabel,
    threadId,
  };
}

function extractEditorText(): string {
  const editor = document.querySelector<HTMLElement>(EDITOR_SELECTOR);
  if (!editor) return "";
  return (editor.innerText || editor.textContent || "").trim();
}

function replaceEditorText(nextText: string): boolean {
  const editor = document.querySelector<HTMLElement>(EDITOR_SELECTOR);
  if (!editor) return false;
  editor.focus();

  // Select existing contents cleanly
  try {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch {
    // Ignore selection errors in headless/jsdom
  }

  const expectedPrefix = nextText.trim().slice(0, 24).replace(/\s+/g, " ");
  const textMatchesExpected = () => {
    const cur = extractEditorText().replace(/\s+/g, " ");
    if (!expectedPrefix) return cur.length > 0;
    return cur.includes(expectedPrefix);
  };

  // Prefer Lexical/ProseMirror native paste or execCommand('insertText') so internal editor state syncs
  let applied = false;
  try {
    if (typeof DataTransfer !== "undefined" && typeof ClipboardEvent !== "undefined") {
      const dt = new DataTransfer();
      dt.setData("text/plain", nextText);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      editor.dispatchEvent(pasteEvent);
      if (textMatchesExpected()) {
        applied = true;
      }
    }
  } catch {
    // Fall through to execCommand
  }

  if (!applied) {
    try {
      if (typeof document.execCommand === "function") {
        document.execCommand("selectAll", false);
        applied = document.execCommand("insertText", false, nextText) && textMatchesExpected();
      }
    } catch {
      applied = false;
    }
  }

  // Do NOT fall back to mutating `editor.textContent` directly: that silently desyncs
  // Tiptap/ProseMirror's internal document state and leaves T3's Send button disabled.
  // Returning false triggers the caller's clean clipboard copy fallback instead.
  return applied && textMatchesExpected();
}

export interface CleanThreadNavResult {
  opened: boolean;
  newThreadId: string;
}

/**
 * Clicks T3 Code Desktop's native "New thread in <Project>" / "Nuevo hilo en <Project>"
 * header breadcrumb button and waits until the brand-new clean thread & composer mount.
 */
export async function openNewCleanThreadInCurrentProject(
  timeoutMs = 1500,
): Promise<CleanThreadNavResult> {
  const prevUrl = `${window.location.pathname}${window.location.hash}`;
  const prevThreadId = getCurrentThreadId();
  const prevMessagesCount = document.querySelectorAll(
    "[data-message-role], article[data-role], .chat-message",
  ).length;

  const candidates = Array.from(
    document.querySelectorAll<HTMLButtonElement>(NEW_THREAD_IN_PROJECT_SELECTOR),
  );
  const newThreadBtn =
    candidates.find((btn) => btn.hasAttribute("data-abandons-rename")) ?? candidates[0];

  if (!newThreadBtn || newThreadBtn.disabled) {
    return { opened: false, newThreadId: prevThreadId };
  }

  newThreadBtn.click();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleepFrame();
    const nowUrl = `${window.location.pathname}${window.location.hash}`;
    const nowThreadId = getCurrentThreadId();
    const editor = document.querySelector<HTMLElement>(EDITOR_SELECTOR);
    const nowMessagesCount = document.querySelectorAll(
      "[data-message-role], article[data-role], .chat-message",
    ).length;

    const navigated =
      nowUrl !== prevUrl ||
      nowThreadId !== prevThreadId ||
      (prevMessagesCount > 0 && nowMessagesCount === 0);

    if (navigated && editor) {
      // Give T3 Code React state one extra tick to finish mounting the new composer toolbar
      await sleepFrame();
      return { opened: true, newThreadId: getCurrentThreadId() };
    }
  }

  return { opened: false, newThreadId: getCurrentThreadId() };
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard may be unavailable without focus
  }
  return false;
}

function parseTokenAmount(rawNum: string, unitRaw?: string): number {
  // Handle both "68,400" (thousands comma) and "68.4k" / "68,4k" (decimal with unit)
  const unit = (unitRaw ?? "").toLowerCase();
  let normalized = rawNum.trim();
  if (unit === "k" || unit === "m") {
    normalized = normalized.replace(",", ".");
  } else {
    normalized = normalized.replace(/[.,\s](?=\d{3}\b)/g, "").replace(",", ".");
  }
  const n = Number(normalized);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (unit === "m") return Math.round(n * 1_000_000);
  if (unit === "k") return Math.round(n * 1_000);
  return Math.round(n);
}

function extractWorkEntryChars(entry: Record<string, unknown>): number {
  let directChars = 0;
  if (typeof entry.detail === "string") directChars += entry.detail.length;
  if (typeof entry.text === "string") directChars += entry.text.length;
  if (typeof entry.output === "string") directChars += Math.min(entry.output.length, 12_000);
  if (directChars > 0) return directChars;

  // Fallback only when direct fields are absent (prevents 2x counting of projected items)
  const projected = entry.projectedItem as Record<string, unknown> | undefined;
  const pItem = projected?.item as Record<string, unknown> | undefined;
  if (!pItem) return 0;
  let projChars = 0;
  if (typeof pItem.text === "string") projChars += pItem.text.length;
  if (typeof pItem.output === "string") projChars += Math.min(pItem.output.length, 12_000);
  return projChars;
}

function fiberBelongsToOtherThread(props: Record<string, unknown>, currentThreadId: string): boolean {
  if (!currentThreadId) return false;
  for (const key of ["activeThreadKey", "routeThreadKey", "threadId", "activeThreadId"]) {
    const val = props[key];
    if (typeof val === "string" && val.trim().length > 0 && !val.includes(currentThreadId)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts already-loaded in-memory thread messages and contextWindow.usedTokens
 * from T3 Code's own React fiber tree (zero network calls, zero disk reads, zero
 * credential access). Fixes massive undercounting caused by ReadOnlyThreadTimeline
 * virtualization, where only a few viewport rows exist in the DOM.
 */
export function readInMemoryThreadFromT3Fiber(): {
  messages: ThreadMessageSummary[];
  estimatedTokens: number;
  contextUsedTokens: number;
} {
  const empty = { messages: [] as ThreadMessageSummary[], estimatedTokens: 0, contextUsedTokens: 0 };
  const currentThreadId = getCurrentThreadId();
  const anchors = [
    document.querySelector<HTMLElement>('[data-timeline-root="true"]'),
    document.querySelector<HTMLElement>("[data-timeline-row-id]"),
    document.querySelector<HTMLElement>("[data-thread-details-panel]"),
    document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
  ].filter((el): el is HTMLElement => Boolean(el));

  let bestMessages: ThreadMessageSummary[] = [];
  let bestMessagesChars = 0;
  let bestWorkChars = 0;
  let bestContextUsedTokens = 0;
  const visited = new Set<object>();

  const extractRole = (val: unknown): ThreadMessageSummary["role"] | null => {
    if (typeof val !== "string") return null;
    const lower = val.toLowerCase();
    if (lower === "user" || lower === "assistant" || lower === "system") return lower;
    return null;
  };

  const inspectMessageArray = (arr: unknown[]): void => {
    if (arr.length === 0) return;
    const parsed: ThreadMessageSummary[] = [];
    let msgChars = 0;
    let workChars = 0;
    let recognizedMessages = 0;

    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;

      // T3 Code timeline row shape: { kind: "message", message: { role, text, attachments } }
      if (rec.kind === "message" && rec.message && typeof rec.message === "object") {
        const msg = rec.message as Record<string, unknown>;
        const role = extractRole(msg.role);
        const text = typeof msg.text === "string" ? msg.text : "";
        if (role && text) {
          recognizedMessages += 1;
          msgChars += text.length;
          const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
          const hasImages = attachments.some(
            (a) => a && typeof a === "object" && (a as Record<string, unknown>).type === "image",
          );
          parsed.push({
            role,
            text: text.slice(0, 4000),
            tokenEstimate: Math.max(1, Math.ceil(text.length / 4)),
            ...(hasImages ? { hasImages: true } : {}),
          });
        }
        continue;
      }

      // T3 Code work/reasoning row shape: { kind: "work", entry: { detail, text, output, projectedItem } }
      if (rec.kind === "work" && rec.entry && typeof rec.entry === "object") {
        workChars += extractWorkEntryChars(rec.entry as Record<string, unknown>);
        continue;
      }

      // Direct message shape: { role: "user"|"assistant"|"system", text: string }
      const role = extractRole(rec.role);
      const text = typeof rec.text === "string" ? rec.text : "";
      if (role && text) {
        recognizedMessages += 1;
        msgChars += text.length;
        const attachments = Array.isArray(rec.attachments) ? rec.attachments : [];
        const hasImages = attachments.some(
          (a) => a && typeof a === "object" && (a as Record<string, unknown>).type === "image",
        );
        parsed.push({
          role,
          text: text.slice(0, 4000),
          tokenEstimate: Math.max(1, Math.ceil(text.length / 4)),
          ...(hasImages ? { hasImages: true } : {}),
        });
      }
    }

    if (recognizedMessages > 0 && msgChars >= bestMessagesChars) {
      bestMessages = parsed.slice(-200);
      bestMessagesChars = msgChars;
      if (workChars > bestWorkChars) bestWorkChars = workChars;
    }
  };

  const inspectContextUsage = (obj: unknown): void => {
    if (!obj || typeof obj !== "object") return;
    const rec = obj as Record<string, unknown>;
    const cw =
      rec.contextWindow && typeof rec.contextWindow === "object"
        ? (rec.contextWindow as Record<string, unknown>)
        : rec;
    const used = cw.usedTokens;
    if (typeof used === "number" && Number.isFinite(used) && used > bestContextUsedTokens) {
      bestContextUsedTokens = Math.round(used);
    }
  };

  for (const anchor of anchors) {
    const fiberKey = Object.keys(anchor).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
    );
    if (!fiberKey) continue;
    let fiber = (anchor as unknown as Record<string, unknown>)[fiberKey] as
      | { memoizedProps?: Record<string, unknown>; return?: unknown }
      | undefined;

    for (let depth = 0; fiber && depth < 45; depth += 1) {
      if (typeof fiber === "object") {
        if (visited.has(fiber)) {
          fiber = fiber.return as typeof fiber;
          continue;
        }
        visited.add(fiber);
      }

      const props = fiber.memoizedProps;
      if (props && typeof props === "object") {
        if (fiberBelongsToOtherThread(props, currentThreadId)) {
          fiber = fiber.return as typeof fiber;
          continue;
        }
        if (props.usage && typeof props.usage === "object") {
          inspectContextUsage(props.usage);
        }
        if (props.contextWindow && typeof props.contextWindow === "object") {
          inspectContextUsage(props.contextWindow);
        }
        // T3 Code v0.1.18 ReadOnlyThreadTimeline props: conversationRows, workRows, timelineEntries
        if (Array.isArray(props.timelineEntries)) {
          inspectMessageArray(props.timelineEntries);
        }
        if (Array.isArray(props.conversationRows)) {
          inspectMessageArray(props.conversationRows);
        }
        if (Array.isArray(props.workRows)) {
          let wChars = 0;
          for (const w of props.workRows) {
            if (!w || typeof w !== "object") continue;
            const entry = (w as Record<string, unknown>).entry as Record<string, unknown> | undefined;
            if (!entry) continue;
            wChars += extractWorkEntryChars(entry);
          }
          if (wChars > bestWorkChars) bestWorkChars = wChars;
        }
        if (Array.isArray(props.rows)) {
          inspectMessageArray(props.rows);
        }
        if (Array.isArray(props.messages)) {
          inspectMessageArray(props.messages);
        }
        if (props.thread && typeof props.thread === "object") {
          const th = props.thread as Record<string, unknown>;
          if (Array.isArray(th.messages)) inspectMessageArray(th.messages);
          if (th.contextWindow && typeof th.contextWindow === "object") {
            inspectContextUsage(th.contextWindow);
          }
        }
      }

      fiber = fiber.return as typeof fiber;
    }
  }

  // Weight historical work/tool dumps at 0.35 because providers prune/compact old tool logs;
  // when T3 Code reports exact contextWindow.usedTokens, trust it directly instead of inflating.
  const estimatedFromChars = Math.ceil((bestMessagesChars + Math.round(bestWorkChars * 0.35)) / 4);
  if (bestMessages.length === 0 && bestContextUsedTokens === 0 && estimatedFromChars === 0) {
    return empty;
  }

  return {
    messages: bestMessages,
    estimatedTokens: bestContextUsedTokens > 0 ? bestContextUsedTokens : estimatedFromChars,
    contextUsedTokens: bestContextUsedTokens,
  };
}

export function estimateThreadFromDom(): {
  messages: ThreadMessageSummary[];
  estimatedTokens: number;
  hasImages: boolean;
} {
  const msgSelector =
    '[data-message-role], [data-timeline-row-kind="message"], [data-testid*="message"], article[role="article"]';
  const rawNodes = Array.from(document.querySelectorAll<HTMLElement>(msgSelector));
  // Deduplicate nested message nodes so text is never double-counted
  const messageNodes = rawNodes.filter(
    (node) => !node.parentElement?.closest(msgSelector),
  );
  const domMessages: ThreadMessageSummary[] = [];
  let totalChars = 0;

  for (const node of messageNodes.slice(-120)) {
    const text = (node.innerText || node.textContent || "").trim();
    if (!text) continue;
    const roleAttr = (node.getAttribute("data-message-role") ?? "").toLowerCase();
    const role: ThreadMessageSummary["role"] =
      roleAttr === "assistant" ? "assistant" : roleAttr === "system" ? "system" : "user";
    const tokenEstimate = Math.max(1, Math.ceil(text.length / 4));
    totalChars += text.length;
    domMessages.push({ role, text: text.slice(0, 4000), tokenEstimate });
  }

  // Real T3 Code v0.1.18 Context Window block: [data-thread-details-block-id="context"]
  // Displays either "68k / 128k" or "68,400 tokens used" / "Context: 68k tokens used".
  let contextPanelTokensHint = 0;
  const detailsCandidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-thread-details-block-id="context"], [aria-label*="Context window" i], [aria-label*="Ventana de contexto" i]',
    ),
  );
  for (const el of detailsCandidates) {
    const txt = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""}`;
    const ratioMatch = txt.match(/(\d+(?:[.,]\d+)?)\s*(k|m)?\s*\/\s*\d+(?:[.,]\d+)?\s*(k|m)?/i);
    if (ratioMatch?.[1]) {
      const parsed = parseTokenAmount(ratioMatch[1], ratioMatch[2]);
      if (parsed > contextPanelTokensHint) contextPanelTokensHint = parsed;
    }
    const usedMatch = txt.match(/(\d[\d.,]*)\s*(k|m)?\s+tokens?\s*(?:used|usados?)/i);
    if (usedMatch?.[1]) {
      const parsed = parseTokenAmount(usedMatch[1], usedMatch[2]);
      if (parsed > contextPanelTokensHint) contextPanelTokensHint = parsed;
    }
  }

  // Read full non-virtualized in-memory thread messages & contextWindow.usedTokens
  // directly from T3 Code's own React tree (only called when OpenCode is active).
  const fiberData = readInMemoryThreadFromT3Fiber();

  const hasImages =
    fiberData.messages.some((m) => m.hasImages) ||
    Boolean(
      document.querySelector(
        '[data-chat-composer-resting-images="true"], [data-chat-composer-expanded-image="true"], [data-chat-composer-form="true"] img[src^="blob:"], [data-chat-composer-form="true"] img[src^="data:image/"], [data-composer-attachment-type="image"], [data-attachment-kind="image"]',
      ),
    );

  const messages = fiberData.messages.length >= domMessages.length ? fiberData.messages : domMessages;
  // Prefer exact context window readings from T3 Code (contextPanel or fiber contextWindow.usedTokens)
  // over heuristic char estimates whenever available.
  const exactContextTokens = Math.max(contextPanelTokensHint, fiberData.contextUsedTokens);
  const estimatedTokens =
    exactContextTokens > 0
      ? exactContextTokens
      : Math.max(Math.ceil(totalChars / 4), fiberData.estimatedTokens);

  return {
    messages,
    estimatedTokens,
    hasImages,
  };
}

function ensurePillSlotMounted(isOpenCode: boolean): HTMLElement | null {
  const existing = document.querySelector<HTMLElement>(`[${PILL_SLOT_ATTR}="true"]`);

  // Hard rule: ZERO DOM nodes when Antigravity or any other non-OpenCode provider is active
  if (!isOpenCode) {
    existing?.remove();
    return null;
  }

  const triggerEl = document.querySelector<HTMLElement>(MODEL_TRIGGER_SELECTOR);
  if (!triggerEl || !triggerEl.parentElement) {
    existing?.remove();
    return null;
  }

  if (existing && existing.parentElement === triggerEl.parentElement) {
    return existing;
  }

  existing?.remove();
  const slot = document.createElement("span");
  slot.setAttribute(PILL_SLOT_ATTR, "true");
  slot.className = "ocpf-t3-pill-slot";
  triggerEl.insertAdjacentElement("afterend", slot);
  return slot;
}

function formatShortTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

function formatBudgetExceededNotice(budget: TaskBudgetRecord): string {
  const capLabel = formatTaskCapLabel(budget.capPercent);
  if (budget.maxTokens !== null && budget.tokensUsed >= budget.maxTokens) {
    return `Detenido por tu tope (${capLabel}): ${formatShortTokens(budget.tokensUsed)} / ${formatShortTokens(budget.maxTokens)} tok`;
  }
  if (budget.maxSteps !== null && budget.stepsUsed >= budget.maxSteps) {
    return `Detenido por tu tope (${capLabel}): ${budget.stepsUsed} / ${budget.maxSteps} pasos`;
  }
  return budget.exceededReason || `Detenido por tu tope de tarea (${capLabel})`;
}

/**
 * Only announce a budget-exceeded toast in the T3 thread that actually owns
 * the budget. The daemon broadcasts budget events to every connected client,
 * so a CLI/other-thread test (or another T3 thread) must never flash a toast
 * or promise a Pre-Flight re-open in the current thread.
 */
export function shouldAnnounceExceededBudget(
  payload: Partial<TaskBudgetRecord> | null | undefined,
  currentThreadId: string | undefined,
  activeProvider: string,
  announcedIds: ReadonlySet<string>,
): boolean {
  if (
    !payload ||
    payload.status !== "exceeded" ||
    typeof payload.id !== "string" ||
    announcedIds.has(payload.id)
  ) {
    return false;
  }
  if (!isOpenCodeProvider(activeProvider)) return false;
  if (!currentThreadId) return false;
  return (
    typeof payload.threadId === "string" &&
    payload.threadId === currentThreadId
  );
}

/**
 * Recover the selected cap from the active budget that owns this thread so
 * restarting T3 Code keeps the pill accurate (e.g. "libre" for capPercent 0
 * instead of flashing the default 25%).
 */
export function resolveActiveCapForThread(
  budgets: TaskBudgetRecord[],
  threadId: string | undefined,
  fallback: BudgetCapPercent,
  nowMs: number = Date.now(),
): BudgetCapPercent {
  if (!threadId) return fallback;
  const active = budgets
    .filter(
      (b) =>
        b.status === "active" &&
        b.expiresAt > nowMs &&
        b.threadId === threadId,
    )
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!active) return fallback;
  return [0, 10, 25, 50].includes(active.capPercent)
    ? active.capPercent
    : fallback;
}

function findExceededBudgetForThread(
  budgets: TaskBudgetRecord[],
  threadId: string,
  _modelIdOrLabel: string,
): TaskBudgetRecord | null {
  if (!threadId) return null;
  const now = Date.now();
  return (
    budgets
      .filter(
        (b) =>
          b.status === "exceeded" &&
          b.expiresAt > now &&
          Boolean(b.threadId) &&
          b.threadId === threadId,
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
  );
}

export function T3DesktopOverlayHost() {
  const [composer, setComposer] = useState<ComposerDomState>(() => readComposerDomState());
  const [pillSlot, setPillSlot] = useState<HTMLElement | null>(null);
  const [quotas, setQuotas] = useState<ModelQuotaStats[]>([]);
  const [budgets, setBudgets] = useState<TaskBudgetRecord[]>([]);
  const [activeCap, setActiveCap] = useState<BudgetCapPercent>(25);

  const [modalOpen, setModalOpen] = useState(false);
  const [modalState, setModalState] = useState<PreFlightModalState>("normal");
  const [modalData, setModalData] = useState<PreFlightResponse | null>(null);
  const [budgetExceededSubtitle, setBudgetExceededSubtitle] = useState<string | null>(null);
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [cleanThreadActive, setCleanThreadActive] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const announcedExceededIdsRef = useRef<Set<string>>(new Set());
  const catalogModelsRef = useRef<CatalogModel[]>([]);
  const confirmInFlightRef = useRef(false);

  const showOverlayToast = useCallback((message: string, durationMs = 2800) => {
    setToastText(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastText(null);
      toastTimerRef.current = null;
    }, durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const previousProviderByThreadRef = useRef<Record<string, string>>({});
  const lastSendTimeByThreadRef = useRef<Record<string, number>>({});
  const bypassNextSendRef = useRef(false);
  const pendingPromptRef = useRef<string>("");
  const pendingMessagesRef = useRef<ThreadMessageSummary[]>([]);
  const evalGenRef = useRef<number>(0);
  const prevComposerRef = useRef<ComposerDomState>(composer);

  const client = usePreFlightClient({
    enableWebSocket: true,
    onEvent: (event) => {
      if (
        event.type === "quotas.updated" ||
        event.type === "cooldown.triggered" ||
        event.type === "catalog.changed"
      ) {
        void client.fetchQuotas().then(setQuotas).catch(() => {});
      }
      if (event.type === "catalog.changed") {
        void client
          .fetchCatalog()
          .then((list) => {
            catalogModelsRef.current = list;
          })
          .catch(() => {});
      }
      if (event.type === "budget.updated") {
        void client.fetchBudgets().then(setBudgets).catch(() => {});
        const payload = event.payload as Partial<TaskBudgetRecord> | null;
        // Read live DOM state instead of rAF-delayed prevComposerRef so switching to Antigravity
        // never leaks a budget toast in the race window before the next animation frame.
        const liveComposer = readComposerDomState(catalogModelsRef.current);
        if (
          shouldAnnounceExceededBudget(
            payload,
            liveComposer.threadId,
            liveComposer.activeProvider,
            announcedExceededIdsRef.current,
          )
        ) {
          announcedExceededIdsRef.current.add(payload!.id!);
          const notice = formatBudgetExceededNotice(payload as TaskBudgetRecord);
          showOverlayToast(`${notice} · El próximo envío abrirá Pre-Flight`, 6500);
        }
      }
    },
  });

  const {
    wsConnected,
    fetchCatalog,
    fetchQuotas,
    fetchBudgets,
    evaluate,
    registerBudget,
    requestCleanThread,
    openConfig,
  } = client;

  const hydrateFromDaemon = useCallback(
    (markExistingExceededAsAnnounced: boolean) => {
      void fetchCatalog()
        .then((list) => {
          catalogModelsRef.current = list;
          const next = readComposerDomState(list);
          prevComposerRef.current = next;
          setComposer(next);
          setPillSlot(ensurePillSlotMounted(isOpenCodeProvider(next.activeProvider)));
        })
        .catch(() => {});
      void fetchQuotas().then(setQuotas).catch(() => {});
      void fetchBudgets()
        .then((list) => {
          setBudgets(list);
          if (markExistingExceededAsAnnounced) {
            for (const b of list) {
              if (b.status === "exceeded") {
                announcedExceededIdsRef.current.add(b.id);
              }
            }
          }
        })
        .catch(() => {});
    },
    [fetchCatalog, fetchQuotas, fetchBudgets],
  );

  // Initial quota + budget + dynamic catalog fetch (only talks to local OpenCode Pre-Flight daemon)
  useEffect(() => {
    hydrateFromDaemon(true);
  }, [hydrateFromDaemon]);

  // While any model is in a real 429 cooldown, re-poll /api/quotas periodically so
  // the countdown actually ticks down and the pause clears on expiry (there is no
  // per-minute WebSocket event; previously the pill stayed frozen until reopened).
  const anyActiveCooldown = quotas.some((q) => q.inCooldown);
  useEffect(() => {
    if (!anyActiveCooldown) return;
    const timer = window.setInterval(() => {
      void fetchQuotas()
        .then((nextQuotas) => {
          setQuotas(nextQuotas);
          // Also keep open-modal 429 countdowns ticking live without reopening
          setModalData((prev) => {
            if (!prev) return prev;
            const now = Date.now();
            return {
              ...prev,
              models: prev.models.map((m) => {
                const q = findMatchingQuota(nextQuotas, m.id);
                if (!q) return m;
                const activeCd = q.inCooldown && (!q.cooldownUntil || q.cooldownUntil > now);
                return {
                  ...m,
                  inCooldown: activeCd,
                  disabled: activeCd,
                  cooldownMinutesRemaining: activeCd ? q.cooldownMinutesRemaining : undefined,
                  windowTokensUsed: q.windowTokensUsed,
                };
              }),
            };
          });
        })
        .catch(() => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [anyActiveCooldown, fetchQuotas]);

  // Re-hydrate automatically whenever the daemon WebSocket connects or reconnects
  useEffect(() => {
    if (wsConnected) {
      hydrateFromDaemon(false);
    }
  }, [wsConnected, hydrateFromDaemon]);

  // Keep the pill's cap label in sync with the active budget that owns this
  // thread; reset to the default cap (25 -> 75k) when switching to a thread
  // without an active budget so caps never bleed across threads.
  useEffect(() => {
    setActiveCap(resolveActiveCapForThread(budgets, composer.threadId, 25));
  }, [budgets, composer.threadId]);

  // Observe T3 Code DOM mutations to track active provider/model and mount/unmount the OpenCode pill cleanly
  useEffect(() => {
    let rafId: number | null = null;

    const syncDom = () => {
      rafId = null;
      const next = readComposerDomState(catalogModelsRef.current);
      const prev = prevComposerRef.current;

      if (
        prev.threadId === next.threadId &&
        prev.activeProvider !== next.activeProvider &&
        prev.activeProvider !== "unknown" &&
        prev.activeProvider !== "other" &&
        prev.activeProvider.trim().length > 0
      ) {
        previousProviderByThreadRef.current[next.threadId] = prev.activeProvider;
      }

      // If user navigated away to a different thread or switched to Antigravity, invalidate any in-flight evaluation
      if (prev.threadId !== next.threadId || !isOpenCodeProvider(next.activeProvider)) {
        evalGenRef.current += 1;
        if (!isOpenCodeProvider(next.activeProvider)) {
          setModalOpen(false);
          setToastText(null);
        }
      }

      prevComposerRef.current = next;

      setComposer((curr) => {
        if (
          curr.activeProvider === next.activeProvider &&
          curr.activeModelId === next.activeModelId &&
          curr.activeModelLabel === next.activeModelLabel &&
          curr.effortLabel === next.effortLabel &&
          curr.threadId === next.threadId
        ) {
          return curr;
        }
        return next;
      });

      const slot = ensurePillSlotMounted(isOpenCodeProvider(next.activeProvider));
      setPillSlot(slot);
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncDom);
    };

    const isIgnoredMutationTarget = (node: Node | null): boolean => {
      if (!node) return false;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el) return false;
      return Boolean(
        el.closest("#opencode-preflight-overlay-root") ||
          el.closest(`[${PILL_SLOT_ATTR}="true"]`) ||
          el.closest(".ProseMirror") ||
          el.closest("[data-timeline-root]"),
      );
    };

    syncDom();
    const observer = new MutationObserver((records) => {
      let relevant = false;
      for (const rec of records) {
        if (rec.target === document.body && rec.type === "attributes" && rec.attributeName === "class") {
          continue;
        }
        if (isIgnoredMutationTarget(rec.target)) {
          continue;
        }
        relevant = true;
        break;
      }
      if (relevant) {
        scheduleSync();
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "data-provider", "data-model-id"],
    });
    window.addEventListener("hashchange", scheduleSync);
    window.addEventListener("popstate", scheduleSync);

    return () => {
      observer.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("hashchange", scheduleSync);
      window.removeEventListener("popstate", scheduleSync);
      document.querySelector(`[${PILL_SLOT_ATTR}="true"]`)?.remove();
    };
  }, []);

  const activeQuota = useMemo(
    () => findMatchingQuota(quotas, composer.activeModelId || composer.activeModelLabel),
    [quotas, composer.activeModelId, composer.activeModelLabel],
  );

  const openPreFlight = useCallback(
    async (manualTrigger: boolean, exceededNotice?: string | null) => {
      const current = readComposerDomState(catalogModelsRef.current);
      if (!isOpenCodeProvider(current.activeProvider)) {
        return;
      }

      const promptText = extractEditorText();
      const threadDom = estimateThreadFromDom();
      const originThreadId = current.threadId;
      const myGen = ++evalGenRef.current;
      pendingPromptRef.current = promptText;
      pendingMessagesRef.current = threadDom.messages;

      setCleanThreadActive(false);
      setBudgetExceededSubtitle(exceededNotice ?? null);
      setDaemonError(null);
      setModalData(null);
      setModalState("cargando");
      setModalOpen(true);

      try {
        const prevProvider = previousProviderByThreadRef.current[originThreadId];
        const lastSentAt = lastSendTimeByThreadRef.current[originThreadId];
        const coldCache =
          (Boolean(prevProvider) && !isOpenCodeProvider(prevProvider)) ||
          (typeof lastSentAt === "number" && Date.now() - lastSentAt > COLD_CACHE_IDLE_MS) ||
          (lastSentAt === undefined && threadDom.messages.length > 0);
        const response = await evaluate({
          prompt: promptText,
          selectedModelId: current.activeModelId || undefined,
          previousProvider: prevProvider,
          activeProvider: "opencode",
          messages: threadDom.messages,
          estimatedThreadTokens: threadDom.estimatedTokens,
          coldCache,
          lastMessageAt: lastSentAt,
          hasImages: threadDom.hasImages,
          manualTrigger,
        });
        const latest = readComposerDomState(catalogModelsRef.current);
        if (
          myGen !== evalGenRef.current ||
          !isOpenCodeProvider(latest.activeProvider) ||
          latest.threadId !== originThreadId
        ) {
          return;
        }
        setModalData(response);
        setModalState(response.state);
        void fetchQuotas().then(setQuotas).catch(() => {});
      } catch (err) {
        const latest = readComposerDomState(catalogModelsRef.current);
        if (
          myGen !== evalGenRef.current ||
          !isOpenCodeProvider(latest.activeProvider) ||
          latest.threadId !== originThreadId
        ) {
          return;
        }
        setModalData(null);
        setDaemonError(
          err instanceof Error && err.message
            ? `No se pudo conectar al motor local (127.0.0.1:47891): ${err.message}`
            : "El motor local no responde (127.0.0.1:47891). Comprueba `opencode-preflight status`.",
        );
        setModalState("vacio");
      }
    },
    [evaluate, fetchQuotas],
  );

  // Intercept Send button & Enter key ONLY when OpenCode is active AND trigger rules match
  useEffect(() => {
    const maybeInterceptSend = (event: Event): void => {
      if (bypassNextSendRef.current) {
        bypassNextSendRef.current = false;
        return;
      }

      const current = readComposerDomState(catalogModelsRef.current);
      if (!isOpenCodeProvider(current.activeProvider)) {
        // Antigravity or other provider: zero interference
        return;
      }

      const threadDom = estimateThreadFromDom();
      const promptNow = extractEditorText();
      // Do not intercept empty composer Enter/click
      if (promptNow.length === 0 && !threadDom.hasImages) {
        return;
      }

      const prevProvider = previousProviderByThreadRef.current[current.threadId];
      const lastSentAt = lastSendTimeByThreadRef.current[current.threadId];
      const coldCache =
        (Boolean(prevProvider) && !isOpenCodeProvider(prevProvider)) ||
        (typeof lastSentAt === "number" && Date.now() - lastSentAt > COLD_CACHE_IDLE_MS) ||
        (lastSentAt === undefined && threadDom.messages.length > 0);

      const matchedQuota = findMatchingQuota(
        quotas,
        current.activeModelId || current.activeModelLabel,
      );
      const exceededBudget = findExceededBudgetForThread(
        budgets,
        current.threadId,
        current.activeModelId || current.activeModelLabel,
      );

      const decision = shouldTriggerPreFlight({
        activeProvider: current.activeProvider,
        previousProvider: prevProvider,
        estimatedThreadTokens: threadDom.estimatedTokens,
        coldCache,
        selectedModelInCooldown: Boolean(matchedQuota?.inCooldown),
        budgetExceeded: Boolean(exceededBudget),
        manualTrigger: false,
      });

      if (!decision.trigger) {
        lastSendTimeByThreadRef.current[current.threadId] = Date.now();
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }
      const exceededNotice =
        decision.reason === "budget-exceeded" && exceededBudget
          ? `${formatBudgetExceededNotice(exceededBudget)}. Elige un nuevo tope o cambia de modelo.`
          : null;
      void openPreFlight(false, exceededNotice);
    };

    const onClickCapture = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const sendBtn = target?.closest(SEND_BUTTON_SELECTOR);
      if (sendBtn) {
        maybeInterceptSend(event);
      }
    };

    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      if (modalOpen) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(EDITOR_SELECTOR)) {
        maybeInterceptSend(event);
      }
    };

    document.addEventListener("click", onClickCapture, true);
    document.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      document.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [budgets, modalOpen, openPreFlight, quotas]);

  const handleConfirm = useCallback(
    async (payload: PreFlightConfirmPayload) => {
      if (confirmInFlightRef.current) return;
      confirmInFlightRef.current = true;
      try {
        const current = readComposerDomState(catalogModelsRef.current);
        if (!isOpenCodeProvider(current.activeProvider)) {
          // HARD RULE: Never interfere if the active thread switched to Antigravity
          setModalOpen(false);
          return;
        }

        const originThreadId = current.threadId;
        const isStillSameOpenCodeThread = (): boolean => {
          const latest = readComposerDomState(catalogModelsRef.current);
          return (
            isOpenCodeProvider(latest.activeProvider) &&
            latest.threadId === originThreadId
          );
        };

        setActiveCap(payload.capPercent);
        setBudgetExceededSubtitle(null);
        setModalOpen(false);

        const clickSendBypassed = (btn: HTMLButtonElement) => {
          bypassNextSendRef.current = true;
          try {
            btn.click();
          } finally {
            bypassNextSendRef.current = false;
          }
        };

        // REAL "Hilo limpio →" flow: build local compact handoff -> open a brand-new thread in this project ->
        // select chosen OpenCode model -> verify OpenCode isolation -> paste compact handoff & send.
        if (payload.cleanThread) {
          let transferPrompt = pendingPromptRef.current;
          let compactK = 0;
          let savingsPct = 0;
          const threadTitle =
            document
              .querySelector("[data-thread-title-chevron]")
              ?.closest("button")
              ?.querySelector("h2")
              ?.textContent?.trim() || undefined;
          showOverlayToast("Resumiendo hilo para traspaso limpio…", 25_000);
          try {
            const cleanResp = await requestCleanThread({
              prompt: pendingPromptRef.current,
              messages: pendingMessagesRef.current,
              targetModelId: payload.model.id,
              threadTitle,
            });
            transferPrompt = cleanResp.transferPrompt;
            compactK = Math.round((cleanResp.compactTokens / 1000) * 10) / 10;
            savingsPct = cleanResp.savingsPct;
          } catch {
            showOverlayToast("No se pudo compactar el historial con el motor local");
            return;
          }

          if (!isStillSameOpenCodeThread()) {
            return;
          }

          const navResult = await openNewCleanThreadInCurrentProject();
          if (!navResult.opened) {
            const copied = await copyTextToClipboard(transferPrompt);
            showOverlayToast(
              copied
                ? "Resumen copiado · abre un hilo nuevo y pega (Ctrl+V)"
                : "Abre un hilo nuevo en T3 Code para usar el resumen limpio",
            );
            return;
          }

          // Wait briefly for the new thread's model picker trigger to mount before switching model
          const pickerDeadline = Date.now() + 2500;
          while (
            Date.now() < pickerDeadline &&
            !document.querySelector<HTMLElement>(MODEL_TRIGGER_SELECTOR)
          ) {
            await sleepFrame(40);
          }

          // We are now inside the brand-new clean thread in this project:
          // switch it explicitly to the chosen OpenCode model (never Antigravity).
          const switchInClean = await selectOpenCodeModelInT3Picker(payload.model);
          const cleanDomState = readComposerDomState(catalogModelsRef.current);
          if (!switchInClean.switched || !isOpenCodeProvider(cleanDomState.activeProvider)) {
            const copied = await copyTextToClipboard(transferPrompt);
            showOverlayToast(
              copied
                ? `No se pudo fijar ${payload.model.displayName}; resumen copiado (Ctrl+V)`
                : `Selecciona ${payload.model.displayName} en el nuevo hilo antes de enviar`,
            );
            return;
          }

          applyOpenCodeModelSelection(cleanDomState.threadId, payload.model);
          setComposer(cleanDomState);

          try {
            await registerBudget({
              threadId: cleanDomState.threadId,
              modelId: payload.model.id,
              capPercent: payload.capPercent,
              cleanThread: true,
            });
            void fetchBudgets().then(setBudgets).catch(() => {});
          } catch {
            if (payload.capPercent !== 0) {
              showOverlayToast("Aviso: no se pudo fijar el tope con el motor local", 4000);
            }
          }

          // Antigravity isolation guard BEFORE pasting into the composer editor
          if (!isOpenCodeProvider(readComposerDomState(catalogModelsRef.current).activeProvider)) {
            return;
          }

          const pasted = replaceEditorText(transferPrompt);
          // Wait briefly for Tiptap/ProseMirror async onUpdate to enable the Send button
          let sendBtn: HTMLButtonElement | null = null;
          const enableDeadline = Date.now() + 260;
          while (Date.now() < enableDeadline) {
            await sleepFrame(20);
            sendBtn = document.querySelector<HTMLButtonElement>(SEND_BUTTON_SELECTOR);
            if (sendBtn && !sendBtn.disabled) break;
          }

          // Final Antigravity isolation guard right before clicking Send in the new thread
          const finalState = readComposerDomState(catalogModelsRef.current);
          if (!isOpenCodeProvider(finalState.activeProvider)) {
            return;
          }

          previousProviderByThreadRef.current[finalState.threadId] = "opencode";
          lastSendTimeByThreadRef.current[finalState.threadId] = Date.now();

          if (pasted && sendBtn && !sendBtn.disabled) {
            clickSendBypassed(sendBtn);
            showOverlayToast(
              savingsPct > 0
                ? `Hilo limpio creado · ~${compactK}k tok (−${savingsPct}%)`
                : "Hilo limpio creado y enviado",
            );
          } else {
            const copied = await copyTextToClipboard(transferPrompt);
            showOverlayToast(
              copied
                ? "Hilo nuevo abierto · pega el resumen (Ctrl+V) y envía"
                : "Hilo nuevo abierto con tu modelo de OpenCode",
            );
          }
          return;
        }

        // Standard flow (same thread):
        // 1. Actually switch T3 Code's native model picker in memory (preserving native effort untouched)
        const switchResult = await selectOpenCodeModelInT3Picker(payload.model);
        if (!isStillSameOpenCodeThread()) {
          return;
        }

        if (!switchResult.switched) {
          showOverlayToast(
            `No se encontró ${payload.model.displayName} en el selector de OpenCode de T3 Code`,
          );
          return;
        }

        applyOpenCodeModelSelection(originThreadId, payload.model);
        setComposer(readComposerDomState(catalogModelsRef.current));

        // 2. Register active task budget with the local daemon for the OpenCode plugin
        try {
          await registerBudget({
            threadId: originThreadId,
            modelId: payload.model.id,
            capPercent: payload.capPercent,
            cleanThread: false,
          });
          void fetchBudgets().then(setBudgets).catch(() => {});
        } catch {
          if (payload.capPercent !== 0) {
            showOverlayToast("Aviso: no se pudo fijar el tope con el motor local", 4000);
          }
        }

        // Final Antigravity isolation re-check right before touching the Send button
        if (!isStillSameOpenCodeThread()) {
          return;
        }

        previousProviderByThreadRef.current[originThreadId] = "opencode";
        lastSendTimeByThreadRef.current[originThreadId] = Date.now();

        // 3. Re-dispatch send only if there is sendable content; otherwise leave the new model selected cleanly
        const promptNow = extractEditorText();
        const hasImgs = estimateThreadFromDom().hasImages;
        const sendBtn = document.querySelector<HTMLButtonElement>(SEND_BUTTON_SELECTOR);
        if (sendBtn && !sendBtn.disabled && (promptNow.length > 0 || hasImgs)) {
          clickSendBypassed(sendBtn);
        } else if (!switchResult.alreadySelected) {
          const capLabel =
            payload.capPercent === 0 ? "Libre" : `tope ${formatTaskCapLabel(payload.capPercent)}`;
          showOverlayToast(`Modelo cambiado a ${payload.model.displayName} · ${capLabel}`);
        }
      } finally {
        confirmInFlightRef.current = false;
      }
    },
    [fetchBudgets, registerBudget, requestCleanThread, showOverlayToast],
  );

  const handleOpenConfig = useCallback(async () => {
    if (daemonError) {
      // When daemon was offline, the primary CTA retries connecting instead of hitting a dead endpoint
      void openPreFlight(true);
      return;
    }
    try {
      const resp = await openConfig();
      if (resp.opened) {
        showOverlayToast(`Abriendo ${resp.path ?? "opencode.jsonc"}…`, 3500);
        setModalOpen(false);
        return;
      }
      const pathText = resp.path ?? "~/.config/opencode/opencode.jsonc";
      const copied = await copyTextToClipboard(pathText);
      showOverlayToast(
        copied
          ? `No se pudo abrir el editor · ruta copiada: ${pathText}`
          : resp.error || `Abre manualmente: ${pathText}`,
        5000,
      );
    } catch {
      const fallbackPath = "~/.config/opencode/opencode.jsonc";
      const copied = await copyTextToClipboard(fallbackPath);
      showOverlayToast(
        copied
          ? `Motor local sin respuesta · ruta copiada: ${fallbackPath}`
          : `Abre manualmente: ${fallbackPath}`,
        5000,
      );
    }
  }, [daemonError, openConfig, openPreFlight, showOverlayToast]);

  const pillNode =
    pillSlot && isOpenCodeProvider(composer.activeProvider)
      ? createPortal(
          <OpenCodeQuotaPill
            activeProvider={composer.activeProvider}
            pct={activeQuota?.remainingPct ?? 0}
            hasRealQuota={activeQuota?.hasRealQuota === true}
            estimatedExhausted={activeQuota?.estimatedExhausted === true}
            windowTokensUsed={activeQuota?.windowTokensUsed ?? 0}
            inCooldown={Boolean(activeQuota?.inCooldown)}
            cooldownMinutesRemaining={activeQuota?.cooldownMinutesRemaining}
            modelLabel={composer.activeModelLabel}
            capPercent={activeCap}
            onClick={() => void openPreFlight(true)}
          />,
          pillSlot,
        )
      : null;

  const fallbackContext: ContextAnalysis | undefined = modalData?.context;
  const resolvedSubtitle =
    daemonError ??
    (modalState === "normal" && budgetExceededSubtitle ? budgetExceededSubtitle : modalData?.subtitle);

  return (
    <>
      {pillNode}
      <OpenCodePreFlightModal
        open={modalOpen}
        state={modalState}
        title={daemonError ? "Motor local no conectado" : modalData?.title}
        subtitle={resolvedSubtitle}
        models={modalData?.models ?? []}
        selectedIndex={modalData?.selectedIndex}
        defaultCap={activeCap}
        context={fallbackContext}
        cleanThreadActive={cleanThreadActive}
        onToggleCleanThread={setCleanThreadActive}
        onConfirm={(payload) => void handleConfirm(payload)}
        onCancel={() => {
          evalGenRef.current += 1;
          setModalOpen(false);
        }}
        onOpenConfig={() => void handleOpenConfig()}
        emptyActionLabel={daemonError ? "Reintentar" : "Abrir archivo"}
      />
      {toastText && (
        <div className="ocpf-overlay-toast" role="status" aria-live="polite">
          {toastText}
        </div>
      )}
    </>
  );
}

declare global {
  interface Window {
    __OPENCODE_PREFLIGHT_OVERLAY_MOUNTED__?: boolean;
  }
}

export function mountT3DesktopOverlay(): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  if (window.__OPENCODE_PREFLIGHT_OVERLAY_MOUNTED__) {
    return () => {};
  }
  window.__OPENCODE_PREFLIGHT_OVERLAY_MOUNTED__ = true;

  const mountEl = document.createElement("div");
  mountEl.id = "opencode-preflight-overlay-root";
  document.body.appendChild(mountEl);

  const root: Root = createRoot(mountEl);
  root.render(<T3DesktopOverlayHost />);

  return () => {
    root.unmount();
    mountEl.remove();
    window.__OPENCODE_PREFLIGHT_OVERLAY_MOUNTED__ = false;
  };
}
