import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createPreFlightServer } from "@opencode-preflight/core";
import type {
  CleanThreadResponse,
  DaemonWsEvent,
  PreFlightResponse,
  TaskBudgetRecord,
} from "@opencode-preflight/shared";

function createTempOpencodeDb(dbPath: string, nowMs: number): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      directory TEXT,
      title TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO credential (id, token) VALUES (?, ?)").run(
    "c-1",
    "CANARY_DAEMON_SECRET",
  );
  db.prepare(
    "INSERT INTO session_v2 (id, project_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("s-1", "p-1", "/tmp", "Demo", nowMs - 60_000, nowMs);
  db.prepare(
    "INSERT INTO session_message (id, session_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "m-1",
    "s-1",
    "assistant",
    JSON.stringify({
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      tokens: { input: 8_000, output: 1_500, cache: { read: 2_000, write: 0 } },
      time: { created: nowMs - 30_000, firstToken: nowMs - 29_300, completed: nowMs - 26_000 },
      finish: "stop",
    }),
    nowMs - 30_000,
    nowMs - 26_000,
  );
  db.close();
}

function waitForWsEvent(
  ws: WebSocket,
  predicate: (ev: DaemonWsEvent) => boolean,
  timeoutMs = 5_000,
): Promise<DaemonWsEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS event after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as DaemonWsEvent;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };

    ws.on("message", onMsg);
  });
}

