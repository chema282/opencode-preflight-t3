import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OVERLAY_JS = "opencode-preflight-overlay.js";
export const OVERLAY_CSS = "opencode-preflight-overlay.css";
export const FRONTEND_META_FILENAME = "frontend-meta.json";

export interface FrontendMeta {
  asarPath: string;
  asarMtimeMs: number;
  asarSize: number;
  overlayHash: string;
  extractedFiles: number;
  updatedAt: string;
}

export interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: number;
  offset?: string | number;
  unpacked?: boolean;
}

export interface PatchFrontendResult {
  synced: boolean;
  reason: "created" | "asar-updated" | "overlay-updated" | "up-to-date";
  asarPath: string;
  frontendDir: string;
  extractedFiles: number;
  meta: FrontendMeta;
}

export function getCandidateAsarPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const p = platform === "win32" ? path.win32 : path.posix;
  const candidates: Array<string | undefined> = [env.T3_CODE_ASAR];

  if (platform === "darwin") {
    candidates.push(
      "/Applications/T3 Code (Beta).app/Contents/Resources/app.asar",
      "/Applications/T3 Code.app/Contents/Resources/app.asar",
      p.join(homeDir, "Applications", "T3 Code (Beta).app", "Contents", "Resources", "app.asar"),
      p.join(homeDir, "Applications", "T3 Code.app", "Contents", "Resources", "app.asar"),
    );
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || p.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    candidates.push(
      p.join(localAppData, "Programs", "T3 Code (Beta)", "resources", "app.asar"),
      p.join(localAppData, "Programs", "T3 Code", "resources", "app.asar"),
      p.join(localAppData, "t3code", "resources", "app.asar"),
      p.join(programFiles, "T3 Code (Beta)", "resources", "app.asar"),
      p.join(programFiles, "T3 Code", "resources", "app.asar"),
    );
  } else {
    candidates.push(
      "/opt/T3 Code (Beta)/resources/app.asar",
      "/opt/T3 Code/resources/app.asar",
      "/usr/lib/t3code/resources/app.asar",
      "/usr/share/t3code/resources/app.asar",
      p.join(homeDir, ".local", "share", "t3code", "resources", "app.asar"),
    );
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of candidates) {
    if (!item) continue;
    const normalized = p.resolve(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }
  return unique;
}

