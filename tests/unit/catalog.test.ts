import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeCatalogHash,
  isCodingChatModel,
  loadDynamicCatalog,
} from "@opencode-preflight/core";

const REAL_OPENCODE_MODELS_OUTPUT = [
  "opencode/deepseek-v4.1-flash-free",
  "opencode/hy4-flash-free",
  "opencode/flint-v1.1-free",
  "opencode/iceman-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/big-pickle",
  "nvidia/z-ai/glm-5.3-flash",
  "nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3",
  "nvidia/nvidia/riva-translate-4b-instruct-v2",
  "nvidia/nvidia/ising-calibration-1.5-31b",
];

describe("dynamic catalog (@opencode-preflight/core)", () => {
  let tmpDir: string;
  let catalogStatePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-catalog-"));
    catalogStatePath = path.join(tmpDir, "catalog-state.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("isCodingChatModel", () => {
    it("keeps coding and chat models from OpenCode and NVIDIA", () => {
      expect(isCodingChatModel("opencode/deepseek-v4.1-flash-free")).toBe(true);
      expect(isCodingChatModel("opencode/big-pickle")).toBe(true);
      expect(isCodingChatModel("opencode/hy4-flash-free")).toBe(true);
      expect(isCodingChatModel("opencode/iceman-free")).toBe(true);
      expect(isCodingChatModel("opencode/nemotron-3.5-super-vl-free")).toBe(true);
      expect(isCodingChatModel("nvidia/z-ai/glm-5.3-flash")).toBe(true);
    });

    it("filters out safety-guard, translation, and calibration auxiliary models", () => {
      expect(
        isCodingChatModel("nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3"),
      ).toBe(false);
      expect(
        isCodingChatModel("nvidia/nvidia/riva-translate-4b-instruct-v2"),
      ).toBe(false);
      expect(
        isCodingChatModel("nvidia/nvidia/ising-calibration-1.5-31b"),
      ).toBe(false);
    });
  });

  describe("computeCatalogHash", () => {
    it("is deterministic for the same set of model IDs regardless of input order", () => {
      const a = computeCatalogHash([
        "opencode/deepseek-v4.1-flash-free",
        "opencode/big-pickle",
        "nvidia/z-ai/glm-5.3-flash",
      ]);
      const b = computeCatalogHash([
        "nvidia/z-ai/glm-5.3-flash",
        "opencode/deepseek-v4.1-flash-free",
        "opencode/big-pickle",
      ]);
      expect(a).toBeTruthy();
      expect(a).toBe(b);
    });

    it("changes when a model is added or removed", () => {
      const base = ["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"];
      const hashBase = computeCatalogHash(base);
      const hashAdded = computeCatalogHash([...base, "opencode/iceman-free"]);
      const hashRemoved = computeCatalogHash(["opencode/deepseek-v4.1-flash-free"]);

      expect(hashAdded).not.toBe(hashBase);
      expect(hashRemoved).not.toBe(hashBase);
      expect(hashAdded).not.toBe(hashRemoved);
    });
  });

  describe("loadDynamicCatalog", () => {
    it("filters non-coding auxiliary models and loads valid OpenCode/NVIDIA coding models", async () => {
      const execModelsFn = vi.fn(async () => REAL_OPENCODE_MODELS_OUTPUT);

      const result = await loadDynamicCatalog({
        execModelsFn,
        catalogStatePath,
      });

      const ids = result.models.map((m) => m.id);
      expect(ids).toContain("opencode/deepseek-v4.1-flash-free");
      expect(ids).toContain("opencode/big-pickle");
      expect(ids).toContain("nvidia/z-ai/glm-5.3-flash");

      expect(ids).not.toContain("nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3");
      expect(ids).not.toContain("nvidia/nvidia/riva-translate-4b-instruct-v2");
      expect(ids).not.toContain("nvidia/nvidia/ising-calibration-1.5-31b");

      expect(result.hash).toBeTruthy();
      expect(execModelsFn).toHaveBeenCalledTimes(1);
    });

    it("reports unchanged hash on repeat load and detects added/removed models", async () => {
      const initialList = [
        "opencode/deepseek-v4.1-flash-free",
        "opencode/big-pickle",
        "nvidia/z-ai/glm-5.3-flash",
      ];

      const first = await loadDynamicCatalog({
        execModelsFn: async () => initialList,
        catalogStatePath,
      });
      expect(first.changed).toBe(true);

      const second = await loadDynamicCatalog({
        execModelsFn: async () => initialList,
        catalogStatePath,
      });
      expect(second.changed).toBe(false);
      expect(second.added).toEqual([]);
      expect(second.removed).toEqual([]);
      expect(second.hash).toBe(first.hash);

      const updatedList = [
        "opencode/deepseek-v4.1-flash-free",
        "nvidia/z-ai/glm-5.3-flash",
        "opencode/iceman-free",
      ];

      const third = await loadDynamicCatalog({
        execModelsFn: async () => updatedList,
        catalogStatePath,
      });
      expect(third.changed).toBe(true);
      expect(third.added).toEqual(["opencode/iceman-free"]);
      expect(third.removed).toEqual(["opencode/big-pickle"]);
      expect(third.hash).not.toBe(first.hash);
    });

    it("merges hostCatalog entries without losing dynamic CLI metadata", async () => {
      const result = await loadDynamicCatalog({
        execModelsFn: async () => ["opencode/deepseek-v4.1-flash-free"],
        hostCatalog: [
          {
            id: "opencode/nemotron-3.5-super-vl-free",
            displayName: "Nemotron 3.5 Super VL",
            contextWindow: 131072,
            supportsVision: true,
            isFree: true,
          },
        ],
        catalogStatePath,
      });

      const vlModel = result.models.find(
        (m) => m.id === "opencode/nemotron-3.5-super-vl-free",
      );
      expect(vlModel).toBeDefined();
      expect(vlModel?.supportsVision).toBe(true);
      expect(vlModel?.contextWindowK).toBeGreaterThanOrEqual(128);
    });

    it("never drops -free or nvidia/* models when models.dev cross-provider fallback has paid cost", async () => {
      const modelsDevWithPaidCrossProvider = {
        deepseek: {
          models: {
            "deepseek-v4.1-flash": {
              name: "DeepSeek V4.1 Flash",
              cost: { input: 0.28, output: 0.42 },
              limit: { context: 131072 },
            },
          },
        },
        zai: {
          models: {
            "glm-5.3-flash": {
              name: "GLM-5.3-Flash",
              cost: { input: 0.5, output: 1.0 },
              limit: { context: 200000 },
            },
          },
        },
      };

      const res = await loadDynamicCatalog({
        execModelsFn: async () => [
          "opencode/deepseek-v4.1-flash-free",
          "nvidia/z-ai/glm-5.3-flash",
        ],
        modelsDevData: modelsDevWithPaidCrossProvider,
        onlyFree: true,
        catalogStatePath,
      });

      expect(res.models.map((m) => m.id)).toEqual([
        "opencode/deepseek-v4.1-flash-free",
        "nvidia/z-ai/glm-5.3-flash",
      ]);
    });

    it("falls back to last-known-good catalog-state.json on CLI failure without wiping disk state", async () => {
      const first = await loadDynamicCatalog({
        execModelsFn: async () => [
          "opencode/deepseek-v4.1-flash-free",
          "nvidia/z-ai/glm-5.3-flash",
        ],
        onlyFree: true,
        catalogStatePath,
      });
      expect(first.models).toHaveLength(2);

      // Simulate cold-start CLI failure
      const failed = await loadDynamicCatalog({
        execModelsFn: async () => {
          throw new Error("ETIMEDOUT");
        },
        onlyFree: true,
        catalogStatePath,
      });
      expect(failed.cliFailed).toBe(true);
      expect(failed.fromFallback).toBe(true);
      expect(failed.models).toHaveLength(2);
      expect(failed.changed).toBe(false);
    });

    it("rejects Antigravity IDs if ever passed via hostCatalog", async () => {
      const res = await loadDynamicCatalog({
        execModelsFn: async () => ["opencode/deepseek-v4.1-flash-free"],
        hostCatalog: [
          { id: "antigravity/gemini-4-neon", displayName: "Gemini 4 Neon", isFree: true },
        ],
        onlyFree: true,
        catalogStatePath,
      });
      expect(res.models.some((m) => m.id.includes("antigravity"))).toBe(false);
    });
  });
});
