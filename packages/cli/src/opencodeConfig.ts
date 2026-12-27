import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface OpencodePluginConfigResult {
  configPath: string;
  pluginEntry: string;
  changed: boolean;
  alreadyConfigured: boolean;
  removedEntries: string[];
}

export function resolveOpencodeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (env.OPENCODE_CONFIG_PATH) return env.OPENCODE_CONFIG_PATH;
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  const jsonc = path.join(xdgConfig, "opencode", "opencode.jsonc");
  if (fs.existsSync(jsonc)) return jsonc;
  const json = path.join(xdgConfig, "opencode", "opencode.json");
  if (fs.existsSync(json)) return json;
  return jsonc;
}

function isPreFlightPluginEntry(entry: string): boolean {
  const lower = entry.trim().toLowerCase().replace(/\\/g, "/");
  return (
    lower.includes("opencode-preflight") ||
    lower.includes("@opencode-preflight/opencode-plugin") ||
    lower.includes("pop_up_open_code/packages/opencode-plugin") ||
    lower.endsWith("/opencode-plugin") ||
    lower.endsWith("/opencode-plugin/dist/index.js")
  );
}

function stripJsoncForParse(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (ch === "\n") {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  return out.replace(/,\s*([}\]])/g, "$1");
}

function findPluginsArraySpan(
  source: string,
): { keyStart: number; arrayStart: number; arrayEnd: number; keyName: string } | null {
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let depth = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
      continue;
    }
    if (ch === "}") {
      depth--;
      continue;
    }

    if (ch === '"' && depth === 1) {
      let endQuote = i + 1;
      let strEsc = false;
      while (endQuote < source.length) {
        const c = source[endQuote] ?? "";
        if (strEsc) {
          strEsc = false;
        } else if (c === "\\") {
          strEsc = true;
        } else if (c === '"') {
          break;
        }
        endQuote++;
      }
      const key = source.slice(i + 1, endQuote);
      if (key === "plugins" || key === "plugin") {
        let cursor = endQuote + 1;
        while (cursor < source.length && /\s/.test(source[cursor] ?? "")) cursor++;
        if (source[cursor] === ":") {
          cursor++;
          while (cursor < source.length && /\s/.test(source[cursor] ?? "")) cursor++;
          if (source[cursor] === "[") {
            const arrayStart = cursor;
            let arrDepth = 0;
            let sIn = false;
            let sEsc = false;
            let lc = false;
            let bc = false;
            for (let j = arrayStart; j < source.length; j++) {
              const c = source[j] ?? "";
              const nc = source[j + 1] ?? "";
              if (lc) {
                if (c === "\n") lc = false;
                continue;
              }
              if (bc) {
                if (c === "*" && nc === "/") {
                  bc = false;
                  j++;
                }
                continue;
              }
              if (sIn) {
                if (sEsc) sEsc = false;
                else if (c === "\\") sEsc = true;
                else if (c === '"') sIn = false;
                continue;
              }
              if (c === '"') {
                sIn = true;
                continue;
              }
              if (c === "/" && nc === "/") {
                lc = true;
                j++;
                continue;
              }
              if (c === "/" && nc === "*") {
                bc = true;
                j++;
                continue;
              }
              if (c === "[") arrDepth++;
              else if (c === "]") {
                arrDepth--;
                if (arrDepth === 0) {
                  return {
                    keyStart: i,
                    arrayStart,
                    arrayEnd: j,
                    keyName: key,
                  };
                }
              }
            }
          }
        }
      }
      i = endQuote;
    }
  }
  return null;
}

function parseExistingPlugins(raw: string): { ok: true; plugins: string[] } | { ok: false } {
  try {
    const parsed = JSON.parse(stripJsoncForParse(raw)) as {
      plugins?: unknown;
      plugin?: unknown;
    };
    const arr = Array.isArray(parsed.plugins)
      ? parsed.plugins
      : Array.isArray(parsed.plugin)
        ? parsed.plugin
        : [];
    return {
      ok: true,
      plugins: arr.filter((item): item is string => typeof item === "string"),
    };
  } catch {
    return { ok: false };
  }
}

function findRootClosingBrace(source: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lastRootClose = -1;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        lastRootClose = i;
      }
    }
  }
  return lastRootClose;
}

