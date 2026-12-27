import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PreFlightPaths {
  opencodeDbPath: string;
  opencodeConfigPath: string;
  cacheDir: string;
  stateDir: string;
  benchmarkCachePath: string;
  catalogStatePath: string;
  budgetsStatePath: string;
  cooldownsStatePath: string;
}

function firstExistingPath(candidates: string[], fallback: string): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallback;
}

export function resolvePreFlightPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): PreFlightPaths {
  const xdgData = env.XDG_DATA_HOME || path.join(homeDir, ".local", "share");
  const xdgCache = env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  const xdgState = env.XDG_STATE_HOME || path.join(homeDir, ".local", "state");
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");

  const defaultDbPath = path.join(xdgData, "opencode", "opencode.db");
  const defaultConfigPath = path.join(xdgConfig, "opencode", "opencode.jsonc");

  let opencodeDbPath = env.OPENCODE_DB_PATH || defaultDbPath;
  let opencodeConfigPath = env.OPENCODE_CONFIG_PATH || defaultConfigPath;

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    if (!env.OPENCODE_DB_PATH) {
      opencodeDbPath = firstExistingPath(
        [
          defaultDbPath,
          path.join(localAppData, "opencode", "opencode.db"),
          path.join(appData, "opencode", "opencode.db"),
        ],
        defaultDbPath,
      );
    }
    if (!env.OPENCODE_CONFIG_PATH) {
      opencodeConfigPath = firstExistingPath(
        [
          defaultConfigPath,
          path.join(xdgConfig, "opencode", "opencode.json"),
          path.join(appData, "opencode", "opencode.jsonc"),
          path.join(appData, "opencode", "opencode.json"),
          path.join(localAppData, "opencode", "opencode.jsonc"),
        ],
        defaultConfigPath,
      );
    }
  }

  const cacheDir = env.OPENCODE_PREFLIGHT_CACHE_DIR || path.join(xdgCache, "opencode-preflight");
  const stateDir = env.OPENCODE_PREFLIGHT_STATE_DIR || path.join(xdgState, "opencode-preflight");

  return {
    opencodeDbPath,
    opencodeConfigPath,
    cacheDir,
    stateDir,
    benchmarkCachePath: path.join(cacheDir, "benchmarks.json"),
    catalogStatePath: path.join(cacheDir, "catalog-state.json"),
    budgetsStatePath: path.join(stateDir, "budgets.json"),
    cooldownsStatePath: path.join(stateDir, "cooldowns.json"),
  };
}
