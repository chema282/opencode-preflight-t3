#!/usr/bin/env node
/**
 * Bundles the self-contained runtime artifacts inside `packages/cli/dist/`:
 * - dist/cli.mjs              (zero-dependency CLI entry point for `npx opencode-preflight`)
 * - dist/bundle/daemon.mjs    (self-contained daemon + core + shared + ws)
 * - dist/bundle/plugin/       (self-contained OpenCode plugin package)
 * - dist/bundle/overlay/      (self-contained T3 Code overlay JS + CSS)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "../..");
const distDir = path.join(cliRoot, "dist");
const bundleDir = path.join(distDir, "bundle");

const ESM_NODE_BANNER =
  'import { createRequire as __opencodePreflightCreateRequire } from "node:module";' +
  'const require = __opencodePreflightCreateRequire(import.meta.url);';

async function main() {
  const overlaySrcDir = path.join(repoRoot, "packages/t3-frontend/dist-overlay");
  const overlayJs = path.join(overlaySrcDir, "opencode-preflight-overlay.js");
  const overlayCss = path.join(overlaySrcDir, "opencode-preflight-overlay.css");

  if (!fs.existsSync(overlayJs) || !fs.existsSync(overlayCss)) {
    throw new Error(
      `Overlay bundle missing in ${overlaySrcDir}. Run \`npm run build --workspace=@opencode-preflight/t3-frontend\` first.`,
    );
  }

  fs.mkdirSync(bundleDir, { recursive: true });

  // 1. Bundle standalone CLI entry point (zero external npm dependencies at runtime)
  await build({
    entryPoints: [path.join(cliRoot, "src/cli.ts")],
    outfile: path.join(distDir, "cli.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "bundle",
    external: ["node:*"],
    logLevel: "warning",
  });
  fs.chmodSync(path.join(distDir, "cli.mjs"), 0o755);

  // 2. Bundle standalone daemon (core + shared + ws + auto-sync)
  await build({
    entryPoints: [path.join(cliRoot, "src/daemon-entry.ts")],
    outfile: path.join(bundleDir, "daemon.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "bundle",
    external: ["node:*"],
    banner: { js: ESM_NODE_BANNER },
    logLevel: "warning",
  });
  fs.chmodSync(path.join(bundleDir, "daemon.mjs"), 0o755);

  // 3. Bundle standalone OpenCode plugin package
  const pluginBundleDir = path.join(bundleDir, "plugin");
  fs.mkdirSync(pluginBundleDir, { recursive: true });
  await build({
    entryPoints: [path.join(repoRoot, "packages/opencode-plugin/src/index.ts")],
    outfile: path.join(pluginBundleDir, "index.js"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "bundle",
    external: ["node:*"],
    logLevel: "warning",
  });

  const pluginPkg = {
    name: "@opencode-preflight/opencode-plugin",
    version: "0.1.0",
    type: "module",
    main: "./index.js",
    exports: {
      ".": "./index.js",
    },
  };
  fs.writeFileSync(
    path.join(pluginBundleDir, "package.json"),
    JSON.stringify(pluginPkg, null, 2) + "\n",
    "utf8",
  );

  // 4. Copy prebuilt T3 Code overlay JS + CSS
  const overlayBundleDir = path.join(bundleDir, "overlay");
  fs.mkdirSync(overlayBundleDir, { recursive: true });
  fs.copyFileSync(overlayJs, path.join(overlayBundleDir, "opencode-preflight-overlay.js"));
  fs.copyFileSync(overlayCss, path.join(overlayBundleDir, "opencode-preflight-overlay.css"));

  const sizes = {
    cli: fs.statSync(path.join(distDir, "cli.mjs")).size,
    daemon: fs.statSync(path.join(bundleDir, "daemon.mjs")).size,
    plugin: fs.statSync(path.join(pluginBundleDir, "index.js")).size,
    overlayJs: fs.statSync(path.join(overlayBundleDir, "opencode-preflight-overlay.js")).size,
    overlayCss: fs.statSync(path.join(overlayBundleDir, "opencode-preflight-overlay.css")).size,
  };

  console.log(
    `[opencode-preflight] Bundled artifacts ready in ${distDir} ` +
      `(cli: ${(sizes.cli / 1024).toFixed(1)} KB, daemon: ${(sizes.daemon / 1024).toFixed(1)} KB, ` +
      `plugin: ${(sizes.plugin / 1024).toFixed(1)} KB, overlay: ${((sizes.overlayJs + sizes.overlayCss) / 1024).toFixed(1)} KB)`,
  );
}

main().catch((err) => {
  console.error("[opencode-preflight] Bundle failed:", err);
  process.exit(1);
});
