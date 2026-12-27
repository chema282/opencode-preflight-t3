// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenCodePreFlightModal,
  selectOpenCodeModelInT3Picker,
  T3DesktopOverlayHost,
} from "@opencode-preflight/t3-frontend";
import type { PreFlightResponse, RankedModelCandidate } from "@opencode-preflight/shared";

const CATALOG = [
  {
    id: "opencode/deepseek-v4.1-flash-free",
    providerId: "opencode",
    modelId: "deepseek-v4.1-flash-free",
    displayName: "DeepSeek V4.1 Flash",
    isFree: true,
    contextWindow: 200_000,
    contextWindowK: 200,
    supportsVision: true,
    supportsTools: true,
    supportsReasoning: true,
    source: "opencode-cli",
  },
  {
    id: "opencode/muse-ember-1.1-free",
    providerId: "opencode",
    modelId: "muse-ember-1.1-free",
    displayName: "Muse Ember 1.1",
    isFree: true,
    contextWindow: 1_000_000,
    contextWindowK: 1000,
    supportsVision: true,
    supportsTools: true,
    supportsReasoning: true,
    source: "opencode-cli",
  },
];

const RANKED_MODELS: RankedModelCandidate[] = [
  {
    id: "opencode/deepseek-v4.1-flash-free",
    providerId: "opencode",
    modelId: "deepseek-v4.1-flash-free",
    displayName: "DeepSeek V4.1 Flash",
    recommended: true,
    why: "Tu opción más fiable · 1.6 s",
    hasRealQuota: false,
    pct: 0,
    windowTokensUsed: 4_200_000,
    disabled: false,
    maxK: 200,
    supportsVision: true,
    inCooldown: false,
    unranked: false,
    score: 88,
  },
  {
    id: "opencode/muse-ember-1.1-free",
    providerId: "opencode",
    modelId: "muse-ember-1.1-free",
    displayName: "Muse Ember 1.1",
    recommended: false,
    why: "1M contexto para hilos largos",
    hasRealQuota: false,
    pct: 0,
    windowTokensUsed: 0,
    disabled: false,
    maxK: 1000,
    supportsVision: true,
    inCooldown: false,
    unranked: false,
    score: 84,
  },
];

function buildT3Dom(options: {
  modelLabel: string;
  editorText?: string;
  withNewThreadBtn?: boolean;
  withHeavyFiber?: boolean;
}) {
  const host = document.createElement("div");
  host.id = "t3-mock-root";

  if (options.withNewThreadBtn !== false) {
    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.setAttribute("aria-label", "New thread in Pop Up Open Code");
    newBtn.textContent = "Pop Up Open Code";
    newBtn.addEventListener("click", () => {
      window.history.pushState({}, "", "/thread/clean-thread-2");
      const tl = host.querySelector('[data-timeline-root="true"]');
      if (tl) tl.remove();
      const ed = host.querySelector<HTMLElement>('.ProseMirror[contenteditable="true"]');
      if (ed) ed.textContent = "";
    });
    host.appendChild(newBtn);
  }

  if (options.withHeavyFiber) {
    const tl = document.createElement("div");
    tl.setAttribute("data-timeline-root", "true");
    (tl as unknown as Record<string, unknown>).__reactFiber$e2e = {
      memoizedProps: {
        conversationRows: [
          { kind: "message", message: { role: "user", text: "Objetivo inicial del proyecto" } },
          { kind: "message", message: { role: "assistant", text: "Detalle extenso ".repeat(11_500) } },
        ],
        workRows: [
          { kind: "work", entry: { detail: "Output ".repeat(4_000) } },
        ],
      },
      return: null,
    };
    host.appendChild(tl);
  }

  const form = document.createElement("form");
  form.setAttribute("data-chat-composer-form", "true");

  const editor = document.createElement("div");
  editor.className = "ProseMirror";
  editor.setAttribute("contenteditable", "true");
  editor.textContent = options.editorText ?? "Resume todo este hilo";
  form.appendChild(editor);

  const controls = document.createElement("div");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.setAttribute("data-chat-provider-model-picker", "true");
  const label = document.createElement("span");
  label.setAttribute("data-chat-provider-model-picker-label", "true");
  label.textContent = options.modelLabel;
  trigger.appendChild(label);
  controls.appendChild(trigger);

  const sendBtn = document.createElement("button");
  sendBtn.type = "submit";
  sendBtn.textContent = "Send";
  controls.appendChild(sendBtn);

  form.appendChild(controls);
  host.appendChild(form);
  document.body.appendChild(host);

  return { host, form, editor, trigger, label, sendBtn };
}

