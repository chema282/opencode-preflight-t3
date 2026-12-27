import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertSafeSql,
  computeQuotaRemainingEstimate,
  readOpenCodeDbMetrics,
} from "@opencode-preflight/core";
import { FORBIDDEN_OPENCODE_DB_TABLES } from "@opencode-preflight/shared";

const CANARY_TOKEN = "CANARY_SECRET_TOKEN_NEVER_LEAK_9f8e7d";

function createFixtureDb(dbPath: string, nowMs: number): void {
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
      provider TEXT NOT NULL,
      token TEXT NOT NULL
    );

    CREATE TABLE env_secret (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE account (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL
    );

    CREATE TABLE control_account (
      id TEXT PRIMARY KEY,
      api_key TEXT NOT NULL
    );
  `);

  // Plant canary secrets in forbidden tables
  db.prepare("INSERT INTO credential (id, provider, token) VALUES (?, ?, ?)").run(
    "cred-1",
    "opencode",
    CANARY_TOKEN,
  );
  db.prepare("INSERT INTO env_secret (name, value) VALUES (?, ?)").run(
    "API_KEY",
    CANARY_TOKEN,
  );
  db.prepare("INSERT INTO account (id, email) VALUES (?, ?)").run(
    "acc-1",
    "canary@example.invalid",
  );
  db.prepare("INSERT INTO control_account (id, api_key) VALUES (?, ?)").run(
    "ctrl-1",
    CANARY_TOKEN,
  );

  db.prepare(
    "INSERT INTO session_v2 (id, project_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("sess-1", "proj-1", "/tmp/demo", "Refactor C++", nowMs - 3600_000, nowMs);

  const insertMsg = db.prepare(
    "INSERT INTO session_message (id, session_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
  );

  // Two healthy assistant turns for opencode/deepseek-v4.1-flash-free
  insertMsg.run(
    "msg-1",
    "sess-1",
    "assistant",
    JSON.stringify({
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      tokens: {
        input: 12_000,
        output: 2_000,
        reasoning: 1_000,
        cache: { read: 40_000, write: 2_000 },
      },
      time: {
        created: nowMs - 600_000,
        firstToken: nowMs - 599_200, // 800ms TTFT
        completed: nowMs - 594_000,  // 6000ms duration
      },
      finish: "stop",
    }),
    nowMs - 600_000,
    nowMs - 594_000,
  );

  insertMsg.run(
    "msg-2",
    "sess-1",
    "assistant",
    JSON.stringify({
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      tokens: {
        input: 18_000,
        output: 3_000,
        cache: { read: 20_000, write: 0 },
      },
      time: {
        created: nowMs - 300_000,
        firstToken: nowMs - 299_000, // 1000ms TTFT
        completed: nowMs - 292_000,  // 8000ms duration
      },
      finish: "stop",
    }),
    nowMs - 300_000,
    nowMs - 292_000,
  );

  // One recent 429 provider.free-limit error for opencode/deepseek-v4.1-flash-free
  insertMsg.run(
    "msg-3",
    "sess-1",
    "idle",
    JSON.stringify({
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      error: {
        type: "provider.free-limit",
        statusCode: 429,
        message: "Free quota exhausted, retry later",
      },
      time: {
        created: nowMs - 60_000,
        completed: nowMs - 59_500,
      },
    }),
    nowMs - 60_000,
    nowMs - 59_500,
  );

  // Healthy turn for nvidia/z-ai/glm-5.3-flash
  insertMsg.run(
    "msg-4",
    "sess-1",
    "assistant",
    JSON.stringify({
      providerID: "nvidia",
      modelID: "z-ai/glm-5.3-flash",
      tokens: {
        input: 5_000,
        output: 1_000,
        cache: { read: 0, write: 0 },
      },
      time: {
        created: nowMs - 180_000,
        firstToken: nowMs - 179_500, // 500ms TTFT
        completed: nowMs - 177_000,  // 3000ms duration
      },
      finish: "stop",
    }),
    nowMs - 180_000,
    nowMs - 177_000,
  );

  db.close();
}

describe("opencode.db read-only metrics guard (@opencode-preflight/core)", () => {
  let tmpDir: string;
  let dbPath: string;
  const nowMs = Date.UTC(2026, 11, 26, 17, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-db-"));
    dbPath = path.join(tmpDir, "opencode.db");
    createFixtureDb(dbPath, nowMs);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("assertSafeSql", () => {
    it("allows safe read-only SELECT queries against session_message and session_v2", () => {
      expect(() =>
        assertSafeSql(
          "SELECT id, session_id, type, data, time_created FROM session_message WHERE type IN ('assistant', 'idle')",
        ),
      ).not.toThrow();
      expect(() =>
        assertSafeSql("SELECT id, title, time_updated FROM session_v2 LIMIT 50"),
      ).not.toThrow();
    });

    it("rejects every forbidden secret/account table", () => {
      for (const table of FORBIDDEN_OPENCODE_DB_TABLES) {
        expect(() => assertSafeSql(`SELECT * FROM ${table}`)).toThrow();
        expect(() => assertSafeSql(`SELECT id FROM main.${table} LIMIT 1`)).toThrow();
      }
      expect(() => assertSafeSql("SELECT token FROM credential")).toThrow();
      expect(() => assertSafeSql("SELECT value FROM env_secret")).toThrow();
      expect(() => assertSafeSql("SELECT * FROM account")).toThrow();
      expect(() => assertSafeSql("SELECT * FROM control_account")).toThrow();
    });

    it("rejects mutating SQL statements (INSERT, UPDATE, DELETE, DROP, ALTER)", () => {
      expect(() =>
        assertSafeSql("UPDATE session_message SET data = '{}' WHERE id = '1'"),
      ).toThrow();
      expect(() =>
        assertSafeSql("DELETE FROM session_message WHERE id = '1'"),
      ).toThrow();
      expect(() =>
        assertSafeSql("INSERT INTO session_v2 (id) VALUES ('x')"),
      ).toThrow();
      expect(() => assertSafeSql("DROP TABLE session_message")).toThrow();
      expect(() =>
        assertSafeSql("ALTER TABLE session_message ADD COLUMN x TEXT"),
      ).toThrow();
    });
  });

  describe("readOpenCodeDbMetrics", () => {
    it("aggregates tokens, cache read weighting, TTFT/duration medians, success rate, and 429 cooldown calibration", () => {
      const metrics = readOpenCodeDbMetrics(dbPath, { nowMs });

      // Never leaks any canary secret string
      const serialized = JSON.stringify(Object.values(metrics));
      expect(serialized).not.toContain(CANARY_TOKEN);
      expect(serialized).not.toContain("canary@example.invalid");

      const ds =
        metrics["opencode/deepseek-v4.1-flash-free"] ??
        metrics["deepseek-v4.1-flash-free"];
      expect(ds).toBeDefined();
      expect(ds?.sampleCount).toBe(2);
      // Tokens used must include input + output + weighted cache read (> 35k)
      expect(ds!.windowTokensUsed).toBeGreaterThan(35_000);
      // Median TTFT of [800, 1000] = 900ms; duration of [6000, 8000] = 7000ms
      expect(ds?.medianTtftMs).toBeGreaterThanOrEqual(800);
      expect(ds?.medianTtftMs).toBeLessThanOrEqual(1_000);
      expect(ds?.medianDurationMs).toBeGreaterThanOrEqual(6_000);
      expect(ds?.medianDurationMs).toBeLessThanOrEqual(8_000);
      expect(ds?.successRate).toBeDefined();
      expect(ds!.successRate!).toBeGreaterThan(0);
      expect(ds!.successRate!).toBeLessThanOrEqual(1);

      // 429 free-limit auto-calibration
      expect(ds?.rateLimitHits).toBeGreaterThanOrEqual(1);
      expect(ds?.calibratedFrom429).toBe(true);
      expect(ds?.inCooldown).toBe(true);
      expect(ds?.cooldownMinutesRemaining).toBeGreaterThan(0);
      expect(ds?.remainingPct).toBe(0);

      const glm =
        metrics["nvidia/z-ai/glm-5.3-flash"] ??
        metrics["z-ai/glm-5.3-flash"];
      expect(glm).toBeDefined();
      expect(glm?.sampleCount).toBe(1);
      expect(glm?.inCooldown).toBe(false);
      // Uncalibrated free model without a real quota API reports zero invented %
      expect(glm?.hasRealQuota).toBe(false);
      expect(glm?.remainingPct).toBe(0);
      expect(glm?.medianTtftMs).toBe(500);
      expect(glm?.medianDurationMs).toBe(3_000);
      expect(glm?.successRate).toBe(1);
    });

    it("ignores stale 429 calibrations older than the rolling window", () => {
      const oldAt = nowMs - 3 * 24 * 60 * 60 * 1000;
      const db = new DatabaseSync(dbPath);
      const row = db
        .prepare("SELECT data FROM session_message WHERE id = 'msg-3'")
        .get() as { data: string };
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      parsed.time = { created: oldAt, completed: oldAt + 500 };
      db.prepare(
        "UPDATE session_message SET time_created = ?, time_updated = ?, data = ? WHERE id = 'msg-3'",
      ).run(oldAt, oldAt + 500, JSON.stringify(parsed));
      db.close();

      const metrics = readOpenCodeDbMetrics(dbPath, { nowMs });
      const ds =
        metrics["opencode/deepseek-v4.1-flash-free"] ??
        metrics["deepseek-v4.1-flash-free"];
      expect(ds).toBeDefined();
      // Historical hit is still counted, but it no longer calibrates today's ceiling
      expect(ds?.rateLimitHits).toBe(1);
      expect(ds?.calibratedFrom429).toBe(false);
      expect(ds?.hasRealQuota).toBe(false);
      expect(ds?.inCooldown).toBe(false);
      expect(ds?.estimatedExhausted).toBe(false);
      expect(ds?.remainingPct).toBe(0);
    });

    it("does not fail when opencode.db does not exist", () => {
      const missingPath = path.join(tmpDir, "does-not-exist.db");
      const metrics = readOpenCodeDbMetrics(missingPath, { nowMs });
      expect(Object.keys(metrics)).toHaveLength(0);
    });

    it("never modifies opencode.db (read-only access)", () => {
      const before = fs.statSync(dbPath);
      readOpenCodeDbMetrics(dbPath, { nowMs });
      const after = fs.statSync(dbPath);
      expect(after.size).toBe(before.size);
    });
  });
});

describe("computeQuotaRemainingEstimate", () => {
  it("never fakes a 1% floor when the local ceiling is surpassed without a 429", () => {
    expect(computeQuotaRemainingEstimate(1_665_141, 250_000, false)).toEqual({
      remainingPct: 0,
      estimatedExhausted: true,
    });
    expect(computeQuotaRemainingEstimate(300_000, 250_000, false)).toEqual({
      remainingPct: 0,
      estimatedExhausted: true,
    });
  });

  it("keeps real estimates and zeroes out active cooldowns", () => {
    expect(computeQuotaRemainingEstimate(0, 750_000, false)).toEqual({
      remainingPct: 100,
      estimatedExhausted: false,
    });
    expect(computeQuotaRemainingEstimate(250_000, 1_000_000, false)).toEqual({
      remainingPct: 75,
      estimatedExhausted: false,
    });
    // 1% remaining is still a genuine estimate (not exhausted)
    expect(computeQuotaRemainingEstimate(740_000, 750_000, false)).toEqual({
      remainingPct: 1,
      estimatedExhausted: false,
    });
    expect(computeQuotaRemainingEstimate(10_000, 250_000, true)).toEqual({
      remainingPct: 0,
      estimatedExhausted: false,
    });
  });
});
