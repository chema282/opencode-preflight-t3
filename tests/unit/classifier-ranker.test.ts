import { describe, expect, it } from "vitest";
import {
  analyzeThreadContext,
  buildCleanThreadTransfer,
  classifyPrompt,
  evaluatePreFlight,
  pickSummarizerModel,
  stripOpenCodeRunBanner,
  summarizeThreadWithAlternateModel,
} from "@opencode-preflight/core";
import {
  COLD_CACHE_IDLE_MS,
  HEAVY_THREAD_TOKEN_THRESHOLD,
  type BenchmarkCacheFile,
  type CatalogModel,
  type ModelQuotaStats,
  type ThreadMessageSummary,
} from "@opencode-preflight/shared";

const NOW = Date.UTC(2026, 11, 26, 17, 0, 0);

const MODELS: CatalogModel[] = [
  {
    id: "opencode/deepseek-v4.1-flash-free",
    providerId: "opencode",
    modelId: "deepseek-v4.1-flash-free",
    displayName: "DeepSeek V4.1 Flash",
    isFree: true,
    contextWindow: 128_000,
    contextWindowK: 128,
    supportsVision: false,
    supportsTools: true,
    supportsReasoning: true,
    source: "opencode-cli",
  },
  {
    id: "nvidia/z-ai/glm-5.3-flash",
    providerId: "nvidia",
    modelId: "z-ai/glm-5.3-flash",
    displayName: "GLM-5.3-Flash",
    isFree: true,
    contextWindow: 128_000,
    contextWindowK: 128,
    supportsVision: false,
    supportsTools: true,
    supportsReasoning: true,
    source: "opencode-cli",
  },
  {
    id: "opencode/flint-v1.1-free",
    providerId: "opencode",
    modelId: "flint-v1.1-free",
    displayName: "Flint 1.1 Free",
    isFree: true,
    contextWindow: 64_000,
    contextWindowK: 64,
    supportsVision: false,
    supportsTools: true,
    supportsReasoning: false,
    source: "opencode-cli",
  },
  {
    id: "opencode/nemotron-3.5-super-vl-free",
    providerId: "opencode",
    modelId: "nemotron-3.5-super-vl-free",
    displayName: "Nemotron 3.5 Super VL",
    isFree: true,
    contextWindow: 128_000,
    contextWindowK: 128,
    supportsVision: true,
    supportsTools: true,
    supportsReasoning: false,
    source: "opencode-cli",
  },
];

const BENCHMARKS: BenchmarkCacheFile = {
  version: 1,
  catalogHash: "cat-hash-1",
  updatedAt: NOW - 60_000,
  sourcesFetched: { sweBench: { ok: true, updatedAt: NOW - 60_000, count: 4 } },
  entries: {
    "deepseek-v4.1-flash": {
      normalizedId: "deepseek-v4.1-flash",
      matchedFrom: "opencode/deepseek-v4.1-flash-free",
      sweBench: 66.4,
      liveCodeBench: 71.8,
      codingScore: 90,
      speedScore: 80,
      sources: ["SWE-bench", "LiveCodeBench"],
      unranked: false,
      updatedAt: NOW - 60_000,
    },
    "glm-5.3-flash": {
      normalizedId: "glm-5.3-flash",
      matchedFrom: "nvidia/z-ai/glm-5.3-flash",
      sweBench: 59.2,
      liveCodeBench: 63.5,
      codingScore: 80,
      speedScore: 82,
      sources: ["SWE-bench", "LiveCodeBench"],
      unranked: false,
      updatedAt: NOW - 60_000,
    },
    "flint-v1.1": {
      normalizedId: "flint-v1.1",
      matchedFrom: "opencode/flint-v1.1-free",
      codingScore: 68,
      speedScore: 88,
      sources: ["OpenRouter"],
      unranked: false,
      updatedAt: NOW - 60_000,
    },
    "nemotron-3.5-super-vl": {
      normalizedId: "nemotron-3.5-super-vl",
      matchedFrom: "opencode/nemotron-3.5-super-vl-free",
      codingScore: 64,
      visionScore: 92,
      speedScore: 76,
      sources: ["models.dev"],
      unranked: false,
      updatedAt: NOW - 60_000,
    },
  },
};