describe("T3DesktopOverlayHost end-to-end flows", () => {
  let fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];
  let clipboardText = "";

  beforeEach(() => {
    fetchCalls = [];
    clipboardText = "";
    window.history.pushState({}, "", "/thread/heavy-thread-1");
    localStorage.clear();

    // Mock WebSocket cleanly so jsdom never tries connecting to localhost
    vi.stubGlobal(
      "WebSocket",
      class MockWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        close() {}
        send() {}
      },
    );

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          clipboardText = text;
        }),
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });

        if (url.endsWith("/api/catalog")) {
          return new Response(JSON.stringify({ models: CATALOG }), { status: 200 });
        }
        if (url.endsWith("/api/quotas")) {
          return new Response(
            JSON.stringify({
              quotas: {
                "opencode/deepseek-v4.1-flash-free": {
                  modelId: "opencode/deepseek-v4.1-flash-free",
                  providerId: "opencode",
                  hasRealQuota: false,
                  remainingPct: 0,
                  windowTokensUsed: 4_200_000,
                  estimatedCeilingTokens: 750_000,
                  calibratedFrom429: false,
                  rateLimitHits: 0,
                  inCooldown: false,
                  sampleCount: 100,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/budgets") && method === "GET") {
          return new Response(JSON.stringify({ budgets: [] }), { status: 200 });
        }
        if (url.endsWith("/api/preflight")) {
          const resp: PreFlightResponse = {
            state: "cargado",
            shouldIntercept: true,
            triggerReason: "heavy-thread",
            title: "Este hilo pesa mucho",
            subtitle: "49k tokens, caché fría.",
            category: "general",
            context: {
              estimatedTokens: 49_000,
              estimatedTokensK: 49,
              coldCache: true,
              coldCacheReason: "idle-timeout",
              estimatedQuotaImpactPct: 6,
              isHeavyThread: true,
              cleanThreadTokens: 1_200,
              cleanThreadTokensK: 1.2,
              savingsPct: 97,
            },
            models: RANKED_MODELS,
            selectedIndex: 0,
            catalogHash: "h1",
            benchmarkRefreshing: false,
            generatedAt: Date.now(),
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (url.endsWith("/api/clean-thread")) {
          return new Response(
            JSON.stringify({
              transferPrompt: "## Contexto transferido (Hilo limpio)\n\nResumen compacto\n\n## Tarea actual\nResume todo este hilo",
              summaryText: "Resumen compacto",
              originalTokens: 49_000,
              compactTokens: 1_200,
              compactTokensK: 1.2,
              savingsPct: 97,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/budgets") && method === "POST") {
          return new Response(
            JSON.stringify({
              budget: {
                id: "b-new",
                threadId: "clean-thread-2",
                modelId: "opencode/deepseek-v4.1-flash-free",
                capPercent: 25,
                maxTokens: 250_000,
                maxSteps: 20,
                tokensUsed: 0,
                stepsUsed: 0,
                status: "active",
                createdAt: Date.now(),
                updatedAt: Date.now(),
                expiresAt: Date.now() + 3600_000,
              },
            }),
            { status: 201 },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    document.getElementById("t3-mock-root")?.remove();
    document.querySelectorAll("[data-ocpf-pill-slot]").forEach((el) => el.remove());
    vi.unstubAllGlobals();
  });

  it("stays 100% invisible and does NOT intercept Antigravity or unknown models (fail closed)", async () => {
    // Seed a stale OpenCode draft hint to prove unknown live label fails closed
    localStorage.setItem(
      "t3code:composer-drafts:v1",
      JSON.stringify({ "heavy-thread-1": { provider: "opencode", modelId: "opencode/deepseek-v4.1-flash-free" } }),
    );
    const { sendBtn } = buildT3Dom({ modelLabel: "Mystery Cloud Model X" });
    let submitted = false;
    sendBtn.addEventListener("click", (e) => {
      e.preventDefault();
      submitted = true;
    });

    render(<T3DesktopOverlayHost />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.querySelector("[data-ocpf-pill-slot]")).toBeNull();
    fireEvent.click(sendBtn);
    expect(submitted).toBe(true);
    expect(screen.queryByTestId("opencode-preflight-modal")).toBeNull();
  });

  it("stays 100% invisible and does NOT overlap with Claude, Codex/OpenAI, Antigravity, or any non-OpenCode fiber driverKind", async () => {
    // Even with a stale OpenCode draft hint in localStorage, non-OpenCode agents must never mount a pill or intercept
    localStorage.setItem(
      "t3code:composer-drafts:v1",
      JSON.stringify({ "heavy-thread-1": { provider: "opencode", modelId: "opencode/deepseek-v4.1-flash-free" } }),
    );

    const cases: Array<{ label: string; fiberDriverKind?: string }> = [
      { label: "Claude Sonnet 4.6 High" },
      { label: "Claude Opus 4.7 Free" },
      { label: "GPT-5.4 Codex High" },
      { label: "Gemini Neon High" },
      // Colliding model name running under a non-OpenCode driverKind in T3 Code
      { label: "DeepSeek V4.1 Flash Free", fiberDriverKind: "claude" },
      { label: "DeepSeek V4.1 Flash Free", fiberDriverKind: "codex" },
    ];

    for (const c of cases) {
      cleanup();
      document.getElementById("t3-mock-root")?.remove();
      document.querySelectorAll("[data-ocpf-pill-slot]").forEach((el) => el.remove());

      const { sendBtn, trigger } = buildT3Dom({ modelLabel: c.label, withHeavyFiber: true });
      if (c.fiberDriverKind) {
        const iconSpan = document.createElement("span");
        iconSpan.setAttribute("data-chat-provider-model-picker-icon", "true");
        (iconSpan as unknown as Record<string, unknown>).__reactFiber$test = {
          child: { memoizedProps: { driverKind: c.fiberDriverKind } },
        };
        trigger.prepend(iconSpan);
      }

      let submitted = false;
      sendBtn.addEventListener("click", (e) => {
        e.preventDefault();
        submitted = true;
      });

      render(<T3DesktopOverlayHost />);
      await act(async () => {
        await Promise.resolve();
      });

      expect(document.querySelector("[data-ocpf-pill-slot]")).toBeNull();
      fireEvent.click(sendBtn);
      expect(submitted).toBe(true);
      expect(screen.queryByTestId("opencode-preflight-modal")).toBeNull();
    }
  });

  it("intercepts heavy virtualized OpenCode thread, forwards coldCache=true, and runs full 'Hilo limpio →' flow", async () => {
    const { sendBtn, editor } = buildT3Dom({
      modelLabel: "DeepSeek V4.1 Flash 1214 Free High",
      withHeavyFiber: true,
      withNewThreadBtn: true,
    });
    const sentPayloads: string[] = [];
    sendBtn.addEventListener("click", (e) => {
      e.preventDefault();
      sentPayloads.push(editor.textContent ?? "");
    });

    // Make document.execCommand('insertText') update editor cleanly in jsdom
    document.execCommand = vi.fn((cmd: string, _show?: boolean, val?: string) => {
      if (cmd === "insertText" && typeof val === "string") {
        editor.textContent = val;
        return true;
      }
      return true;
    });

    render(<T3DesktopOverlayHost />);

    await waitFor(() => {
      expect(document.querySelector("[data-ocpf-pill-slot]")).not.toBeNull();
    });

    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByTestId("preflight-title")).toHaveTextContent("Este hilo pesa mucho");
    });

    // Verify coldCache & real fiber-derived tokens reached /api/preflight
    const pfCall = fetchCalls.find((c) => c.url.endsWith("/api/preflight"));
    expect(pfCall).toBeDefined();
    const pfBody = pfCall!.body as { coldCache?: boolean; estimatedThreadTokens?: number };
    expect(pfBody.coldCache).toBe(true);
    expect(pfBody.estimatedThreadTokens).toBeGreaterThan(40_000);

    // Toggle "Hilo limpio →" and confirm
    fireEvent.click(screen.getByTestId("preflight-clean-toggle"));
    expect(screen.getByTestId("preflight-context-banner")).toHaveTextContent("Hilo limpio · ~1.2k tokens (−97%)");

    fireEvent.click(screen.getByTestId("preflight-send"));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/thread/clean-thread-2");
      expect(sentPayloads.length).toBeGreaterThanOrEqual(1);
    });

    expect(sentPayloads[sentPayloads.length - 1]).toContain("Contexto transferido (Hilo limpio)");
    const budgetPost = fetchCalls.find((c) => c.url.endsWith("/api/budgets") && c.method === "POST");
    expect(budgetPost).toBeDefined();
    expect((budgetPost!.body as { threadId?: string }).threadId).toBe("clean-thread-2");
  });

  it("falls back cleanly to clipboard when no 'New thread in ...' button exists (e.g. No project)", async () => {
    const { sendBtn } = buildT3Dom({
      modelLabel: "DeepSeek V4.1 Flash 1214 Free High",
      withHeavyFiber: true,
      withNewThreadBtn: false,
    });

    render(<T3DesktopOverlayHost />);
    await waitFor(() => {
      expect(document.querySelector("[data-ocpf-pill-slot]")).not.toBeNull();
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(screen.getByTestId("preflight-clean-toggle")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("preflight-clean-toggle"));
    fireEvent.click(screen.getByTestId("preflight-send"));

    await waitFor(() => {
      expect(clipboardText).toContain("Contexto transferido (Hilo limpio)");
    });
  });

  it("finds OpenCode sidebar tab even when instanceId does not contain 'opencode'", async () => {
    const { trigger } = buildT3Dom({ modelLabel: "Big Pickle" });
    let tabClicked = false;
    let picked = false;

    trigger.addEventListener("click", () => {
      const picker = document.createElement("div");
      picker.setAttribute("data-model-picker-content", "true");
      const sidebar = document.createElement("div");
      sidebar.setAttribute("data-model-picker-sidebar", "true");
      const item = document.createElement("div");
      item.setAttribute("data-model-picker-provider", "custom-instance-42");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "OpenCode";
      btn.addEventListener("click", () => {
        tabClicked = true;
      });
      item.appendChild(btn);
      sidebar.appendChild(item);
      picker.appendChild(sidebar);

      const opt = document.createElement("div");
      opt.setAttribute("role", "option");
      opt.textContent = "DeepSeek V4.1 Flash";
      opt.addEventListener("click", () => {
        picked = true;
      });
      picker.appendChild(opt);
      document.body.appendChild(picker);
    });

    const result = await selectOpenCodeModelInT3Picker(RANKED_MODELS[0]!);
    expect(tabClicked).toBe(true);
    expect(picked).toBe(true);
    expect(result.switched).toBe(true);
    document.querySelector("[data-model-picker-content]")?.remove();
  });

  it("does NOT display invented 68k / 2.8k / 96% fallbacks when context is missing", () => {
    render(
      <OpenCodePreFlightModal
        open
        state="cargado"
        models={RANKED_MODELS}
        defaultCap={25}
        onCapChange={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const banner = screen.getByTestId("preflight-context-banner");
    expect(banner.textContent).not.toContain("68k");
    fireEvent.click(screen.getByTestId("preflight-clean-toggle"));
    expect(banner.textContent).not.toContain("2.8k");
    expect(banner.textContent).not.toContain("96%");
  });
});