describe("Pre-Flight daemon integration (@opencode-preflight/core)", () => {
  let tmpDir: string;
  let server: ReturnType<typeof createPreFlightServer> | null = null;
  let ws: WebSocket | null = null;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-daemon-"));
    const cacheDir = path.join(tmpDir, "cache");
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const dbPath = path.join(tmpDir, "opencode.db");
    const configPath = path.join(tmpDir, "opencode.jsonc");
    fs.writeFileSync(configPath, '{\n  "plugin": []\n}\n', "utf8");
    createTempOpencodeDb(dbPath, Date.now());

    server = createPreFlightServer({
      host: "127.0.0.1",
      port: 0,
      paths: {
        opencodeDbPath: dbPath,
        opencodeConfigPath: configPath,
        cacheDir,
        stateDir,
        benchmarkCachePath: path.join(cacheDir, "benchmarks.json"),
        catalogStatePath: path.join(cacheDir, "catalog-state.json"),
        budgetsStatePath: path.join(stateDir, "budgets.json"),
        cooldownsStatePath: path.join(stateDir, "cooldowns.json"),
      },
      execModelsFn: vi.fn(async () => [
        "opencode/deepseek-v4.1-flash-free",
        "nvidia/z-ai/glm-5.3-flash",
        "opencode/hy4-flash-free",
        "opencode/flint-v1.1-free",
        "nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3",
      ]),
      fetchFn: vi.fn(async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ) as unknown as typeof fetch,
    });

    await server.start();
  });

  afterEach(async () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close();
      ws = null;
    }
    if (server) {
      await server.stop();
      server = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves health, catalog, quotas, preflight, clean-thread, budgets, cooldowns, open-config, and live WS events", async () => {
    expect(server).not.toBeNull();
    const baseUrl = server!.url;

    // Connect real WebSocket client
    ws = new WebSocket(server!.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", () => resolve());
      ws!.once("error", (err) => reject(err));
    });

    // 1. GET /health
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);

    // 2. GET /api/catalog (filters auxiliary safety-guard model)
    const catalogRes = await fetch(`${baseUrl}/api/catalog`);
    expect(catalogRes.status).toBe(200);
    const catalogText = await catalogRes.text();
    expect(catalogText).toContain("deepseek-v4.1-flash-free");
    expect(catalogText).not.toContain("safety-guard");

    // 3. GET /api/quotas (never leaks canary secret)
    const quotasRes = await fetch(`${baseUrl}/api/quotas`);
    expect(quotasRes.status).toBe(200);
    const quotasText = await quotasRes.text();
    expect(quotasText).not.toContain("CANARY_DAEMON_SECRET");

    // 4. POST /api/preflight (Antigravity switch -> normal intercept)
    const pfRes = await fetch(`${baseUrl}/api/preflight`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Refactoriza este archivo TypeScript",
        activeProvider: "opencode",
        previousProvider: "antigravity",
        selectedModelId: "opencode/deepseek-v4.1-flash-free",
        estimatedThreadTokens: 8_000,
      }),
    });
    expect(pfRes.status).toBe(200);
    const pf = (await pfRes.json()) as PreFlightResponse;
    expect(pf.shouldIntercept).toBe(true);
    expect(pf.state).toBe("normal");
    expect(pf.models.length).toBeGreaterThanOrEqual(3);

    // 5. POST /api/clean-thread
    const cleanRes = await fetch(`${baseUrl}/api/clean-thread`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Arregla el bug en el parser",
        useLlm: false,
        messages: Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          text: `Mensaje largo ${i} `.repeat(40),
        })),
      }),
    });
    expect(cleanRes.status).toBe(200);
    const clean = (await cleanRes.json()) as CleanThreadResponse;
    expect(clean.compactTokens).toBeLessThan(clean.originalTokens);

    // 6. POST /api/budgets -> asserts WS `budget.updated` event
    const budgetEventPromise = waitForWsEvent(ws, (ev) => ev.type === "budget.updated");
    const budgetRes = await fetch(`${baseUrl}/api/budgets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-int-1",
        modelId: "opencode/deepseek-v4.1-flash-free",
        capPercent: 25,
      }),
    });
    expect(budgetRes.status).toBeGreaterThanOrEqual(200);
    expect(budgetRes.status).toBeLessThan(300);
    const budgetPayload = (await budgetRes.json()) as
      | TaskBudgetRecord
      | { budget: TaskBudgetRecord };
    const createdBudget = "budget" in budgetPayload ? budgetPayload.budget : budgetPayload;
    expect(createdBudget.capPercent).toBe(25);
    const budgetEvent = await budgetEventPromise;
    expect(budgetEvent.type).toBe("budget.updated");

    // 7. GET /api/budgets
    const getBudgetsRes = await fetch(`${baseUrl}/api/budgets`);
    expect(getBudgetsRes.status).toBe(200);
    const budgetsText = await getBudgetsRes.text();
    expect(budgetsText).toContain("deepseek-v4.1-flash-free");

    // 8. POST /api/cooldowns -> asserts WS `cooldown.triggered` event
    const cooldownEventPromise = waitForWsEvent(ws, (ev) => ev.type === "cooldown.triggered");
    const cdRes = await fetch(`${baseUrl}/api/cooldowns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelId: "opencode/deepseek-v4.1-flash-free",
        providerId: "opencode",
        reason: "provider.free-limit",
        cooldownMinutes: 14,
        source: "opencode-plugin",
      }),
    });
    expect(cdRes.status).toBeGreaterThanOrEqual(200);
    expect(cdRes.status).toBeLessThan(300);
    const cdEvent = await cooldownEventPromise;
    expect(cdEvent.type).toBe("cooldown.triggered");

    // 9. Immediately after cooldown, POST /api/preflight MUST return state "e429"
    //    and mark DeepSeek disabled with pct: 0
    const pfAfter429Res = await fetch(`${baseUrl}/api/preflight`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Continúa el refactor",
        activeProvider: "opencode",
        previousProvider: "opencode",
        selectedModelId: "opencode/deepseek-v4.1-flash-free",
        estimatedThreadTokens: 6_000,
      }),
    });
    expect(pfAfter429Res.status).toBe(200);
    const pfAfter429 = (await pfAfter429Res.json()) as PreFlightResponse;
    expect(pfAfter429.state).toBe("e429");
    const dsModel = pfAfter429.models.find(
      (m) => m.id === "opencode/deepseek-v4.1-flash-free",
    );
    expect(dsModel?.disabled).toBe(true);
    expect(dsModel?.pct).toBe(0);
    expect(pfAfter429.models[pfAfter429.selectedIndex]?.disabled).toBe(false);

    // 10. POST /api/open-config
    const openRes = await fetch(`${baseUrl}/api/open-config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(openRes.status).toBe(200);
  });

  it("opens opencode.jsonc via openConfigFn and never caches an empty catalog discovery", async () => {
    let callCount = 0;
    const openedPaths: string[] = [];
    const recoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-rec-"));
    const recoveryDbPath = path.join(recoveryDir, "recovery-opencode.db");
    const recoveryConfigPath = path.join(recoveryDir, "recovery-opencode.jsonc");
    fs.writeFileSync(recoveryConfigPath, '{"model":"opencode/deepseek-v4.1-flash-free"}\n', "utf8");

    const recoveryServer = createPreFlightServer({
      host: "127.0.0.1",
      port: 0,
      paths: {
        opencodeDbPath: recoveryDbPath,
        opencodeConfigPath: recoveryConfigPath,
        cacheDir: path.join(recoveryDir, "cache-recovery"),
        stateDir: path.join(recoveryDir, "state-recovery"),
        benchmarkCachePath: path.join(recoveryDir, "cache-recovery", "benchmarks.json"),
        catalogStatePath: path.join(recoveryDir, "cache-recovery", "catalog-state.json"),
        budgetsStatePath: path.join(recoveryDir, "state-recovery", "budgets.json"),
        cooldownsStatePath: path.join(recoveryDir, "state-recovery", "cooldowns.json"),
      },
      execModelsFn: async () => {
        callCount += 1;
        if (callCount <= 2) {
          throw new Error("Simulated cold-start CLI timeout");
        }
        return ["opencode/deepseek-v4.1-flash-free", "nvidia/z-ai/glm-5.3-flash"];
      },
      fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      openConfigFn: async (targetPath) => {
        openedPaths.push(targetPath);
        return { opened: true };
      },
    });

    const started = await recoveryServer.start();
    const url = `http://${started.host}:${started.port}`;

    try {
      // First explicit call fails -> returns empty, MUST NOT cache empty for 30s
      const firstRes = await fetch(`${url}/api/catalog`);
      expect(firstRes.status).toBe(200);

      // Next call immediately retries and returns live models
      const secondRes = await fetch(`${url}/api/catalog`);
      expect(secondRes.status).toBe(200);
      const secondData = (await secondRes.json()) as { models: Array<{ id: string }> };
      expect(secondData.models.length).toBe(2);

      // POST /api/open-config actually invokes OS opener with recoveryConfigPath
      const openRes = await fetch(`${url}/api/open-config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(openRes.status).toBe(200);
      const openJson = (await openRes.json()) as { ok: boolean; opened: boolean; path: string };
      expect(openJson.ok).toBe(true);
      expect(openJson.opened).toBe(true);
      expect(openedPaths).toContain(recoveryConfigPath);

      // Security regression: reject Origin: null (sandboxed iframe / file:// / data:)
      const nullOriginRes = await fetch(`${url}/api/quotas`, {
        headers: { Origin: "null" },
      });
      expect(nullOriginRes.status).toBe(403);

      // Security regression: reject Antigravity models on budget & cooldown APIs
      const agBudgetRes = await fetch(`${url}/api/budgets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "antigravity/gemini-4-neon",
          capPercent: 25,
        }),
      });
      expect(agBudgetRes.status).toBe(400);

      const agCooldownRes = await fetch(`${url}/api/cooldowns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "antigravity/gemini-4-neon",
        }),
      });
      expect(agCooldownRes.status).toBe(400);

      // Security regression: invalid /api/budgets/report status -> 400; missing budget -> 404
      const badReportStatus = await fetch(`${url}/api/budgets/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ budgetId: "nope", status: "bogus" }),
      });
      expect(badReportStatus.status).toBe(400);

      const missingReport = await fetch(`${url}/api/budgets/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: "opencode/deepseek-v4.1-flash-free", status: "exceeded" }),
      });
      expect(missingReport.status).toBe(404);

      // Validation regression: malformed /api/clean-thread does not throw 500
      const malformedClean = await fetch(`${url}/api/clean-thread`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "ok", messages: [{}] }),
      });
      expect(malformedClean.status).toBe(200);
    } finally {
      await recoveryServer.stop();
      fs.rmSync(recoveryDir, { recursive: true, force: true });
    }
  });
});
