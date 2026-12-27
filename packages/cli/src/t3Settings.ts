import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface T3DesktopSettingsResult {
  settingsPath: string;
  backupPath?: string;
  previousDirectory: string | null;
  currentDirectory: string | null;
  changed: boolean;
}

export function resolveT3DesktopSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const t3Home = env.T3CODE_HOME || path.join(homeDir, ".t3");
  return path.join(t3Home, "userdata", "desktop-settings.json");
}

function readDesktopSettingsObject(settingsPath: string): Record<string, unknown> {
  if (!fs.existsSync(settingsPath)) {
    return {};
  }
  const raw = fs.readFileSync(settingsPath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${settingsPath}`);
  }
  return parsed as Record<string, unknown>;
}

function extractCustomFrontendDir(settings: Record<string, unknown>): string | null {
  const cf = settings.customFrontend;
  if (cf && typeof cf === "object" && !Array.isArray(cf)) {
    const dir = (cf as { directory?: unknown }).directory;
    if (typeof dir === "string" && dir.trim().length > 0) {
      return dir.trim();
    }
  }
  return null;
}

export function getT3CustomFrontendDir(options?: {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string | null {
  const settingsPath =
    options?.settingsPath ??
    resolveT3DesktopSettingsPath(options?.env, options?.homeDir);
  if (!fs.existsSync(settingsPath)) return null;
  try {
    const settings = readDesktopSettingsObject(settingsPath);
    return extractCustomFrontendDir(settings);
  } catch {
    return null;
  }
}

export function setT3CustomFrontend(
  frontendDir: string,
  options?: {
    settingsPath?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  },
): T3DesktopSettingsResult {
  const settingsPath =
    options?.settingsPath ??
    resolveT3DesktopSettingsPath(options?.env, options?.homeDir);
  const resolvedFrontend = path.resolve(frontendDir);
  const settings = readDesktopSettingsObject(settingsPath);
  const previousDirectory = extractCustomFrontendDir(settings);

  if (previousDirectory && path.resolve(previousDirectory) === resolvedFrontend) {
    return {
      settingsPath,
      previousDirectory,
      currentDirectory: resolvedFrontend,
      changed: false,
    };
  }

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let backupPath: string | undefined;
  if (fs.existsSync(settingsPath)) {
    const candidateBackup = `${settingsPath}.preflight.bak`;
    if (!fs.existsSync(candidateBackup)) {
      fs.copyFileSync(settingsPath, candidateBackup);
    }
    backupPath = candidateBackup;
  }

  const nextSettings: Record<string, unknown> = {
    ...settings,
    customFrontend: {
      directory: resolvedFrontend,
    },
  };

  fs.writeFileSync(settingsPath, JSON.stringify(nextSettings), "utf8");

  return {
    settingsPath,
    backupPath,
    previousDirectory,
    currentDirectory: resolvedFrontend,
    changed: true,
  };
}

export function clearT3CustomFrontend(options?: {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  onlyIfMatchesPreFlight?: boolean;
  expectedFrontendDir?: string;
}): T3DesktopSettingsResult {
  const settingsPath =
    options?.settingsPath ??
    resolveT3DesktopSettingsPath(options?.env, options?.homeDir);

  if (!fs.existsSync(settingsPath)) {
    return {
      settingsPath,
      previousDirectory: null,
      currentDirectory: null,
      changed: false,
    };
  }

  const settings = readDesktopSettingsObject(settingsPath);
  const previousDirectory = extractCustomFrontendDir(settings);

  if (!previousDirectory) {
    return {
      settingsPath,
      previousDirectory: null,
      currentDirectory: null,
      changed: false,
    };
  }

  if (options?.onlyIfMatchesPreFlight) {
    const lower = previousDirectory.toLowerCase();
    const matchesExpected =
      Boolean(options.expectedFrontendDir) &&
      path.resolve(previousDirectory) === path.resolve(options.expectedFrontendDir!);
    const looksLikePreFlight =
      matchesExpected ||
      lower.includes("opencode-preflight") ||
      lower.includes("dist-t3code") ||
      lower.includes("pop_up_open_code");
    if (!looksLikePreFlight) {
      return {
        settingsPath,
        previousDirectory,
        currentDirectory: previousDirectory,
        changed: false,
      };
    }
  }

  const nextSettings: Record<string, unknown> = { ...settings };
  delete nextSettings.customFrontend;

  fs.writeFileSync(settingsPath, JSON.stringify(nextSettings), "utf8");

  return {
    settingsPath,
    previousDirectory,
    currentDirectory: null,
    changed: true,
  };
}
