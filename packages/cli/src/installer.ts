import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";
import {
  extractAndPatchFrontend,
  findT3CodeAsar,
  getCandidateAsarPaths,
  OVERLAY_CSS,
  OVERLAY_JS,
  readFrontendMeta,
  type PatchFrontendResult,
} from "./asar.js";
import {
  getRegisteredPreFlightPlugins,
  registerPluginInOpencodeConfig,
  removePluginFromOpencodeConfig,
  type OpencodePluginConfigResult,
} from "./opencodeConfig.js";
import {
  getBackgroundServiceStatus,
  installBackgroundService,
  uninstallBackgroundService,
  type ServiceInstallResult,
  type ServiceStatus,
} from "./service.js";
import {
  clearT3CustomFrontend,
  getT3CustomFrontendDir,
  setT3CustomFrontend,
  type T3DesktopSettingsResult,
} from "./t3Settings.js";

export interface InstallOptions {
  homeDir?: string;
  installDir?: string;
  bundleDir?: string;
  asarPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  t3SettingsPath?: string;
  opencodeConfigPath?: string;
  skipService?: boolean;
  skipHealthCheck?: boolean;
  dryRunServiceCommands?: boolean;
  forceFrontend?: boolean;
}

export interface InstallResult {
  installDir: string;
  daemonPath: string;
  pluginDir: string;
  frontendDir: string | null;
  asarPath: string | null;
  frontendPatch: PatchFrontendResult | null;
  t3Settings: T3DesktopSettingsResult | null;
  opencodeConfig: OpencodePluginConfigResult;
  service: ServiceInstallResult | null;
  daemonHealthy: boolean;
  warnings: string[];
}

export interface UninstallOptions {
  homeDir?: string;
  installDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  t3SettingsPath?: string;
  opencodeConfigPath?: string;
  purge?: boolean;
  dryRunServiceCommands?: boolean;
}

export interface UninstallResult {
  installDir: string;
  removedInstallDir: boolean;
  t3Settings: T3DesktopSettingsResult;
  opencodeConfig: OpencodePluginConfigResult;
  removedServiceUnit: string | null;
  purgedCacheDir: boolean;
  purgedStateDir: boolean;
}

export interface PreFlightStatusReport {
  installDir: string;
  installed: boolean;
  daemonHealthy: boolean;
  daemonHealthPayload: Record<string, unknown> | null;
  service: ServiceStatus;
  t3CustomFrontendDir: string | null;
  t3AsarPath: string | null;
  frontendSyncedWithAsar: boolean | null;
  registeredPlugins: string[];
}

export function resolveInstallDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  return env.OPENCODE_PREFLIGHT_INSTALL_DIR || path.join(homeDir, ".opencode-preflight");
}

