#!/usr/bin/env node
/**
 * Builds a ready-to-load Custom Frontend folder (`packages/t3-frontend/dist-t3code/`)
 * for T3 Code Desktop (`View -> Use Custom Frontend...`).
 *
 * Strictly read-only on T3 Code's `app.asar`. Preserves all original T3 Code assets,
 * boot scripts, and hash routing 100% intact, injecting only the self-contained
 * OpenCode Pre-Flight overlay stylesheet and ES module right before `</head>`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const overlayDir = path.join(pkgRoot, "dist-overlay");
const outDir = path.join(pkgRoot, "dist-t3code");

const OVERLAY_JS = "opencode-preflight-overlay.js";
const OVERLAY_CSS = "opencode-preflight-overlay.css";

const CANDIDATE_ASARS = [
  process.env.T3_CODE_ASAR,
  "/opt/T3 Code (Beta)/resources/app.asar",
  "/opt/T3 Code/resources/app.asar",
].filter(Boolean);

function findAsarPath() {
  for (const candidate of CANDIDATE_ASARS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readAsarHeader(fd) {
  const preamble = Buffer.alloc(16);
  fs.readSync(fd, preamble, 0, 16, 0);
  const headerSize = preamble.readUInt32LE(4);
  const jsonLength = preamble.readUInt32LE(12);
  const headerBuf = Buffer.alloc(jsonLength);
  fs.readSync(fd, headerBuf, 0, jsonLength, 16);
  const header = JSON.parse(headerBuf.toString("utf8"));
  const dataOffset = 8 + headerSize;
  return { header, dataOffset };
}

function extractNode(fd, dataOffset, node, destPath) {
  if (node.files && typeof node.files === "object") {
    fs.mkdirSync(destPath, { recursive: true });
    let count = 0;
    for (const [name, child] of Object.entries(node.files)) {
      count += extractNode(fd, dataOffset, child, path.join(destPath, name));
    }
    return count;
  }

  if (typeof node.size === "number" && node.offset !== undefined && !node.unpacked) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const buf = Buffer.alloc(node.size);
    if (node.size > 0) {
      fs.readSync(fd, buf, 0, node.size, dataOffset + Number(node.offset));
    }
    fs.writeFileSync(destPath, buf);
    return 1;
  }

  return 0;
}

function main() {
  const overlayJsSrc = path.join(overlayDir, OVERLAY_JS);
  const overlayCssSrc = path.join(overlayDir, OVERLAY_CSS);

  if (!fs.existsSync(overlayJsSrc) || !fs.existsSync(overlayCssSrc)) {
    console.error(
      `[build-t3-custom-frontend] Overlay bundle missing in ${overlayDir}.\n` +
        `Run \`npm run build --workspace=@opencode-preflight/t3-frontend\` first.`,
    );
    process.exit(1);
  }

  const asarPath = findAsarPath();
  if (!asarPath) {
    console.error(
      `[build-t3-custom-frontend] T3 Code app.asar not found in standard paths.\n` +
        `Checked:\n` +
        CANDIDATE_ASARS.map((p) => `  - ${p}`).join("\n") +
        `\n\nTo generate dist-t3code on another machine:\n` +
        `  1. Set T3_CODE_ASAR="/path/to/T3 Code/resources/app.asar" and re-run this script, OR\n` +
        `  2. Follow packages/t3-frontend/t3code-patch/t3code-v0.1.18-integration.md for a source-fork build.\n` +
        `Overlay artifacts remain ready in ${overlayDir}.`,
    );
    process.exit(1);
  }

  console.log(`[build-t3-custom-frontend] Reading T3 Code frontend from: ${asarPath} (read-only)`);

  const fd = fs.openSync(asarPath, "r");
  let extractedCount = 0;

  try {
    const { header, dataOffset } = readAsarHeader(fd);
    const clientNode = header.files?.apps?.files?.server?.files?.dist?.files?.client;
    if (!clientNode || !clientNode.files) {
      console.error(
        "[build-t3-custom-frontend] Could not locate apps/server/dist/client inside app.asar.",
      );
      process.exit(1);
    }

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    extractedCount = extractNode(fd, dataOffset, clientNode, outDir);
  } finally {
    fs.closeSync(fd);
  }

  const targetOverlayDir = path.join(outDir, "opencode-preflight");
  fs.mkdirSync(targetOverlayDir, { recursive: true });
  fs.copyFileSync(overlayJsSrc, path.join(targetOverlayDir, OVERLAY_JS));
  fs.copyFileSync(overlayCssSrc, path.join(targetOverlayDir, OVERLAY_CSS));

  const indexPath = path.join(outDir, "index.html");
  if (!fs.existsSync(indexPath)) {
    console.error(`[build-t3-custom-frontend] Extracted index.html missing at ${indexPath}`);
    process.exit(1);
  }

  const originalHtml = fs.readFileSync(indexPath, "utf8");
  const injection =
    `    <link rel="stylesheet" href="/opencode-preflight/${OVERLAY_CSS}" />\n` +
    `    <script type="module" src="/opencode-preflight/${OVERLAY_JS}"></script>\n`;

  if (!originalHtml.includes("</head>")) {
    console.error("[build-t3-custom-frontend] Could not find </head> tag in T3 Code index.html.");
    process.exit(1);
  }

  const patchedHtml = originalHtml.includes(`/opencode-preflight/${OVERLAY_JS}`)
    ? originalHtml
    : originalHtml.replace("</head>", `${injection}  </head>`);

  fs.writeFileSync(indexPath, patchedHtml, "utf8");

  console.log(
    `[build-t3-custom-frontend] Ready! Extracted ${extractedCount} T3 Code client files + injected overlay.\n` +
      `Output directory: ${outDir}\n` +
      `In T3 Code Desktop: View -> Use Custom Frontend... -> select ${outDir}\n` +
      `To revert at any time: View -> Restore Bundled Frontend`,
  );
}

main();
