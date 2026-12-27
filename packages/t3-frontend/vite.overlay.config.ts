import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

/**
 * Builds a self-contained ES module overlay + stylesheet for T3 Code Desktop (`View -> Use Custom Frontend...`).
 * React and ReactDOM are bundled inside so the overlay mounts cleanly alongside T3 Code's own runtime
 * without external imports or version conflicts.
 */
export default defineConfig({
  plugins: [react()],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  resolve: {
    alias: {
      "@opencode-preflight/shared": path.resolve(__dirname, "../shared/src/index.ts"),
    },
  },
  build: {
    outDir: "dist-overlay",
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, "src/overlay-entry.tsx"),
      name: "OpenCodePreFlightOverlay",
      formats: ["es"],
      fileName: () => "opencode-preflight-overlay.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith(".css")) {
            return "opencode-preflight-overlay.css";
          }
          return "assets/[name]-[hash][extname]";
        },
      },
    },
  },
});