export function resolveDefaultBundleDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  // Both dist/cli.mjs and dist/installer.js live inside packages/cli/dist/
  const candidateInDist = path.join(currentDir, "bundle");
  if (fs.existsSync(candidateInDist)) {
    return candidateInDist;
  }
  return path.resolve(currentDir, "..", "dist", "bundle");
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export async function probeDaemonHealth(
  port: number = DEFAULT_DAEMON_PORT,
  timeoutMs: number = 1200,
): Promise<{ ok: boolean; payload: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${DEFAULT_DAEMON_HOST}:${port}/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, payload: null };
    const payload = (await res.json()) as Record<string, unknown>;
    return { ok: Boolean(payload?.ok), payload };
  } catch {
    return { ok: false, payload: null };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForDaemonHealth(
  port: number = DEFAULT_DAEMON_PORT,
  maxWaitMs: number = 4000,
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const { ok } = await probeDaemonHealth(port, 600);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

export function checkNodeCompatibility(version: string = process.versions.node): {
  supported: boolean;
  version: string;
} {
  const [majorStr, minorStr] = version.split(".");
  const major = Number(majorStr ?? 0);
  const minor = Number(minorStr ?? 0);
  const supported = major > 22 || (major === 22 && minor >= 5);
  return { supported, version };
}

export async function installPreFlight(
  options: InstallOptions = {},
): Promise<InstallResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const installDir = options.installDir ?? resolveInstallDir(env, homeDir);
  const bundleDir = options.bundleDir ?? resolveDefaultBundleDir();
  const warnings: string[] = [];

  const srcDaemon = path.join(bundleDir, "daemon.mjs");
  const srcOverlayDir = path.join(bundleDir, "overlay");
  const srcPluginDir = path.join(bundleDir, "plugin");

  if (!fs.existsSync(srcDaemon)) {
    throw new Error(`Bundled daemon missing at ${srcDaemon}. Run build first.`);
  }
  if (
    !fs.existsSync(path.join(srcOverlayDir, OVERLAY_JS)) ||
    !fs.existsSync(path.join(srcOverlayDir, OVERLAY_CSS))
  ) {
    throw new Error(`Bundled overlay missing in ${srcOverlayDir}. Run build first.`);
  }
  if (!fs.existsSync(path.join(srcPluginDir, "index.js"))) {
    throw new Error(`Bundled OpenCode plugin missing in ${srcPluginDir}. Run build first.`);
  }

  // 1. Copy pre-bundled runtime artifacts into ~/.opencode-preflight/
  fs.mkdirSync(installDir, { recursive: true });
  const daemonPath = path.join(installDir, "daemon.mjs");
  const overlayDir = path.join(installDir, "overlay");
  const pluginDir = path.join(installDir, "plugin");
  const frontendDir = path.join(installDir, "frontend");

  fs.copyFileSync(srcDaemon, daemonPath);
  fs.rmSync(overlayDir, { recursive: true, force: true });
  copyDirRecursive(srcOverlayDir, overlayDir);
  fs.rmSync(pluginDir, { recursive: true, force: true });
  copyDirRecursive(srcPluginDir, pluginDir);

  // 2. Locate T3 Code app.asar and generate patched custom frontend (read-only on app.asar)
  const asarPath = findT3CodeAsar({
    explicitAsarPath: options.asarPath,
    platform,
    env,
    homeDir,
  });

  let frontendPatch: PatchFrontendResult | null = null;
  let t3Settings: T3DesktopSettingsResult | null = null;

  if (asarPath) {
    frontendPatch = extractAndPatchFrontend({
      asarPath,
      overlayDir,
      frontendDir,
      force: options.forceFrontend ?? true,
    });
    // 3. Point T3 Code desktop-settings.json to ~/.opencode-preflight/frontend
    t3Settings = setT3CustomFrontend(frontendDir, {
      settingsPath: options.t3SettingsPath,
      env,
      homeDir,
    });
  } else {
    const checked = getCandidateAsarPaths(platform, env, homeDir);
    warnings.push(
      `T3 Code app.asar no encontrado automáticamente (revisado: ${checked.join(", ")}). ` +
        `Puedes pasar --asar "/ruta/a/app.asar" y volver a ejecutar install.`,
    );
  }

  // 4. Register plugin in ~/.config/opencode/opencode.jsonc
  const opencodeConfig = registerPluginInOpencodeConfig(pluginDir, {
    configPath: options.opencodeConfigPath,
    env,
    homeDir,
  });

  // 5. Install & start background OS service (0 terminals)
  let service: ServiceInstallResult | null = null;
  if (!options.skipService) {
    service = installBackgroundService({
      installDir,
      daemonScriptPath: daemonPath,
      platform,
      homeDir,
      env,
      nodeExecPath: options.nodeExecPath,
      dryRunServiceCommands: options.dryRunServiceCommands,
    });
  }

  // 6. Verify daemon responds on 127.0.0.1:47891
  const envPort = Number(env.OPENCODE_PREFLIGHT_PORT);
  const port =
    Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
      ? envPort
      : DEFAULT_DAEMON_PORT;

  const daemonHealthy =
    options.skipService || options.skipHealthCheck || options.dryRunServiceCommands
      ? false
      : await waitForDaemonHealth(port, 4500);

  if (!options.skipService && !options.skipHealthCheck && !options.dryRunServiceCommands && !daemonHealthy) {
    warnings.push(
      `El servicio se instaló, pero el daemon aún no respondió en http://${DEFAULT_DAEMON_HOST}:${port}/health. ` +
        `Revisa el log en ${path.join(installDir, "daemon.log")}.`,
    );
  }

  return {
    installDir,
    daemonPath,
    pluginDir,
    frontendDir: asarPath ? frontendDir : null,
    asarPath,
    frontendPatch,
    t3Settings,
    opencodeConfig,
    service,
    daemonHealthy,
    warnings,
  };
}

export function uninstallPreFlight(
  options: UninstallOptions = {},
): UninstallResult {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const installDir = options.installDir ?? resolveInstallDir(env, homeDir);

  // 1. Stop & remove background OS service
  const svc = uninstallBackgroundService({
    installDir,
    platform,
    homeDir,
    env,
    dryRunServiceCommands: options.dryRunServiceCommands,
  });

  // 2. Clear customFrontend from T3 Code desktop-settings.json (restores bundled frontend)
  const t3Settings = clearT3CustomFrontend({
    settingsPath: options.t3SettingsPath,
    env,
    homeDir,
    onlyIfMatchesPreFlight: true,
    expectedFrontendDir: path.join(installDir, "frontend"),
  });

  // 3. Remove plugin entry from ~/.config/opencode/opencode.jsonc
  const opencodeConfig = removePluginFromOpencodeConfig({
    configPath: options.opencodeConfigPath,
    env,
    homeDir,
  });

  // 4. Remove ~/.opencode-preflight/
  let removedInstallDir = false;
  if (fs.existsSync(installDir)) {
    fs.rmSync(installDir, { recursive: true, force: true });
    removedInstallDir = true;
  }

  // 5. Optional purge of cache + state
  let purgedCacheDir = false;
  let purgedStateDir = false;
  if (options.purge) {
    const paths = resolvePreFlightPaths(env, homeDir);
    if (fs.existsSync(paths.cacheDir)) {
      fs.rmSync(paths.cacheDir, { recursive: true, force: true });
      purgedCacheDir = true;
    }
    if (fs.existsSync(paths.stateDir)) {
      fs.rmSync(paths.stateDir, { recursive: true, force: true });
      purgedStateDir = true;
    }
  }

  return {
    installDir,
    removedInstallDir,
    t3Settings,
    opencodeConfig,
    removedServiceUnit: svc.removedUnitPath,
    purgedCacheDir,
    purgedStateDir,
  };
}

export function syncPreFlightFrontend(options?: {
  installDir?: string;
  asarPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  force?: boolean;
}): PatchFrontendResult | null {
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const installDir = options?.installDir ?? resolveInstallDir(env, homeDir);
  const overlayDir = path.join(installDir, "overlay");
  const frontendDir = path.join(installDir, "frontend");

  if (!fs.existsSync(path.join(overlayDir, OVERLAY_JS))) {
    return null;
  }

  const existingMeta = readFrontendMeta(frontendDir);
  const asarPath =
    findT3CodeAsar({
      explicitAsarPath: options?.asarPath ?? existingMeta?.asarPath,
      platform,
      env,
      homeDir,
    }) ?? findT3CodeAsar({ platform, env, homeDir });

  if (!asarPath) return null;

  return extractAndPatchFrontend({
    asarPath,
    overlayDir,
    frontendDir,
    force: options?.force ?? false,
  });
}

export async function getPreFlightStatus(options?: {
  homeDir?: string;
  installDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  t3SettingsPath?: string;
  opencodeConfigPath?: string;
}): Promise<PreFlightStatusReport> {
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const installDir = options?.installDir ?? resolveInstallDir(env, homeDir);
  const installed = fs.existsSync(path.join(installDir, "daemon.mjs"));

  const envPort = Number(env.OPENCODE_PREFLIGHT_PORT);
  const port =
    Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
      ? envPort
      : DEFAULT_DAEMON_PORT;

  const health = await probeDaemonHealth(port, 1000);
  const service = getBackgroundServiceStatus({ platform, homeDir, env, installDir });
  const t3CustomFrontendDir = getT3CustomFrontendDir({
    settingsPath: options?.t3SettingsPath,
    env,
    homeDir,
  });
  const meta = readFrontendMeta(path.join(installDir, "frontend"));
  const t3AsarPath =
    findT3CodeAsar({
      explicitAsarPath: meta?.asarPath,
      platform,
      env,
      homeDir,
    }) ?? findT3CodeAsar({ platform, env, homeDir });
  const registeredPlugins = getRegisteredPreFlightPlugins({
    configPath: options?.opencodeConfigPath,
    env,
    homeDir,
  });

  let frontendSyncedWithAsar: boolean | null = null;
  if (meta && t3AsarPath && fs.existsSync(t3AsarPath)) {
    const stat = fs.statSync(t3AsarPath);
    frontendSyncedWithAsar =
      meta.asarPath === t3AsarPath &&
      meta.asarMtimeMs === stat.mtimeMs &&
      meta.asarSize === stat.size;
  }

  return {
    installDir,
    installed,
    daemonHealthy: health.ok,
    daemonHealthPayload: health.payload,
    service,
    t3CustomFrontendDir,
    t3AsarPath,
    frontendSyncedWithAsar,
    registeredPlugins,
  };
}
