import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadBenchmarkCache,
  normalizeModelKey,
  refreshBenchmarks,
  shouldRefreshBenchmarks,
} from "@opencode-preflight/core";
import {
  BENCHMARK_TTL_MS,
  type BenchmarkCacheFile,
  type CatalogModel,
} from "@opencode-preflight/shared";

const SAMPLE_MODELS: CatalogModel[] = [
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
    id: "opencode/big-pickle",
    providerId: "opencode",
    modelId: "big-pickle",
    displayName: "Big Pickle",
    isFree: true,
    contextWindow: 128_000,
    contextWindowK: 128,
    supportsVision: false,
    supportsTools: true,
    supportsReasoning: false,
    source: "opencode-cli",
  },
  {
    id: "opencode/iceman-free",
    providerId: "opencode",
    modelId: "iceman-free",
    displayName: "Iceman Free",
    isFree: true,
    contextWindow: 128_000,
    contextWindowK: 128,
    supportsVision: false,
    supportsTools: true,
    supportsReasoning: false,
    source: "opencode-cli",
  },
];

function createMockFetch(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes("models.dev")) {
      return new Response(
        JSON.stringify({
          opencode: {
            models: {
              "deepseek-v4.1-flash-free": {
                id: "deepseek-v4.1-flash-free",
                name: "DeepSeek V4.1 Flash",
                limit: { context: 128000 },
              },
            },
          },
          zai: {
            models: {
              "glm-5.3-flash": {
                id: "glm-5.3-flash",
                name: "GLM-5.3-Flash",
                limit: { context: 128000 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.includes("swe") || url.includes("swebench")) {
      return new Response(
        JSON.stringify([
          { model: "deepseek-v4.1-flash", score: 66.4 },
          { model: "glm-5.3-flash", score: 59.2 },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.includes("livecodebench")) {
      return new Response(
        JSON.stringify([
          { model: "deepseek-v4.1-flash", pass_at_1: 71.8 },
          { model: "glm-5.3-flash", pass_at_1: 63.5 },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.includes("openrouter")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "deepseek/deepseek-v4.1-flash:free",
              name: "DeepSeek V4.1 Flash",
              context_length: 128000,
            },
            {
              id: "z-ai/glm-5.3-flash",
              name: "GLM-5.3-Flash",
              context_length: 128000,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("public benchmarks auto-refresh (@opencode-preflight/core)", () => {
  let tmpDir: string;
  let cachePath: string;
  const nowMs = Date.UTC(2026, 11, 26, 17, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bench-"));
    cachePath = path.join(tmpDir, "benchmarks.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("normalizeModelKey", () => {
    it("strips provider prefixes and free suffixes consistently", () => {
      expect(normalizeModelKey("opencode/deepseek-v4.1-flash-free")).toBe(
        normalizeModelKey("deepseek/deepseek-v4.1-flash:free"),
      );
      expect(normalizeModelKey("nvidia/z-ai/glm-5.3-flash")).toBe(
        normalizeModelKey("z-ai/glm-5.3-flash"),
      );
      expect(normalizeModelKey("opencode/big-pickle")).toContain("big-pickle");
      expect(
        normalizeModelKey("opencode/nemotron-3.5-super-vl-free"),
      ).toContain("nemotron");
    });
  });

  describe("shouldRefreshBenchmarks", () => {
    it("returns true when cache is missing", () => {
      expect(shouldRefreshBenchmarks(null, "hash-a", nowMs)).toBe(true);
    });

    it("returns true when catalog hash changed", () => {
      const cache: BenchmarkCacheFile = {
        version: 1,
        catalogHash: "hash-a",
        updatedAt: nowMs - 60_000,
        sourcesFetched: {},
        entries: {},
      };
      expect(shouldRefreshBenchmarks(cache, "hash-b", nowMs)).toBe(true);
    });

    it("returns true when cache TTL (>24h) expired", () => {
      const cache: BenchmarkCacheFile = {
        version: 1,
        catalogHash: "hash-a",
        updatedAt: nowMs - BENCHMARK_TTL_MS - 1_000,
        sourcesFetched: {},
        entries: {},
      };
      expect(shouldRefreshBenchmarks(cache, "hash-a", nowMs)).toBe(true);
    });

    it("returns false when hash matches and cache is fresh", () => {
      const cache: BenchmarkCacheFile = {
        version: 3,
        catalogHash: "hash-a",
        updatedAt: nowMs - 60_000,
        sourcesFetched: {},
        entries: {},
      };
      expect(shouldRefreshBenchmarks(cache, "hash-a", nowMs)).toBe(false);
    });

    it("returns true when cache schema version is outdated (< 3)", () => {
      const cache: BenchmarkCacheFile = {
        version: 1,
        catalogHash: "hash-a",
        updatedAt: nowMs - 60_000,
        sourcesFetched: {},
        entries: {},
      };
      expect(shouldRefreshBenchmarks(cache, "hash-a", nowMs)).toBe(true);
    });
  });

  describe("refreshBenchmarks & disk persistence", () => {
    it("matches public benchmark payloads, persists cache, and marks codename models honestly as unranked", async () => {
      const mockFetch = createMockFetch();
      const { cache } = await refreshBenchmarks(SAMPLE_MODELS, "hash-v1", {
        fetchFn: mockFetch,
        cachePath,
      });

      expect(mockFetch).toHaveBeenCalled();
      expect(cache.catalogHash).toBe("hash-v1");
      expect(fs.existsSync(cachePath)).toBe(true);

      const dsEntry = Object.values(cache.entries).find((e) =>
        e.normalizedId.includes("deepseek"),
      );
      expect(dsEntry).toBeDefined();
      expect(dsEntry?.unranked).toBe(false);
      expect(dsEntry?.codingScore).toBeGreaterThan(0);

      // Codename models without public benchmark rankings must be honestly unranked
      const bigPickle = Object.values(cache.entries).find((e) =>
        e.normalizedId.includes("big-pickle"),
      );
      const iceman = Object.values(cache.entries).find((e) =>
        e.normalizedId.includes("iceman"),
      );
      expect(bigPickle?.unranked).toBe(true);
      expect(iceman?.unranked).toBe(true);

      const reloaded = loadBenchmarkCache(cachePath);
      expect(reloaded).not.toBeNull();
      expect(reloaded?.catalogHash).toBe("hash-v1");
      expect(Object.keys(reloaded!.entries).length).toBe(
        Object.keys(cache.entries).length,
      );
    });

    it("falls back gracefully offline when fetchFn rejects without throwing", async () => {
      const failingFetch = vi.fn(async () => {
        throw new Error("ENOTFOUND offline");
      }) as unknown as typeof fetch;

      const { cache } = await refreshBenchmarks(SAMPLE_MODELS, "hash-offline", {
        fetchFn: failingFetch,
        cachePath,
      });

      expect(cache.catalogHash).toBe("hash-offline");
      // Models remain safely represented as unranked instead of crashing
      const bigPickle = Object.values(cache.entries).find((e) =>
        e.normalizedId.includes("big-pickle"),
      );
      expect(bigPickle?.unranked).toBe(true);
    });
  });
});
