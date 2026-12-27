import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BudgetGuard,
  buildPluginInstallPreview,
  CooldownReporter,
  createQuotaGuardHooks,
  detectFreeLimitError,
  installPluginIntoOpencodeConfig,
} from "@opencode-preflight/opencode-plugin";
import { BudgetAndCooldownStore } from "@opencode-preflight/core";
import type { TaskBudgetRecord } from "@opencode-preflight/shared";

function makeBudget(
  overrides: Partial<TaskBudgetRecord> & Pick<TaskBudgetRecord, "id" | "modelId" | "capPercent">,
): TaskBudgetRecord {
  const now = Date.now();
  return {
    sessionId: "sess-1",
    maxTokens: overrides.capPercent === 0 ? null : 10_000,
    maxSteps: overrides.capPercent === 0 ? null : 4,
    tokensUsed: 0,
    stepsUsed: 0,
    status: "active",
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 60 * 60_000,
    ...overrides,
  };
}

describe("opencode plugin (@opencode-preflight/opencode-plugin)", () => {
  let tmpDir: string;
  let budgetsPath: string;
  let cooldownsPath: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plugin-"));
    budgetsPath = path.join(tmpDir, "budgets.json");
    cooldownsPath = path.join(tmpDir, "cooldowns.json");
    configPath = path.join(tmpDir, "opencode.jsonc");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("BudgetGuard", () => {
    it("persists, reloads, and finds active budgets", () => {
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath });
      const record = makeBudget({
        id: "b-1",
        modelId: "opencode/deepseek-v4.1-flash-free",
        capPercent: 25,
      });

      guard.saveBudgets([record]);
      const loaded = guard.loadBudgets();
      expect(loaded).toHaveLength(1);

      const found = guard.findActiveBudget("sess-1", "opencode/deepseek-v4.1-flash-free");
      expect(found?.id).toBe("b-1");
      expect(found?.status).toBe("active");
    });

    it("triggers exceeded state when token or step cap is reached (10% / 25% / 50%)", async () => {
      const onAbort = vi.fn();
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath, onAbort });

      for (const cap of [10, 25, 50] as const) {
        guard.saveBudgets([
          makeBudget({
            id: `b-${cap}`,
            sessionId: `sess-${cap}`,
            modelId: "opencode/deepseek-v4.1-flash-free",
            capPercent: cap,
            maxTokens: 1_000 * cap,
            maxSteps: 3,
          }),
        ]);

        const step1 = await guard.recordTurnConsumption({
          sessionId: `sess-${cap}`,
          modelId: "opencode/deepseek-v4.1-flash-free",
          inputTokens: 400 * cap,
          outputTokens: 100 * cap,
          stepIncrement: 1,
        });
        expect(step1.exceeded).toBe(false);

        const step2 = await guard.recordTurnConsumption({
          sessionId: `sess-${cap}`,
          modelId: "opencode/deepseek-v4.1-flash-free",
          inputTokens: 500 * cap,
          outputTokens: 100 * cap,
          stepIncrement: 1,
        });
        expect(step2.exceeded).toBe(true);
        expect(step2.budget?.status).toBe("exceeded");
      }
      expect(onAbort).toHaveBeenCalledTimes(3);
    });

    it("never exceeds or aborts when capPercent is 0 (Libre)", async () => {
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath });
      guard.saveBudgets([
        makeBudget({
          id: "b-libre",
          sessionId: "sess-libre",
          modelId: "opencode/deepseek-v4.1-flash-free",
          capPercent: 0,
          maxTokens: null,
          maxSteps: null,
        }),
      ]);

      const res = await guard.recordTurnConsumption({
        sessionId: "sess-libre",
        modelId: "opencode/deepseek-v4.1-flash-free",
        inputTokens: 400_000,
        outputTokens: 100_000,
        stepIncrement: 99,
      });
      expect(res.exceeded).toBe(false);
      expect(res.budget?.status).toBe("active");
    });

    it("marks a budget completed cleanly", () => {
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath });
      guard.saveBudgets([
        makeBudget({
          id: "b-done",
          sessionId: "sess-done",
          modelId: "opencode/deepseek-v4.1-flash-free",
          capPercent: 25,
        }),
      ]);

      guard.markCompleted("sess-done");
      const found = guard.findActiveBudget("sess-done", "opencode/deepseek-v4.1-flash-free");
      expect(found).toBeNull();
    });
  });

  describe("detectFreeLimitError & CooldownReporter", () => {
    it("detects provider.free-limit and HTTP 429 errors while ignoring unrelated errors", () => {
      expect(
        detectFreeLimitError({ type: "provider.free-limit", statusCode: 429 }).isRateLimit,
      ).toBe(true);
      expect(
        detectFreeLimitError({ status: 429, message: "Too Many Requests" }).isRateLimit,
      ).toBe(true);
      expect(
        detectFreeLimitError({ type: "syntax.error", statusCode: 400 }).isRateLimit,
      ).toBe(false);
      expect(detectFreeLimitError(null).isRateLimit).toBe(false);
    });

    it("writes cooldowns.json and notifies mocked daemon without throwing when unreachable", async () => {
      const mockFetch = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
      const reporter = new CooldownReporter({
        cooldownsStatePath: cooldownsPath,
        daemonUrl: "http://127.0.0.1:49999",
        fetchFn: mockFetch,
      });

      const recorded = await reporter.reportIfRateLimited(
        {
          type: "provider.free-limit",
          status: 429,
          message: "Free quota reached · vuelve en 15 min",
        },
        {
          modelId: "opencode/deepseek-v4.1-flash-free",
          providerId: "opencode",
        },
      );

      expect(recorded).not.toBeNull();
      expect(fs.existsSync(cooldownsPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(cooldownsPath, "utf8"));
      expect(JSON.stringify(saved)).toContain("deepseek-v4.1-flash-free");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Must never throw when daemon is offline
      const offlineReporter = new CooldownReporter({
        cooldownsStatePath: cooldownsPath,
        daemonUrl: "http://127.0.0.1:49999",
        fetchFn: vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
      });

      await expect(
        offlineReporter.reportIfRateLimited(
          { status: 429, message: "HTTP 429" },
          { modelId: "nvidia/z-ai/glm-5.3-flash", providerId: "nvidia" },
        ),
      ).resolves.not.toThrow();
    });
  });

  describe("createQuotaGuardHooks", () => {
    it("deduplicates message updates, aborts on cap exceeded, and blocks subsequent tool.execute.before", async () => {
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath });
      guard.saveBudgets([
        makeBudget({
          id: "b-hook",
          sessionId: "sess-hook",
          modelId: "opencode/deepseek-v4.1-flash-free",
          capPercent: 25,
          maxTokens: 5_000,
          maxSteps: 5,
        }),
      ]);

      const abort = vi.fn(async () => undefined);
      const hooks = createQuotaGuardHooks(
        {
          client: {
            session: { abort },
          },
        },
        {
          budgetsStatePath: budgetsPath,
          cooldownsStatePath: cooldownsPath,
          fetchFn: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
        },
      );

      const messagePayload = {
        type: "message.updated",
        properties: {
          info: {
            id: "msg-dup-1",
            sessionID: "sess-hook",
            providerID: "opencode",
            modelID: "deepseek-v4.1-flash-free",
            role: "assistant",
            tokens: { input: 3_000, output: 1_000, cache: { read: 0, write: 0 } },
          },
        },
      };

      // Deliver identical message twice -> must deduplicate so 4k + 0k = 4k (< 5k)
      await hooks.event?.({ event: messagePayload });
      await hooks.event?.({ event: messagePayload });
      expect(abort).not.toHaveBeenCalled();

      // Deliver a second distinct message pushing total to 6k (> 5k) -> must abort
      await hooks.event?.({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-2",
              sessionID: "sess-hook",
              providerID: "opencode",
              modelID: "deepseek-v4.1-flash-free",
              role: "assistant",
              tokens: { input: 1_500, output: 500, cache: { read: 0, write: 0 } },
            },
          },
        },
      });
      expect(abort).toHaveBeenCalled();

      // Subsequent tool execution must be blocked once cap is exceeded
      await expect(
        hooks["tool.execute.before"]?.(
          { sessionID: "sess-hook", tool: "bash", callID: "call-1" },
          { args: { command: "ls" } },
        ),
      ).rejects.toThrow();
    });

    it("supports OpenCode v2.6.7 native session.step.started / session.step.ended events and ctx.session.interrupt", async () => {
      const guard = new BudgetGuard({ budgetsStatePath: budgetsPath });
      guard.saveBudgets([
        makeBudget({
          id: "b-v2",
          sessionId: undefined,
          modelId: "opencode/flint-v1.1-free",
          capPercent: 10,
          maxTokens: 6_000,
          maxSteps: 4,
        }),
      ]);

      const interrupt = vi.fn(async () => ({ ok: true }));
      const hooks = createQuotaGuardHooks(
        {
          session: { interrupt },
        },
        {
          budgetsStatePath: budgetsPath,
          cooldownsStatePath: cooldownsPath,
          fetchFn: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
        },
      );

      await hooks.event({
        type: "session.step.started",
        data: {
          sessionID: "ses_v2_live",
          model: { providerID: "opencode", id: "flint-v1.1-free" },
        },
      });

      await hooks.event({
        type: "session.step.ended",
        data: {
          sessionID: "ses_v2_live",
          assistantMessageID: "msg_v2_1",
          finish: "tool-calls",
          tokens: { input: 5_500, output: 300, reasoning: 0, cache: { read: 2_000, write: 0 } },
        },
      });

      // 5500 + 300 + 0.25*2000 = 6300 >= 6000 -> must call native ctx.session.interrupt({ sessionID })
      expect(interrupt).toHaveBeenCalledWith({ sessionID: "ses_v2_live" });
      await expect(
        hooks["tool.execute.before"]({ sessionID: "ses_v2_live", tool: "read", callID: "c1" }),
      ).rejects.toThrow(/tope de cuota/i);
    });

    it("reports budget exceeded to daemon and unblocks the session once a newer active budget is registered", async () => {
      const now = 1_700_000_000_000;
      const budgetStore = new BudgetAndCooldownStore({
        budgetsStatePath: budgetsPath,
        cooldownsStatePath: cooldownsPath,
      });
      budgetStore.registerBudget(
        {
          threadId: "t-renew",
          modelId: "opencode/deepseek-v4.1-flash-free",
          capPercent: 10,
        },
        undefined,
        now,
      );

      const reportedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        reportedCalls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const interrupt = vi.fn().mockResolvedValue(undefined);
      let currentTime = now + 1000;
      const hooks = createQuotaGuardHooks(
        { session: { interrupt }, fetch: mockFetch },
        {
          budgetsStatePath: budgetsPath,
          cooldownsStatePath: cooldownsPath,
          daemonUrl: "http://127.0.0.1:47891",
          nowFn: () => currentTime,
        },
      );

      // Step 1 exceeds the 10% cap -> aborts AND reports to daemon /api/budgets/report
      await hooks.event({
        event: {
          type: "session.step.started",
          properties: {
            sessionID: "ses_renew",
            model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
          },
        },
      });
      await hooks.event({
        event: {
          type: "session.step.ended",
          properties: {
            sessionID: "ses_renew",
            assistantMessageID: "msg_renew_1",
            tokens: { input: 105_000, output: 1_000, reasoning: 0, cache: { read: 0 } },
          },
        },
      });

      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(reportedCalls.some((c) => c.url.endsWith("/api/budgets/report") && c.body.status === "exceeded")).toBe(true);

      // User re-opens Pre-Flight and registers a brand-new budget (Libre = 0%) for the same thread
      currentTime = now + 5000;
      budgetStore.registerBudget(
        {
          threadId: "t-renew",
          modelId: "opencode/deepseek-v4.1-flash-free",
          capPercent: 0,
        },
        undefined,
        currentTime,
      );

      // Next step on the SAME OpenCode session MUST NOT abort in a loop
      await hooks.event({
        event: {
          type: "session.step.started",
          properties: {
            sessionID: "ses_renew",
            model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
          },
        },
      });
      expect(interrupt).toHaveBeenCalledTimes(1);
      await expect(
        hooks["tool.execute.before"]({ sessionID: "ses_renew", tool: "read", callID: "c2" }),
      ).resolves.toBeUndefined();
    });

    it("parses OpenCode v2.6.7 retryAfterMs (ms -> minutes) and preserves nvidia/* provider prefix", async () => {
      const det = detectFreeLimitError({
        type: "provider.free-limit",
        status: 429,
        retryAfterMs: 3_649_000,
        response: {
          body: '{"type":"error","error":{"type":"FreeUsageLimitError"}}',
        },
      });
      expect(det.isRateLimit).toBe(true);
      expect(det.cooldownMinutes).toBe(61);

      const reporter = new CooldownReporter({
        cooldownsStatePath: cooldownsPath,
        daemonUrl: "http://127.0.0.1:1",
        fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      });
      const rec = await reporter.reportIfRateLimited(
        { type: "provider.free-limit", status: 429, retryAfterMs: 1_200_000 },
        { providerId: "nvidia", modelId: "z-ai/glm-5.3-flash" },
      );
      expect(rec?.providerId).toBe("nvidia");
      expect(rec?.modelId).toBe("nvidia/z-ai/glm-5.3-flash");
      expect(rec?.cooldownUntil).toBeGreaterThan(rec?.triggeredAt ?? 0);
    });
  });

  describe("installPluginIntoOpencodeConfig", () => {
    it("supports dry-run preview and preserves existing user permissions when applying", () => {
      const initialConfig = `{
  // Comentario existente del usuario
  "permission": {
    "bash": "allow",
    "edit": "ask"
  },
  "plugin": ["some-existing-plugin"]
}
`;
      fs.writeFileSync(configPath, initialConfig, "utf8");

      const pluginPath = "/abs/path/to/opencode-plugin/dist/index.js";
      const preview = buildPluginInstallPreview(configPath, pluginPath);
      expect(preview.snippet).toContain(pluginPath);
      expect(preview.alreadyInstalled).toBe(false);
      // Dry-run must not mutate file on disk
      expect(fs.readFileSync(configPath, "utf8")).toBe(initialConfig);

      const applied = installPluginIntoOpencodeConfig({
        configPath,
        pluginEntry: pluginPath,
        apply: false,
      });
      expect(applied.applied).toBe(false);
      expect(applied.updatedContent).toContain(pluginPath);
      expect(applied.updatedContent).toContain("some-existing-plugin");
      expect(applied.updatedContent).toContain('"bash": "allow"');
      expect(fs.readFileSync(configPath, "utf8")).toBe(initialConfig);

      const realApply = installPluginIntoOpencodeConfig({
        configPath,
        pluginEntry: pluginPath,
        apply: true,
      });
      expect(realApply.applied).toBe(true);
      const afterText = fs.readFileSync(configPath, "utf8");
      expect(afterText).toContain(pluginPath);
      expect(afterText).toContain("some-existing-plugin");
      expect(afterText).toContain('"bash": "allow"');
      expect(afterText).toContain('"edit": "ask"');
    });
  });
});