export function findT3CodeAsar(options?: {
  explicitAsarPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string | null {
  if (options?.explicitAsarPath) {
    const resolved = path.resolve(options.explicitAsarPath);
    return fs.existsSync(resolved) ? resolved : null;
  }

  const candidates = getCandidateAsarPaths(
    options?.platform,
    options?.env,
    options?.homeDir,
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_ASAR_FILE_BYTES = 256 * 1024 * 1024;

function readAsarHeader(fd: number): { header: AsarNode; dataOffset: number } {
  const preamble = Buffer.alloc(16);
  const bytesRead = fs.readSync(fd, preamble, 0, 16, 0);
  if (bytesRead < 16) {
    throw new Error("Invalid app.asar archive (header truncated).");
  }
  const headerSize = preamble.readUInt32LE(4);
  const jsonLength = preamble.readUInt32LE(12);
  if (headerSize === 0 || headerSize > MAX_ASAR_HEADER_BYTES || jsonLength === 0 || jsonLength > MAX_ASAR_HEADER_BYTES) {
    throw new Error("Invalid app.asar archive (header size out of bounds).");
  }
  const headerBuf = Buffer.alloc(jsonLength);
  fs.readSync(fd, headerBuf, 0, jsonLength, 16);
  const header = JSON.parse(headerBuf.toString("utf8")) as AsarNode;
  const dataOffset = 8 + headerSize;
  return { header, dataOffset };
}

function extractNode(
  fd: number,
  dataOffset: number,
  node: AsarNode,
  destPath: string,
  rootDest: string = path.resolve(destPath),
): number {
  const resolvedDest = path.resolve(destPath);
  if (resolvedDest !== rootDest && !resolvedDest.startsWith(`${rootDest}${path.sep}`)) {
    throw new Error(`Unsafe path in app.asar archive: ${destPath}`);
  }

  if (node.files && typeof node.files === "object") {
    fs.mkdirSync(resolvedDest, { recursive: true });
    let count = 0;
    for (const [name, child] of Object.entries(node.files)) {
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
        throw new Error(`Unsafe entry name in app.asar archive: ${name}`);
      }
      count += extractNode(fd, dataOffset, child, path.join(resolvedDest, name), rootDest);
    }
    return count;
  }

  if (typeof node.size === "number" && node.offset !== undefined && !node.unpacked) {
    if (!Number.isFinite(node.size) || node.size < 0 || node.size > MAX_ASAR_FILE_BYTES) {
      throw new Error(`Invalid file size in app.asar archive: ${node.size}`);
    }
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    const buf = Buffer.alloc(node.size);
    if (node.size > 0) {
      fs.readSync(fd, buf, 0, node.size, dataOffset + Number(node.offset));
    }
    fs.writeFileSync(resolvedDest, buf);
    return 1;
  }

  return 0;
}

export function computeOverlayHash(overlayDir: string): string {
  const jsPath = path.join(overlayDir, OVERLAY_JS);
  const cssPath = path.join(overlayDir, OVERLAY_CSS);
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(jsPath));
  hash.update(fs.readFileSync(cssPath));
  return hash.digest("hex").slice(0, 16);
}

export function readFrontendMeta(frontendDir: string): FrontendMeta | null {
  const metaPath = path.join(frontendDir, FRONTEND_META_FILENAME);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8")) as FrontendMeta;
  } catch {
    return null;
  }
}

export function extractAndPatchFrontend(options: {
  asarPath: string;
  overlayDir: string;
  frontendDir: string;
  force?: boolean;
}): PatchFrontendResult {
  const { asarPath, overlayDir, frontendDir, force = false } = options;
  const overlayJsSrc = path.join(overlayDir, OVERLAY_JS);
  const overlayCssSrc = path.join(overlayDir, OVERLAY_CSS);

  if (!fs.existsSync(overlayJsSrc) || !fs.existsSync(overlayCssSrc)) {
    throw new Error(`Overlay artifacts missing in ${overlayDir}`);
  }
  if (!fs.existsSync(asarPath)) {
    throw new Error(`T3 Code app.asar not found at ${asarPath}`);
  }

  const stat = fs.statSync(asarPath);
  const overlayHash = computeOverlayHash(overlayDir);
  const existingMeta = readFrontendMeta(frontendDir);

  if (
    !force &&
    existingMeta &&
    existingMeta.asarPath === asarPath &&
    existingMeta.asarMtimeMs === stat.mtimeMs &&
    existingMeta.asarSize === stat.size &&
    existingMeta.overlayHash === overlayHash &&
    fs.existsSync(path.join(frontendDir, "index.html"))
  ) {
    return {
      synced: false,
      reason: "up-to-date",
      asarPath,
      frontendDir,
      extractedFiles: existingMeta.extractedFiles,
      meta: existingMeta,
    };
  }

  const reason: PatchFrontendResult["reason"] = !existingMeta
    ? "created"
    : existingMeta.overlayHash !== overlayHash
      ? "overlay-updated"
      : "asar-updated";

  // Stage in a sibling temp directory so an interrupted write never leaves T3 Code broken
  const parentDir = path.dirname(frontendDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingDir = path.join(parentDir, `.frontend-staging-${process.pid}-${Date.now()}`);

  let extractedFiles = 0;
  // Strictly read-only on T3 Code's app.asar
  const fd = fs.openSync(asarPath, "r");
  try {
    const { header, dataOffset } = readAsarHeader(fd);
    const clientNode =
      header.files?.apps?.files?.server?.files?.dist?.files?.client;
    if (!clientNode || !clientNode.files) {
      throw new Error(
        `Could not locate apps/server/dist/client inside ${asarPath}`,
      );
    }
    fs.mkdirSync(stagingDir, { recursive: true });
    extractedFiles = extractNode(fd, dataOffset, clientNode, stagingDir);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }

  try {
    const targetOverlayDir = path.join(stagingDir, "opencode-preflight");
    fs.mkdirSync(targetOverlayDir, { recursive: true });
    fs.copyFileSync(overlayJsSrc, path.join(targetOverlayDir, OVERLAY_JS));
    fs.copyFileSync(overlayCssSrc, path.join(targetOverlayDir, OVERLAY_CSS));

    const indexPath = path.join(stagingDir, "index.html");
    if (!fs.existsSync(indexPath)) {
      throw new Error(`Extracted index.html missing in ${stagingDir}`);
    }

    const originalHtml = fs.readFileSync(indexPath, "utf8");
    const lastHeadIdx = originalHtml.lastIndexOf("</head>");
    if (lastHeadIdx === -1) {
      throw new Error("Could not find </head> tag in T3 Code index.html.");
    }

    const injection =
      `  <link rel="stylesheet" href="/opencode-preflight/${OVERLAY_CSS}" />\n` +
      `  <script type="module" src="/opencode-preflight/${OVERLAY_JS}"></script>\n`;

    const patchedHtml = originalHtml.includes(`/opencode-preflight/${OVERLAY_JS}`)
      ? originalHtml
      : `${originalHtml.slice(0, lastHeadIdx)}${injection}${originalHtml.slice(lastHeadIdx)}`;
    fs.writeFileSync(indexPath, patchedHtml, "utf8");

    const meta: FrontendMeta = {
      asarPath,
      asarMtimeMs: stat.mtimeMs,
      asarSize: stat.size,
      overlayHash,
      extractedFiles,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(stagingDir, FRONTEND_META_FILENAME),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8",
    );

    // Atomic-safe swap with rollback so T3 Code is never left without a frontend directory
    const backupDir = path.join(parentDir, `.frontend-old-${process.pid}-${Date.now()}`);
    const hadPrevious = fs.existsSync(frontendDir);
    if (hadPrevious) {
      fs.renameSync(frontendDir, backupDir);
    }
    try {
      fs.renameSync(stagingDir, frontendDir);
    } catch (swapErr) {
      if (hadPrevious && fs.existsSync(backupDir) && !fs.existsSync(frontendDir)) {
        try {
          fs.renameSync(backupDir, frontendDir);
        } catch {
          // Best-effort rollback
        }
      }
      throw swapErr;
    }
    if (hadPrevious) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    return {
      synced: true,
      reason,
      asarPath,
      frontendDir,
      extractedFiles,
      meta,
    };
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}