export function getRegisteredPreFlightPlugins(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string[] {
  const configPath =
    options?.configPath ??
    resolveOpencodeConfigPath(options?.env, options?.homeDir);
  if (!fs.existsSync(configPath)) return [];
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = parseExistingPlugins(raw);
  return parsed.ok ? parsed.plugins.filter(isPreFlightPluginEntry) : [];
}

export function formatPluginFileUrl(pluginDir: string): string {
  return pathToFileURL(path.resolve(pluginDir)).href;
}

export function registerPluginInOpencodeConfig(
  pluginDir: string,
  options?: {
    configPath?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  },
): OpencodePluginConfigResult {
  const configPath =
    options?.configPath ??
    resolveOpencodeConfigPath(options?.env, options?.homeDir);
  const pluginEntry = formatPluginFileUrl(pluginDir);

  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const content = `{\n  "plugins": [${JSON.stringify(pluginEntry)}]\n}\n`;
    fs.writeFileSync(configPath, content, "utf8");
    return {
      configPath,
      pluginEntry,
      changed: true,
      alreadyConfigured: false,
      removedEntries: [],
    };
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = parseExistingPlugins(raw);
  if (!parsed.ok) {
    throw new Error(
      `No se pudo parsear ${configPath} de forma segura (JSONC inválido o no estándar). No se ha modificado el archivo.`,
    );
  }
  const existing = parsed.plugins;
  const oldPreFlight = existing.filter(isPreFlightPluginEntry);
  const others = existing.filter((e) => !isPreFlightPluginEntry(e));

  if (oldPreFlight.length === 1 && oldPreFlight[0] === pluginEntry) {
    return {
      configPath,
      pluginEntry,
      changed: false,
      alreadyConfigured: true,
      removedEntries: [],
    };
  }

  const backupPath = `${configPath}.preflight.bak`;
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(configPath, backupPath);
  }

  const nextPlugins = [...others, pluginEntry];
  const span = findPluginsArraySpan(raw);
  let updated: string;

  if (span) {
    const serializedArray =
      nextPlugins.length === 1
        ? `[${JSON.stringify(nextPlugins[0])}]`
        : `[\n${nextPlugins.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]`;
    updated =
      raw.slice(0, span.arrayStart) + serializedArray + raw.slice(span.arrayEnd + 1);
  } else {
    // Refuse to risk duplicating an existing "plugins"/"plugin" key that could not be located safely
    if (existing.length > 0) {
      throw new Error(
        `No se pudo localizar de forma inequívoca la clave "plugins" en ${configPath}. No se ha modificado el archivo.`,
      );
    }
    const lastBrace = findRootClosingBrace(raw);
    if (lastBrace === -1) {
      throw new Error(`Invalid opencode config JSONC at ${configPath}`);
    }
    const before = raw.slice(0, lastBrace).trimEnd();
    const needsComma =
      before.length > 0 && !before.endsWith("{") && !before.endsWith(",");
    const insertion = `${needsComma ? "," : ""}\n  "plugins": [${JSON.stringify(pluginEntry)}]\n`;
    updated = `${before}${insertion}${raw.slice(lastBrace)}`;
  }

  fs.writeFileSync(configPath, updated, "utf8");

  return {
    configPath,
    pluginEntry,
    changed: true,
    alreadyConfigured: false,
    removedEntries: oldPreFlight.filter((e) => e !== pluginEntry),
  };
}

export function removePluginFromOpencodeConfig(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): OpencodePluginConfigResult {
  const configPath =
    options?.configPath ??
    resolveOpencodeConfigPath(options?.env, options?.homeDir);

  if (!fs.existsSync(configPath)) {
    return {
      configPath,
      pluginEntry: "",
      changed: false,
      alreadyConfigured: false,
      removedEntries: [],
    };
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = parseExistingPlugins(raw);
  if (!parsed.ok) {
    return {
      configPath,
      pluginEntry: "",
      changed: false,
      alreadyConfigured: false,
      removedEntries: [],
    };
  }
  const existing = parsed.plugins;
  const removedEntries = existing.filter(isPreFlightPluginEntry);
  if (removedEntries.length === 0) {
    return {
      configPath,
      pluginEntry: "",
      changed: false,
      alreadyConfigured: false,
      removedEntries: [],
    };
  }

  const remaining = existing.filter((e) => !isPreFlightPluginEntry(e));
  const span = findPluginsArraySpan(raw);
  if (!span) {
    return {
      configPath,
      pluginEntry: "",
      changed: false,
      alreadyConfigured: false,
      removedEntries: [],
    };
  }

  let updated: string;
  if (remaining.length > 0) {
    const serializedArray =
      remaining.length === 1
        ? `[${JSON.stringify(remaining[0])}]`
        : `[\n${remaining.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]`;
    updated =
      raw.slice(0, span.arrayStart) + serializedArray + raw.slice(span.arrayEnd + 1);
  } else {
    // Remove the entire `"plugins": [...]` property cleanly including any leading comma
    let removeStart = span.keyStart;
    while (removeStart > 0 && (raw[removeStart - 1] === " " || raw[removeStart - 1] === "\t")) {
      removeStart--;
    }
    let removeEnd = span.arrayEnd + 1;
    // Check for trailing comma
    let afterWs = removeEnd;
    while (afterWs < raw.length && (raw[afterWs] === " " || raw[afterWs] === "\t")) {
      afterWs++;
    }
    if (raw[afterWs] === ",") {
      removeEnd = afterWs + 1;
      if (raw[removeEnd] === "\r") removeEnd++;
      if (raw[removeEnd] === "\n") removeEnd++;
    } else {
      // Remove preceding comma + newline if this was the last property
      let before = removeStart;
      while (before > 0 && /\s/.test(raw[before - 1] ?? "")) {
        before--;
      }
      if (raw[before - 1] === ",") {
        removeStart = before - 1;
      }
    }
    updated = raw.slice(0, removeStart) + raw.slice(removeEnd);
  }

  fs.writeFileSync(configPath, updated, "utf8");

  return {
    configPath,
    pluginEntry: "",
    changed: true,
    alreadyConfigured: false,
    removedEntries,
  };
}