function makeQuotas(overrides: Partial<Record<string, Partial<ModelQuotaStats>>> = {}): Record<string, ModelQuotaStats> {
  const rec: Record<string, ModelQuotaStats> = {};
  for (const m of MODELS) {
    const base: ModelQuotaStats = {
      modelId: m.id,
      providerId: m.providerId,
      remainingPct: 80,
      windowTokensUsed: 20_000,
      estimatedCeilingTokens: 100_000,
      calibratedFrom429: false,
      rateLimitHits: 0,
      inCooldown: false,
      sampleCount: 5,
    };
    rec[m.id] = { ...base, ...overrides[m.id] };
  }
  return rec;
}

describe("classifier, context analysis & ranker (@opencode-preflight/core)", () => {
  describe("classifyPrompt", () => {
    it("classifies coding_refactor, debugging, quick_edit, and vision accurately", () => {
      expect(
        classifyPrompt("Refactoriza este módulo C++ para separar responsabilidades").category,
      ).toBe("coding_refactor");
      expect(
        classifyPrompt("Debug: tengo un bug TypeError null pointer y el test falla con stack trace").category,
      ).toBe("debugging");
      expect(classifyPrompt("Cambia el typo del título en README").category).toBe("quick_edit");
      expect(classifyPrompt("Describe esta captura de pantalla", { hasImages: true }).category).toBe(
        "vision",
      );
    });
  });

  describe("analyzeThreadContext & buildCleanThreadTransfer", () => {
    it("detects cold cache on Antigravity -> OpenCode provider switch", () => {
      const ctx = analyzeThreadContext({
        prompt: "Refactoriza este archivo",
        previousProvider: "antigravity",
        activeProvider: "opencode",
        estimatedThreadTokens: 12_000,
        lastMessageAt: NOW - 30_000,
        nowMs: NOW,
      });
      expect(ctx.coldCache).toBe(true);
      expect(ctx.coldCacheReason).toBe("provider-switch");
    });

    it("detects cold cache after >5 min idle timeout", () => {
      const ctx = analyzeThreadContext({
        prompt: "Sigue con el cambio",
        previousProvider: "opencode",
        activeProvider: "opencode",
        estimatedThreadTokens: 12_000,
        lastMessageAt: NOW - COLD_CACHE_IDLE_MS - 10_000,
        nowMs: NOW,
      });
      expect(ctx.coldCache).toBe(true);
      expect(ctx.coldCacheReason).toBe("idle-timeout");
    });

    it("flags heavy threads at >= 40k tokens and computes savings", () => {
      const ctx = analyzeThreadContext({
        prompt: "Continúa con la migración",
        previousProvider: "opencode",
        activeProvider: "opencode",
        estimatedThreadTokens: HEAVY_THREAD_TOKEN_THRESHOLD + 28_000,
        lastMessageAt: NOW - COLD_CACHE_IDLE_MS - 60_000,
        nowMs: NOW,
      });
      expect(ctx.isHeavyThread).toBe(true);
      expect(ctx.estimatedTokensK).toBeGreaterThanOrEqual(68);
      expect(ctx.cleanThreadTokens).toBeLessThan(ctx.estimatedTokens);
      expect(ctx.savingsPct).toBeGreaterThan(50);
    });

    it("buildCleanThreadTransfer compacts a long conversation with meaningful token reduction", () => {
      const longMessages: ThreadMessageSummary[] = Array.from({ length: 16 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        text: `Turno ${i + 1}: ` + "Detalle técnico extenso del módulo C++ y pruebas unitarias. ".repeat(40),
        timestamp: NOW - (16 - i) * 60_000,
      }));

      const transfer = buildCleanThreadTransfer({
        prompt: "Aplica el fix de memoria en el destructor",
        messages: longMessages,
        targetModelId: "opencode/deepseek-v4.1-flash-free",
      });

      expect(transfer.transferPrompt).toContain("Aplica el fix de memoria en el destructor");
      expect(transfer.compactTokens).toBeLessThan(transfer.originalTokens);
      expect(transfer.savingsPct).toBeGreaterThan(0);
      expect(transfer.summarySource).toBe("heuristic");
      expect(transfer.transferPrompt.startsWith("**Contexto transferido (Hilo limpio)**")).toBe(true);
      expect(transfer.transferPrompt).not.toContain("## ##");
    });

    it("filters out filler goals, profanity, and complaint wildcards in heuristic fallback", () => {
      const messyMessages: ThreadMessageSummary[] = [
        { role: "user", text: "otra vez sale esto" },
        {
          role: "user",
          text: "bro si es que no me salta nunca tio, seguro que esta implementado?",
        },
        {
          role: "user",
          text: "vale pero cabron siempre dices que no hay mas bugs y encuentro yo uno",
        },
        {
          role: "user",
          text: "Audita el popup de OpenCode y arregla la detección de hilos largos en T3 Code.",
        },
        {
          role: "assistant",
          text: [
            "He aplicado los cambios:",
            "- Corregido `t3DesktopOverlay.tsx` para leer `conversationRows` y `workRows`.",
            "- Regla dura: nunca leer credenciales de Antigravity ni modificar `opencode.db`.",
          ].join("\n"),
        },
      ];

      const transfer = buildCleanThreadTransfer({
        prompt: "haz un resumen de toda esta conversacion",
        threadTitle: "Subir Git",
        messages: messyMessages,
      });

      expect(transfer.transferPrompt).toContain("**Tema:** Subir Git");
      expect(transfer.transferPrompt).toContain("Audita el popup de OpenCode");
      expect(transfer.transferPrompt).not.toContain("otra vez sale esto");
      expect(transfer.transferPrompt).not.toContain("cabron");
      expect(transfer.transferPrompt).not.toContain("bro si es que");
      expect(transfer.transferPrompt).toContain("nunca leer credenciales de Antigravity");
      expect(transfer.transferPrompt).not.toContain("## ");

      // Preserve clickable file:/// links (preferring most complete path over bare filename)
      const linkedTransfer = buildCleanThreadTransfer({
        prompt: "Revisa los cambios finales",
        messages: [
          {
            role: "assistant",
            text: "Editado [server.ts](file:///home/dev/repo/packages/core/src/server.ts) y /home/dev/repo/packages/core/src/ranker.ts:42.",
          },
          { role: "user", text: "También mira server.ts y ranker.ts otra vez." },
          { role: "assistant", text: "Verificado `server.ts`." },
          { role: "user", text: "Y también packages/t3-frontend/src/styles/preflight.css." },
        ],
      });
      expect(linkedTransfer.transferPrompt).toContain("[server.ts](file:///home/dev/repo/packages/core/src/server.ts)");
      expect(linkedTransfer.transferPrompt).toContain("[ranker.ts](file:///home/dev/repo/packages/core/src/ranker.ts#L42)");
      expect(linkedTransfer.transferPrompt).toContain("`packages/t3-frontend/src/styles/preflight.css`");
    });

    it("picks healthy alternate free model and falls back cleanly when LLM summary fails", async () => {
      const alt = pickSummarizerModel({
        catalog: [
          ...MODELS,
          {
            id: "antigravity/gemini-4-neon",
            providerId: "antigravity",
            modelId: "gemini-4-neon",
            displayName: "Gemini Neon",
            isFree: true,
            contextWindow: 1_000_000,
            contextWindowK: 1000,
            supportsVision: true,
            supportsTools: true,
            supportsReasoning: true,
            source: "opencode-cli",
          },
        ],
        quotas: makeQuotas({
          "opencode/deepseek-v4.1-flash-free": { windowTokensUsed: 4_000_000 },
          "nvidia/z-ai/glm-5.3-flash": { windowTokensUsed: 0, medianTtftMs: 1200 },
        }),
        cooldowns: {},
        benchmarks: BENCHMARKS,
        excludeModelId: "opencode/deepseek-v4.1-flash-free",
        nowMs: NOW,
      });

      expect(alt).not.toBeNull();
      expect(alt!.id).not.toBe("opencode/deepseek-v4.1-flash-free");
      expect(alt!.id).not.toContain("antigravity");

      expect(stripOpenCodeRunBanner("> build · muse-ember-1.1-free\n**Objetivo:** X")).toBe("**Objetivo:** X");

      const longMessages: ThreadMessageSummary[] = Array.from({ length: 8 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        text: `Turno ${i + 1}: ` + "Detalle técnico importante sobre el proyecto y pruebas. ".repeat(30),
      }));
      const heuristic = buildCleanThreadTransfer({
        prompt: "Continúa con la verificación",
        messages: longMessages,
        targetModelId: "opencode/deepseek-v4.1-flash-free",
      });

      // Success path -> uses alternate LLM model
      const llmRes = await summarizeThreadWithAlternateModel({
        request: {
          prompt: "Continúa con la verificación",
          messages: longMessages,
          targetModelId: "opencode/deepseek-v4.1-flash-free",
        },
        heuristic,
        catalog: MODELS,
        quotas: makeQuotas(),
        cooldowns: {},
        benchmarks: BENCHMARKS,
        nowMs: NOW,
        execRunFn: async ({ modelId }) =>
          `> build · ${modelId}\n**Contexto transferido (Hilo limpio)**\n\n**Objetivo:** Verificar el popup de OpenCode y los límites de tokens.\n\n**Qué se ha hecho:**\n- Corregida la detección de hilos largos.\n\n**Pendientes:**\n- Probar en T3 Code.`,
      });

      expect(llmRes.summarySource).toBe("llm");
      expect(llmRes.summaryModel).not.toBe("opencode/deepseek-v4.1-flash-free");
      expect(llmRes.transferPrompt).toContain("Verificar el popup de OpenCode");
      expect(llmRes.savingsPct).toBeGreaterThan(50);

      // Failure path -> seamless fallback to polished heuristic
      const fallbackRes = await summarizeThreadWithAlternateModel({
        request: {
          prompt: "Continúa con la verificación",
          messages: longMessages,
          targetModelId: "opencode/deepseek-v4.1-flash-free",
        },
        heuristic,
        catalog: MODELS,
        quotas: makeQuotas(),
        cooldowns: {},
        benchmarks: BENCHMARKS,
        nowMs: NOW,
        execRunFn: async () => {
          throw new Error("timeout");
        },
      });

      expect(fallbackRes.summarySource).toBe("heuristic");
      expect(fallbackRes.transferPrompt).toBe(heuristic.transferPrompt);
    });

    it("scales empirically calibrated agentic task tokens across short, 2-file audit, and full-repo prompts", () => {
      const pureQuestion = analyzeThreadContext({
        prompt: "¿Qué es un mutex?",
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 0,
        nowMs: NOW,
      });
      const singleFileQuestion = analyzeThreadContext({
        prompt: "Qué hace packages/t3-frontend/src/components/QuotaRing.tsx? Resúmelo en 4 líneas.",
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 0,
        nowMs: NOW,
      });
      const twoFileAudit = analyzeThreadContext({
        prompt: "Analiza packages/core/src/opencodeDb.ts y packages/core/src/server.ts para detectar cuellos de botella.",
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 0,
        nowMs: NOW,
      });
      const fullRepoAudit = analyzeThreadContext({
        prompt: "Audita el repositorio completo (package.json, README.md) y prepara un plan de empaquetado para GitHub.",
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 0,
        nowMs: NOW,
      });

      expect(pureQuestion.estimatedSteps).toBe(1);
      expect(singleFileQuestion.estimatedSteps).toBeGreaterThanOrEqual(2);
      expect(singleFileQuestion.estimatedTaskTokens ?? 0).toBeGreaterThan(18_000);
      expect(twoFileAudit.estimatedSteps).toBeGreaterThanOrEqual(8);
      expect(twoFileAudit.estimatedTaskTokens ?? 0).toBeGreaterThan(80_000);
      expect(fullRepoAudit.estimatedSteps).toBeGreaterThanOrEqual(14);
      expect(fullRepoAudit.estimatedTaskTokens ?? 0).toBeGreaterThan(200_000);
    });
  });

  describe("evaluatePreFlight", () => {
    it("NEVER intercepts when activeProvider is antigravity (100% isolation)", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Refactoriza toda la arquitectura",
          activeProvider: "antigravity",
          previousProvider: "antigravity",
          estimatedThreadTokens: 80_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(false);
      expect(res.triggerReason).toBe("none");
    });

    it("does NOT intercept light warm thread already on OpenCode with a healthy model", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Añade un comentario breve",
          activeProvider: "opencode",
          previousProvider: "opencode",
          selectedModelId: "opencode/deepseek-v4.1-flash-free",
          estimatedThreadTokens: 3_000,
          lastMessageAt: NOW - 30_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(false);
    });

    it("intercepts with state 'normal' on Antigravity -> OpenCode provider switch", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Refactoriza este controlador C++",
          activeProvider: "opencode",
          previousProvider: "antigravity",
          selectedModelId: "opencode/deepseek-v4.1-flash-free",
          estimatedThreadTokens: 8_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(true);
      expect(res.state).toBe("normal");
      expect(res.triggerReason).toBe("provider-switch");
      expect(res.models.length).toBeGreaterThanOrEqual(3);
      expect(res.models[0]?.recommended).toBe(true);
      expect(res.models[1]?.secondRecommended).toBe(true);
    });

    it("intercepts with state 'cargado' on heavy 68k thread", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Continúa con el refactor",
          activeProvider: "opencode",
          previousProvider: "antigravity",
          selectedModelId: "opencode/deepseek-v4.1-flash-free",
          estimatedThreadTokens: 68_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(true);
      expect(res.state).toBe("cargado");
      expect(res.context.isHeavyThread).toBe(true);
      expect(res.context.estimatedTokensK).toBe(68);
    });

    it("triggers 'cargado' at 45k tokens when host forwards coldCache=true", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Continúa con el refactor",
          activeProvider: "opencode",
          previousProvider: "opencode",
          selectedModelId: "opencode/deepseek-v4.1-flash-free",
          estimatedThreadTokens: 45_000,
          coldCache: true,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(true);
      expect(res.state).toBe("cargado");
      expect(res.context.coldCache).toBe(true);
      expect(res.context.isHeavyThread).toBe(true);
    });

    it("preserves visual signal when debugging mentions a screenshot and keeps short threads clean", () => {
      const cls = classifyPrompt("Describe this screenshot and fix the TypeError bug");
      expect(cls.signals).toContain("visual-reference");

      const shortTransfer = buildCleanThreadTransfer({
        prompt: "hi",
        messages: [{ role: "user", text: "hi" }],
      });
      expect(shortTransfer.transferPrompt).toBe("hi");
      expect(shortTransfer.savingsPct).toBe(0);

      const imgTransfer = buildCleanThreadTransfer({
        prompt: "Sigue con esto",
        messages: [
          { role: "user", text: "Mira el fallo", hasImages: true },
          { role: "assistant", text: "Revisando..." },
          { role: "user", text: "Cambia el borde" },
          { role: "assistant", text: "Hecho" },
        ],
      });
      expect(imgTransfer.transferPrompt).toContain("Adjuntos visuales");
      expect(imgTransfer.originalTokens).toBeGreaterThan(1000);

      // Clean-thread transfer summary must NOT inflate step estimation to 16 steps
      const cleanAnalysis = analyzeThreadContext({
        prompt:
          "## Contexto transferido (Hilo limpio)\n\n**Archivos relevantes:** `a.ts`, `b.ts`, `c.ts`, `d.ts`\n\n**Decisiones y restricciones:**\n- Audita el repositorio completo y genera el instalador.\n\n## Tarea actual\n¿Qué hace esta función?",
        activeProvider: "opencode",
        previousProvider: "opencode",
        estimatedThreadTokens: 0,
        nowMs: NOW,
      });
      expect(cleanAnalysis.estimatedSteps).toBe(1);
    });

    it("handles selected model in 429 cooldown with state 'e429', disabled row, and healthy preselection", () => {
      const quotas = makeQuotas({
        "opencode/deepseek-v4.1-flash-free": {
          inCooldown: true,
          remainingPct: 0,
          rateLimitHits: 1,
          cooldownUntil: NOW + 14 * 60_000,
          cooldownMinutesRemaining: 14,
        },
      });

      const res = evaluatePreFlight(
        {
          prompt: "Arregla este bug",
          activeProvider: "opencode",
          previousProvider: "opencode",
          selectedModelId: "opencode/deepseek-v4.1-flash-free",
          estimatedThreadTokens: 5_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas,
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.shouldIntercept).toBe(true);
      expect(res.state).toBe("e429");
      const dsRow = res.models.find((m) => m.id === "opencode/deepseek-v4.1-flash-free");
      expect(dsRow?.disabled).toBe(true);
      expect(dsRow?.pct).toBe(0);

      const preselected = res.models[res.selectedIndex];
      expect(preselected).toBeDefined();
      expect(preselected?.disabled).toBe(false);
      expect(preselected?.id).not.toBe("opencode/deepseek-v4.1-flash-free");
    });

    it("returns state 'vacio' when catalog has no available models", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Hola",
          activeProvider: "opencode",
          previousProvider: "antigravity",
        },
        {
          catalog: [],
          benchmarks: BENCHMARKS,
          quotas: {},
          cooldowns: {},
          catalogHash: "empty",
          nowMs: NOW,
        },
      );

      expect(res.state).toBe("vacio");
      expect(res.models).toEqual([]);
    });

    it("boosts vision-capable model (nemotron-3.5-super-vl-free) when hasImages is true", () => {
      const res = evaluatePreFlight(
        {
          prompt: "Revisa esta captura del error en la UI",
          activeProvider: "opencode",
          previousProvider: "antigravity",
          hasImages: true,
          estimatedThreadTokens: 2_000,
        },
        {
          catalog: MODELS,
          benchmarks: BENCHMARKS,
          quotas: makeQuotas(),
          cooldowns: {},
          catalogHash: "cat-hash-1",
          nowMs: NOW,
        },
      );

      expect(res.category).toBe("vision");
      expect(res.models[0]?.id).toBe("opencode/nemotron-3.5-super-vl-free");
    });
  });
});
