import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packagesDir = path.resolve(__dirname, "../packages");

export default defineConfig({
  resolve: {
    alias: {
      "@opencode-preflight/shared/paths": path.join(packagesDir, "shared/src/paths.ts"),
      "@opencode-preflight/shared": path.join(packagesDir, "shared/src/index.ts"),
      "@opencode-preflight/core": path.join(packagesDir, "core/src/index.ts"),
      "@opencode-preflight/opencode-plugin": path.join(packagesDir, "opencode-plugin/src/index.ts"),
      "@opencode-preflight/t3-frontend": path.join(packagesDir, "t3-frontend/src/index.ts"),
    },
  },
  test: {
    globals: true,
    environment: "node",
    environmentMatchGlobs: [
      ["ui/**", "jsdom"],
      ["**/*.test.tsx", "jsdom"],
    ],
    include: [
      "unit/**/*.test.ts",
      "integration/**/*.test.ts",
      "security/**/*.test.ts",
      "ui/**/*.test.tsx",
    ],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
