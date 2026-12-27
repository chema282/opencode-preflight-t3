// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  estimateThreadFromDom,
  OpenCodePreFlightModal,
  OpenCodeQuotaPill,
  openNewCleanThreadInCurrentProject,
  QuotaRing,
  resolveActiveCapForThread,
  selectOpenCodeModelInT3Picker,
  shouldAnnounceExceededBudget,
  shouldTriggerPreFlight,
} from "@opencode-preflight/t3-frontend";
import type {
  PreFlightResponse,
  RankedModelCandidate,
} from "@opencode-preflight/shared";

afterEach(() => {
  cleanup();
});

const SAMPLE_MODELS: RankedModelCandidate[] = [
  {
    id: "opencode/deepseek-v4.1-flash-free",
    providerId: "opencode",
    modelId: "deepseek-v4.1-flash-free",
    displayName: "DeepSeek V4.1 Flash",
    recommended: true,
    why: "Top SWE-bench libre · ideal para refactor C++",
    pct: 62,
    disabled: false,
    maxK: 128,
    supportsVision: false,
    inCooldown: false,
    unranked: false,
    score: 92,
  },
  {
    id: "nvidia/z-ai/glm-5.3-flash",
    providerId: "nvidia",
    modelId: "z-ai/glm-5.3-flash",
    displayName: "GLM-5.3-Flash",
    recommended: false,
    why: "Alto benchmark coding · cuota casi libre",
    pct: 89,
    disabled: false,
    maxK: 128,
    supportsVision: false,
    inCooldown: false,
    unranked: false,
    score: 85,
  },
  {
    id: "opencode/flint-v1.1-free",
    providerId: "opencode",
    modelId: "flint-v1.1-free",
    displayName: "Flint 1.1 Free",
    recommended: false,
    why: "Solo 64k de contexto · el hilo no cabe",
    pct: 14,
    disabled: false,
    maxK: 64,
    supportsVision: false,
    inCooldown: false,
    unranked: false,
    score: 70,
  },
  {
    id: "opencode/nemotron-3.5-super-vl-free",
    providerId: "opencode",
    modelId: "nemotron-3.5-super-vl-free",
    displayName: "Nemotron 3.5 Super VL",
    recommended: false,
    why: "Soporte de visión para capturas",
    pct: 78,
    disabled: false,
    maxK: 128,
    supportsVision: true,
    inCooldown: false,
    unranked: false,
    score: 68,
  },
];

function makeResponse(overrides: Partial<PreFlightResponse> = {}): PreFlightResponse {
  return {
    state: "normal",
    shouldIntercept: true,
    triggerReason: "provider-switch",
    title: "Enviar con OpenCode",
    subtitle: "DeepSeek encaja mejor con este prompt.",
    category: "coding_refactor",
    context: {
      estimatedTokens: 8_000,
      estimatedTokensK: 8,
      coldCache: true,
      coldCacheReason: "provider-switch",
      estimatedQuotaImpactPct: 4,
      isHeavyThread: false,
      cleanThreadTokens: 2_200,
      cleanThreadTokensK: 2.2,
      savingsPct: 73,
    },
    models: SAMPLE_MODELS,
    selectedIndex: 0,
    catalogHash: "h1",
    benchmarkRefreshing: false,
    generatedAt: Date.now(),
    ...overrides,
  };
}

