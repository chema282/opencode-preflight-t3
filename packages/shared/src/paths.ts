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

export function resolvePreFlightPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): PreFlightPaths {
  const xdgData = env.XDG_DATA_HOME || path.join(homeDir, ".local", "share");
  const xdgCache = env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  const xdgState = env.XDG_STATE_HOME || path.join(homeDir, ".local", "state");
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");

  const cacheDir = env.OPENCODE_PREFLIGHT_CACHE_DIR || path.join(xdgCache, "opencode-preflight");
  const stateDir = env.OPENCODE_PREFLIGHT_STATE_DIR || path.join(xdgState, "opencode-preflight");

  return {
    opencodeDbPath: env.OPENCODE_DB_PATH || path.join(xdgData, "opencode", "opencode.db"),
    opencodeConfigPath: env.OPENCODE_CONFIG_PATH || path.join(xdgConfig, "opencode", "opencode.jsonc"),
    cacheDir,
    stateDir,
    benchmarkCachePath: path.join(cacheDir, "benchmarks.json"),
    catalogStatePath: path.join(cacheDir, "catalog-state.json"),
    budgetsStatePath: path.join(stateDir, "budgets.json"),
    cooldownsStatePath: path.join(stateDir, "cooldowns.json"),
  };
}