describe("Pre-Flight UI (@opencode-preflight/t3-frontend)", () => {
  describe("shouldTriggerPreFlight", () => {
    it("never triggers when activeProvider is antigravity", () => {
      expect(
        shouldTriggerPreFlight({
          activeProvider: "antigravity",
          previousProvider: "antigravity",
          estimatedThreadTokens: 80_000,
          coldCache: true,
          selectedModelInCooldown: false,
          manualTrigger: false,
        }).trigger,
      ).toBe(false);
    });

    it("skips interception for light warm thread already on OpenCode", () => {
      expect(
        shouldTriggerPreFlight({
          activeProvider: "opencode",
          previousProvider: "opencode",
          estimatedThreadTokens: 4_000,
          coldCache: false,
          selectedModelInCooldown: false,
        }).trigger,
      ).toBe(false);
    });

    it("triggers on provider switch, heavy thread, 429 cooldown, and manual click", () => {
      expect(
        shouldTriggerPreFlight({
          activeProvider: "opencode",
          previousProvider: "antigravity",
          estimatedThreadTokens: 2_000,
          coldCache: true,
          selectedModelInCooldown: false,
        }),
      ).toEqual({ trigger: true, reason: "provider-switch" });
      expect(
        shouldTriggerPreFlight({
          activeProvider: "opencode",
          previousProvider: "opencode",
          estimatedThreadTokens: 55_000,
          coldCache: true,
          selectedModelInCooldown: false,
        }),
      ).toEqual({ trigger: true, reason: "heavy-thread" });
      expect(
        shouldTriggerPreFlight({
          activeProvider: "opencode",
          previousProvider: "opencode",
          estimatedThreadTokens: 2_000,
          coldCache: false,
          selectedModelInCooldown: true,
        }),
      ).toEqual({ trigger: true, reason: "model-429" });
      expect(
        shouldTriggerPreFlight({
          activeProvider: "opencode",
          estimatedThreadTokens: 2_000,
          coldCache: false,
          selectedModelInCooldown: false,
          manualTrigger: true,
        }),
      ).toEqual({ trigger: true, reason: "manual" });
    });
  });

  describe("QuotaRing", () => {
    it("uses #a8c7fa when pct > 15, coral #f28b82 when pct <= 15, and coral countdown in 429 cooldown", () => {
      const { container: high } = render(<QuotaRing pct={62} />);
      const highArc = high.querySelectorAll("circle")[1];
      expect(highArc?.getAttribute("stroke")).toBe("#a8c7fa");

      const { container: border } = render(<QuotaRing pct={15} />);
      const borderArc = border.querySelectorAll("circle")[1];
      expect(borderArc?.getAttribute("stroke")).toBe("#f28b82");

      const { container: low } = render(<QuotaRing pct={14} />);
      const lowArc = low.querySelectorAll("circle")[1];
      expect(lowArc?.getAttribute("stroke")).toBe("#f28b82");

      const { container: zero } = render(<QuotaRing pct={0} />);
      const zeroArc = zero.querySelectorAll("circle")[1];
      expect(zeroArc?.getAttribute("stroke")).toBe("#f28b82");

      const { container: cd } = render(<QuotaRing pct={0} cooldownMinutes={42} />);
      const cdArc = cd.querySelectorAll("circle")[1];
      expect(cdArc?.getAttribute("stroke")).toBe("#f28b82");
      expect(cd.textContent).toContain("42m");
    });
  });

  describe("OpenCodeQuotaPill", () => {
    it("renders completely empty DOM when activeProvider is antigravity (100% isolation)", () => {
      const { container } = render(
        <OpenCodeQuotaPill
          activeProvider="antigravity"
          modelLabel="Neon High"
          pct={62}
          capPercent={25}
          onClick={vi.fn()}
        />,
      );
      expect(container.innerHTML).toBe("");
    });

    it("renders clean 24h token count with no fake % ring on free models and handles click", () => {
      const onClick = vi.fn();
      const { container, rerender } = render(
        <OpenCodeQuotaPill
          activeProvider="opencode"
          modelLabel="DeepSeek V4.1 Flash"
          pct={29}
          windowTokensUsed={2_811_595}
          capPercent={25}
          onClick={onClick}
        />,
      );

      expect(container.querySelector("svg")).toBeNull();
      const pill = screen.getByTestId("opencode-quota-pill");
      expect(pill.textContent).toContain("DeepSeek · 2.8M");
      expect(pill.textContent).toContain("tope 250k");
      expect(pill.textContent).not.toContain("%");

      fireEvent.click(pill);
      expect(onClick).toHaveBeenCalledTimes(1);

      rerender(
        <OpenCodeQuotaPill
          activeProvider="opencode"
          modelLabel="DeepSeek V4.1 Flash"
          pct={0}
          inCooldown
          cooldownMinutesRemaining={42}
          capPercent={25}
          onClick={onClick}
        />,
      );
      const lowSvg = container.querySelector("svg");
      expect(lowSvg).toBeInTheDocument();
      expect(lowSvg?.getAttribute("width")).toBe("18");
      expect(lowSvg?.getAttribute("height")).toBe("18");
      expect(lowSvg?.querySelectorAll("circle")[1]?.getAttribute("stroke")).toBe(
        "#f28b82",
      );
      expect(screen.getByTestId("opencode-quota-pill").textContent).toContain("pausa 42m");
    });

    it("renders 18x18 SVG ring with percentage only when hasRealQuota is true", () => {
      render(
        <OpenCodeQuotaPill
          activeProvider="opencode"
          modelLabel="DeepSeek V4.1 Flash"
          pct={28}
          hasRealQuota
          estimatedExhausted={false}
          capPercent={10}
          onClick={vi.fn()}
        />,
      );
      const pill = screen.getByTestId("opencode-quota-pill");
      expect(pill.textContent).toContain("DeepSeek · 28%");
      expect(pill.textContent).toContain("tope 100k");
      expect(screen.getByTestId("quota-ring-sm").getAttribute("data-pct")).toBe("28");
    });

    it("shows 'libre' cap label when capPercent is 0", () => {
      render(
        <OpenCodeQuotaPill
          activeProvider="opencode"
          modelLabel="Hy4 Flash"
          pct={71}
          windowTokensUsed={218_915}
          capPercent={0}
          onClick={vi.fn()}
        />,
      );
      const pill = screen.getByTestId("opencode-quota-pill");
      expect(pill.textContent).toContain("Hy4 · 219k");
      expect(pill.textContent).toContain("libre");
    });
  });

  describe("OpenCodePreFlightModal", () => {
    it("renders all 5 exact Spanish states from DISENO_DEFINITIVO.md", () => {
      const baseProps = {
        open: true,
        defaultCap: 25 as const,
        onCapChange: vi.fn(),
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
        onOpenConfig: vi.fn(),
      };

      const normal = makeResponse({ state: "normal", title: "Enviar con OpenCode" });
      const { rerender } = render(
        <OpenCodePreFlightModal
          {...baseProps}
          state={normal.state}
          title={normal.title}
          subtitle={normal.subtitle}
          models={normal.models}
          selectedIndex={normal.selectedIndex}
          context={normal.context}
        />,
      );
      expect(screen.getByText("Enviar con OpenCode")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Enviar" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Cancelar" })).toBeInTheDocument();

      const cargado = makeResponse({
        state: "cargado",
        title: "Este hilo pesa mucho",
        subtitle: "68k tokens, caché fría.",
        context: {
          estimatedTokens: 68_000,
          estimatedTokensK: 68,
          coldCache: true,
          coldCacheReason: "provider-switch",
          estimatedQuotaImpactPct: 30,
          isHeavyThread: true,
          cleanThreadTokens: 2_800,
          cleanThreadTokensK: 2.8,
          savingsPct: 96,
        },
      });
      rerender(
        <OpenCodePreFlightModal
          {...baseProps}
          state={cargado.state}
          title={cargado.title}
          subtitle={cargado.subtitle}
          models={cargado.models}
          selectedIndex={cargado.selectedIndex}
          context={cargado.context}
        />,
      );
      expect(screen.getByText("Este hilo pesa mucho")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Hilo limpio →" })).toBeInTheDocument();

      const e429 = makeResponse({
        state: "e429",
        title: "DeepSeek está en pausa",
        subtitle: "Límite gratuito · vuelve en 14 min.",
      });
      rerender(
        <OpenCodePreFlightModal
          {...baseProps}
          state={e429.state}
          title={e429.title}
          subtitle={e429.subtitle}
          models={e429.models}
          selectedIndex={e429.selectedIndex}
          context={e429.context}
        />,
      );
      expect(screen.getByText("DeepSeek está en pausa")).toBeInTheDocument();

      rerender(
        <OpenCodePreFlightModal
          {...baseProps}
          state="cargando"
          title="Consultando cuotas"
          subtitle="Leyendo opencode.db y benchmarks…"
          models={[]}
        />,
      );
      expect(screen.getByText("Consultando cuotas")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();

      rerender(
        <OpenCodePreFlightModal
          {...baseProps}
          state="vacio"
          title="Sin modelos gratuitos"
          subtitle="Activa al menos uno en opencode.jsonc."
          models={[]}
        />,
      );
      expect(screen.getByText("Sin modelos gratuitos")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cerrar" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Abrir archivo" })).toBeInTheDocument();
    });

    it("has NO duplicated effort selector and NO 'Opciones' dropdown", () => {
      const resp = makeResponse();
      render(
        <OpenCodePreFlightModal
          open
          state={resp.state}
          title={resp.title}
          subtitle={resp.subtitle}
          models={resp.models}
          defaultCap={25}
          onCapChange={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      expect(screen.queryByText(/esfuerzo/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/opciones/i)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /\blow\b|\bmedium\b|\bhigh\b/i })).not.toBeInTheDocument();
    });

    it("skips disabled 429 rows on ArrowDown/ArrowUp, submits on Enter, and cancels on Escape", () => {
      const onConfirm = vi.fn();
      const onCancel = vi.fn();

      const modelsWith429: RankedModelCandidate[] = [
        { ...SAMPLE_MODELS[1]!, recommended: true },
        {
          ...SAMPLE_MODELS[0]!,
          recommended: false,
          disabled: true,
          pct: 0,
          inCooldown: true,
          why: "En pausa (429) · vuelve en 14 min",
        },
        { ...SAMPLE_MODELS[2]!, recommended: false, pct: 94, maxK: 128 },
      ];

      render(
        <OpenCodePreFlightModal
          open
          state="e429"
          title="DeepSeek está en pausa"
          subtitle="Límite gratuito · vuelve en 14 min."
          models={modelsWith429}
          selectedIndex={0}
          defaultCap={25}
          onCapChange={vi.fn()}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );

      // ArrowDown must skip index 1 (disabled 429 DeepSeek) and land on index 2 (Flint)
      fireEvent.keyDown(document, { key: "ArrowDown" });
      fireEvent.keyDown(document, { key: "Enter" });
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onConfirm.mock.calls[0]?.[0]?.model?.id).toContain("flint-v1.1-free");

      // ArrowUp must skip disabled index 1 back to index 0 (GLM)
      fireEvent.keyDown(document, { key: "ArrowUp" });
      fireEvent.keyDown(document, { key: "Enter" });
      expect(onConfirm).toHaveBeenCalledTimes(2);
      expect(onConfirm.mock.calls[1]?.[0]?.model?.id).toContain("glm-5.3-flash");

      fireEvent.keyDown(document, { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("expands beyond 3 models with 'Ver más modelos' and collapses with 'Ver menos'", () => {
      const resp = makeResponse();
      render(
        <OpenCodePreFlightModal
          open
          state={resp.state}
          title={resp.title}
          subtitle={resp.subtitle}
          models={resp.models}
          defaultCap={25}
          onCapChange={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      expect(screen.queryByText("Nemotron 3.5 Super VL")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Ver más modelos" }));
      expect(screen.getByText("Nemotron 3.5 Super VL")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Ver menos" }));
      expect(screen.queryByText("Nemotron 3.5 Super VL")).not.toBeInTheDocument();
    });

    it("toggles 'Hilo limpio →' to clean banner and 'Deshacer', and shows overflow warning on small maxK model", () => {
      const resp = makeResponse({
        state: "cargado",
        title: "Este hilo pesa mucho",
        subtitle: "68k tokens, caché fría.",
        context: {
          estimatedTokens: 68_000,
          estimatedTokensK: 68,
          coldCache: true,
          coldCacheReason: "provider-switch",
          estimatedQuotaImpactPct: 30,
          isHeavyThread: true,
          cleanThreadTokens: 2_800,
          cleanThreadTokensK: 2.8,
          savingsPct: 96,
        },
      });
      render(
        <OpenCodePreFlightModal
          open
          state={resp.state}
          title={resp.title}
          subtitle={resp.subtitle}
          models={resp.models}
          context={resp.context}
          defaultCap={25}
          onCapChange={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      // Select Flint (maxK: 64 < 68) -> must show overflow danger warning
      fireEvent.click(screen.getByText("Flint 1.1 Free"));
      expect(screen.getByText(/El hilo \(68k\) excede Flint 1\.1 Free \(64k\)/i)).toBeInTheDocument();

      // Click "Hilo limpio →" -> clean banner + "Deshacer"
      fireEvent.click(screen.getByRole("button", { name: "Hilo limpio →" }));
      expect(screen.getByText(/Hilo limpio · ~2\.8k tokens/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Deshacer" })).toBeInTheDocument();

      // Revert with "Deshacer"
      fireEvent.click(screen.getByRole("button", { name: "Deshacer" }));
      expect(screen.getByRole("button", { name: "Hilo limpio →" })).toBeInTheDocument();
    });

    it("updates active cap via segmented buttons (10%, 25%, 50%, Libre)", () => {
      const onCapChange = vi.fn();
      const resp = makeResponse();
      render(
        <OpenCodePreFlightModal
          open
          state={resp.state}
          title={resp.title}
          subtitle={resp.subtitle}
          models={resp.models}
          defaultCap={25}
          onCapChange={onCapChange}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "100k" }));
      expect(onCapChange).toHaveBeenCalledWith(10);

      fireEvent.click(screen.getByRole("button", { name: "600k" }));
      expect(onCapChange).toHaveBeenCalledWith(50);

      fireEvent.click(screen.getByRole("button", { name: "Libre" }));
      expect(onCapChange).toHaveBeenCalledWith(0);
    });

    it("shows real 24h token usage with no ring for free models and coral countdown ring only on 429", () => {
      const modelsWithUsage: RankedModelCandidate[] = [
        { ...SAMPLE_MODELS[0]!, windowTokensUsed: 2_811_595, inCooldown: false, disabled: false },
        { ...SAMPLE_MODELS[1]!, windowTokensUsed: 218_915, inCooldown: false, disabled: false },
        {
          ...SAMPLE_MODELS[2]!,
          windowTokensUsed: 483_198,
          inCooldown: true,
          disabled: true,
          cooldownMinutesRemaining: 42,
        },
      ];
      render(
        <OpenCodePreFlightModal
          open
          state="e429"
          title="Flint está en pausa"
          subtitle="Límite gratuito · vuelve en 42 min."
          models={modelsWithUsage}
          defaultCap={25}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      const usageCells = screen.getAllByTestId("model-usage-24h");
      expect(usageCells).toHaveLength(2);
      expect(usageCells[0]?.textContent).toContain("2.8M");
      expect(usageCells[1]?.textContent).toContain("219k");

      const rings = screen.getAllByTestId("quota-ring");
      expect(rings).toHaveLength(1);
      expect(rings[0]?.getAttribute("data-color")).toBe("#f28b82");
      expect(rings[0]?.textContent).toContain("42m");
    });

    it("keeps '¿Por qué?' closed by default and toggles honest breakdown for the selected model", () => {
      const modelsWithDetails: RankedModelCandidate[] = SAMPLE_MODELS.map((m, i) => ({
        ...m,
        whyDetails: [
          i === 0
            ? "Historial local: 99% éxito (851 turnos) · 1.6 s TTFT."
            : "Sin historial local aún: clasificado por capacidades y referencias públicas.",
          `Capacidades: ${m.maxK}k contexto.`,
        ],
      }));
      const resp = makeResponse({ models: modelsWithDetails });
      render(
        <OpenCodePreFlightModal
          open
          state={resp.state}
          title={resp.title}
          subtitle={resp.subtitle}
          models={resp.models}
          defaultCap={25}
          onCapChange={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );

      // Closed by default — zero permanent clutter
      expect(screen.queryByTestId("preflight-why-panel")).not.toBeInTheDocument();
      const toggle = screen.getByTestId("preflight-why-toggle");
      expect(toggle).toHaveTextContent("¿Por qué?");

      fireEvent.click(toggle);
      const panel = screen.getByTestId("preflight-why-panel");
      expect(panel).toHaveTextContent("99% éxito (851 turnos)");
      expect(toggle).toHaveTextContent("Ocultar");

      // Switching row updates the breakdown live
      fireEvent.click(screen.getByText("GLM-5.3-Flash"));
      expect(screen.getByTestId("preflight-why-panel")).toHaveTextContent(
        "Sin historial local aún",
      );

      fireEvent.click(toggle);
      expect(screen.queryByTestId("preflight-why-panel")).not.toBeInTheDocument();
    });
  });

  describe("selectOpenCodeModelInT3Picker (native T3 Code model switch)", () => {
    it("opens T3 Code native picker silently, searches and clicks the chosen OpenCode model, and cleans up body class", async () => {
      const trigger = document.createElement("button");
      trigger.className = "group/model-trigger";
      const label = document.createElement("span");
      label.setAttribute("data-chat-provider-model-picker-label", "true");
      label.textContent = "DeepSeek V4.1 Flash 1214 Free";
      trigger.appendChild(label);
      document.body.appendChild(trigger);

      let selectedSlug = "deepseek-v4.1-flash-free";
      let pickerPopup: HTMLDivElement | null = null;

      trigger.addEventListener("click", () => {
        if (pickerPopup) {
          pickerPopup.remove();
          pickerPopup = null;
          return;
        }
        pickerPopup = document.createElement("div");
        pickerPopup.setAttribute("data-model-picker-content", "true");
        const input = document.createElement("input");
        const list = document.createElement("div");

        const renderOptions = (q: string) => {
          list.innerHTML = "";
          const items = [
            { text: "NVIDIA (subprovider)", expanded: "false", slug: "__section__" },
            { text: "Gemini Neon High, Antigravity", slug: "antigravity/neon" },
            { text: "GLM-5.3-Flash, OpenCode", slug: "nvidia/z-ai/glm-5.3-flash" },
            { text: "DeepSeek V4.1 Flash 1214 Free, OpenCode", slug: "opencode/deepseek-v4.1-flash-free" },
          ].filter((item) => !q || item.text.toLowerCase().includes(q.toLowerCase()) || item.slug.includes(q.toLowerCase()));

          for (const item of items) {
            const opt = document.createElement("div");
            opt.setAttribute("role", "option");
            if (item.expanded) opt.setAttribute("aria-expanded", item.expanded);
            opt.textContent = item.text;
            opt.addEventListener("click", () => {
              selectedSlug = item.slug;
              label.textContent = item.text.split(",")[0] ?? item.text;
              pickerPopup?.remove();
              pickerPopup = null;
            });
            list.appendChild(opt);
          }
        };

        input.addEventListener("input", () => renderOptions(input.value));
        renderOptions("");
        pickerPopup.appendChild(input);
        pickerPopup.appendChild(list);
        document.body.appendChild(pickerPopup);
      });

      const result = await selectOpenCodeModelInT3Picker(SAMPLE_MODELS[1]!); // GLM-5.3-Flash
      expect(result.switched).toBe(true);
      expect(result.alreadySelected).toBe(false);
      expect(selectedSlug).toBe("nvidia/z-ai/glm-5.3-flash");
      expect(label.textContent).toBe("GLM-5.3-Flash");
      expect(document.body.classList.contains("ocpf-silent-model-switch")).toBe(false);

      // Cleanup
      trigger.remove();
      document.querySelector("[data-model-picker-content]")?.remove();
    });

    it("openNewCleanThreadInCurrentProject clicks T3 Code's 'New thread in <project>' button and waits for the clean thread", async () => {
      window.location.hash = "#/threads/old-heavy-thread";
      const oldMsg = document.createElement("div");
      oldMsg.setAttribute("data-message-role", "assistant");
      oldMsg.textContent = "Old 68k history";
      document.body.appendChild(oldMsg);

      const editorWrap = document.createElement("div");
      editorWrap.setAttribute("data-chat-composer-editor", "true");
      const editor = document.createElement("div");
      editor.setAttribute("contenteditable", "true");
      editorWrap.appendChild(editor);
      document.body.appendChild(editorWrap);

      const newBtn = document.createElement("button");
      newBtn.type = "button";
      newBtn.setAttribute("aria-label", "New thread in Pop Up Open Code");
      newBtn.setAttribute("data-abandons-rename", "true");
      newBtn.addEventListener("click", () => {
        oldMsg.remove();
        window.location.hash = "#/threads/clean-new-thread";
      });
      document.body.appendChild(newBtn);

      const res = await openNewCleanThreadInCurrentProject(500);
      expect(res.opened).toBe(true);
      expect(res.newThreadId).toBe("clean-new-thread");

      newBtn.remove();
      editorWrap.remove();
      window.location.hash = "";
    });

    it("re-triggers Pre-Flight on budgetExceeded for OpenCode, while staying 100% silent for Antigravity", () => {
      const openCodeRes = shouldTriggerPreFlight({
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 8_000,
        coldCache: false,
        selectedModelInCooldown: false,
        budgetExceeded: true,
      });
      expect(openCodeRes).toEqual({ trigger: true, reason: "budget-exceeded" });

      const antigravityRes = shouldTriggerPreFlight({
        activeProvider: "antigravity",
        previousProvider: "opencode",
        estimatedThreadTokens: 8_000,
        coldCache: false,
        selectedModelInCooldown: false,
        budgetExceeded: true,
      });
      expect(antigravityRes).toEqual({ trigger: false, reason: "none" });
    });
  });

  describe("shouldAnnounceExceededBudget (toast thread isolation)", () => {
    const exceeded = {
      id: "budget-1",
      status: "exceeded" as const,
      threadId: "thread-A",
      modelId: "opencode/deepseek-v4.1-flash-free",
      capPercent: 10 as const,
      maxTokens: 15_000,
      maxSteps: 6,
      tokensUsed: 31_685,
      stepsUsed: 1,
    };

    it("announces an exceeded budget only in its owning OpenCode thread", () => {
      expect(
        shouldAnnounceExceededBudget(exceeded, "thread-A", "opencode", new Set()),
      ).toBe(true);
    });

    it("does NOT leak a CLI/other-thread budget toast into the current thread", () => {
      expect(
        shouldAnnounceExceededBudget(
          { ...exceeded, threadId: "preflight-live-test-10pct" },
          "thread-A",
          "opencode",
          new Set(),
        ),
      ).toBe(false);
      expect(
        shouldAnnounceExceededBudget(exceeded, "thread-B", "opencode", new Set()),
      ).toBe(false);
    });

    it("never announces in Antigravity, duplicate ids, or missing thread ids", () => {
      expect(
        shouldAnnounceExceededBudget(exceeded, "thread-A", "antigravity", new Set()),
      ).toBe(false);
      expect(
        shouldAnnounceExceededBudget(exceeded, "thread-A", "opencode", new Set(["budget-1"])),
      ).toBe(false);
      expect(
        shouldAnnounceExceededBudget(
          { ...exceeded, threadId: undefined },
          "thread-A",
          "opencode",
          new Set(),
        ),
      ).toBe(false);
      expect(
        shouldAnnounceExceededBudget(exceeded, undefined, "opencode", new Set()),
      ).toBe(false);
    });
  });

  describe("resolveActiveCapForThread (pill cap hydration)", () => {
    const makeBudget = (overrides: Record<string, unknown> = {}) => ({
      id: "b1",
      threadId: "thread-A",
      modelId: "opencode/deepseek-v4.1-flash-free",
      capPercent: 10 as const,
      maxTokens: 15_000,
      maxSteps: 6,
      tokensUsed: 0,
      stepsUsed: 0,
      status: "active" as const,
      createdAt: 100,
      updatedAt: 100,
      expiresAt: 10_000,
      ...overrides,
    });

    it("recovers Libre (0%) and other caps from an active budget for the current thread", () => {
      const libre = makeBudget({ capPercent: 0 as const, maxTokens: null, maxSteps: null });
      expect(resolveActiveCapForThread([libre], "thread-A", 25, 500)).toBe(0);
      const capped = makeBudget({ capPercent: 50 as const });
      expect(resolveActiveCapForThread([capped], "thread-A", 25, 500)).toBe(50);
    });

    it("ignores expired, cancelled, exceeded, and other-thread budgets", () => {
      const budgets = [
        makeBudget({ id: "expired", expiresAt: 400 }),
        makeBudget({ id: "cancelled", status: "cancelled" }),
        makeBudget({ id: "exceeded", status: "exceeded" }),
        makeBudget({ id: "other", threadId: "thread-B" }),
      ];
      expect(resolveActiveCapForThread(budgets, "thread-A", 25, 500)).toBe(25);
      expect(resolveActiveCapForThread([], "thread-A", 10, 500)).toBe(10);
      expect(resolveActiveCapForThread(budgets, undefined, 25, 500)).toBe(25);
    });
  });

  describe("heavy-thread detection on virtualized T3 timelines", () => {
    it("triggers automatically at >=60k tokens even when cache is warm", () => {
      const res = shouldTriggerPreFlight({
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 62_000,
        coldCache: false,
        selectedModelInCooldown: false,
      });
      expect(res).toEqual({ trigger: true, reason: "heavy-thread" });
    });

    it("reads real T3 Context Window block [data-thread-details-block-id='context'] ratios and token labels", () => {
      const wrap = document.createElement("div");
      wrap.setAttribute("data-thread-details-block-id", "context");
      wrap.setAttribute("aria-label", "Context: 74,200 tokens used");
      wrap.textContent = "68k / 200k";
      document.body.appendChild(wrap);
      try {
        const est = estimateThreadFromDom();
        expect(est.estimatedTokens).toBe(74_200);
      } finally {
        wrap.remove();
      }
    });

    it("reads real T3 v0.1.18 conversationRows, workRows, and timelineEntries from React fiber", () => {
      const root = document.createElement("div");
      root.setAttribute("data-timeline-root", "true");
      (root as unknown as Record<string, unknown>).__reactFiber$test = {
        memoizedProps: {
          conversationRows: [
            { kind: "message", message: { role: "user", text: "Objetivo inicial del hilo" } },
            { kind: "message", message: { role: "assistant", text: "Respuesta muy larga ".repeat(8_500) } },
          ],
          workRows: [
            { kind: "work", entry: { detail: "Tool output ".repeat(5_000) } },
          ],
        },
        return: null,
      };
      document.body.appendChild(root);
      try {
        const est = estimateThreadFromDom();
        expect(est.messages).toHaveLength(2);
        expect(est.messages[0]?.text).toContain("Objetivo inicial");
        expect(est.estimatedTokens).toBeGreaterThan(45_000);
      } finally {
        root.remove();
      }
    });

    it("prefers exact contextWindow.usedTokens over heuristic workRows char counts and ignores other threads", () => {
      const root = document.createElement("div");
      root.setAttribute("data-timeline-root", "true");
      (root as unknown as Record<string, unknown>).__reactFiber$test = {
        memoizedProps: {
          conversationRows: [
            { kind: "message", message: { role: "user", text: "Hola" } },
          ],
          workRows: [
            { kind: "work", entry: { detail: "X".repeat(200_000), projectedItem: { item: { text: "X".repeat(200_000) } } } },
          ],
          usage: { contextWindow: { usedTokens: 14_200 } },
        },
        return: null,
      };
      document.body.appendChild(root);
      try {
        const est = estimateThreadFromDom();
        expect(est.estimatedTokens).toBe(14_200);
      } finally {
        root.remove();
      }
    });
  });
});
