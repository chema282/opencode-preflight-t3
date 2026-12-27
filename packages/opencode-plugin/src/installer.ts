#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";

const PLUGIN_PACKAGE_NAME = "@opencode-preflight/opencode-plugin";

export interface PluginInstallPreview {
  configPath: string;
  pluginEntry: string;
  alreadyInstalled: boolean;
  snippet: string;
}

export interface PluginInstallResult {
  applied: boolean;
  alreadyInstalled: boolean;
  configPath: string;
  updatedContent?: string;
}

export interface InstallPluginOptions {
  configPath?: string;
  pluginEntry?: string;
  apply?: boolean;
}

function defaultPluginEntry(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // OpenCode v2.6.7+ requires configured local plugin paths to point to the package directory (containing package.json)
  const pkgDir = path.resolve(path.dirname(currentFile), "..");
  return `file://${pkgDir}`;
}

function normalizeEntry(entry: string): string {
  return entry
    .trim()
    .replace(/^file:\/\//, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

function entriesMatch(existing: string, candidate: string): boolean {
  const a = normalizeEntry(existing).toLowerCase();
  const b = normalizeEntry(candidate).toLowerCase();
  if (a === b) return true;
  if (a === PLUGIN_PACKAGE_NAME && (b.includes("opencode-plugin") || b.includes("opencode-preflight"))) {
    return true;
  }
  const isPreFlight = (val: string) =>
    val.includes("opencode-preflight") ||
    val.endsWith("opencode-plugin") ||
    val.includes("opencode-plugin/dist/index.js");
  if (isPreFlight(a) && isPreFlight(b)) {
    return true;
  }
  return false;
}

/**
 * Strips JSONC comments and trailing commas strictly for parsing inspection.
 * Never written back to disk so user comments/formatting are 100% preserved.
 */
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

  // Remove trailing commas before } or ] outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i] ?? "";
    if (inString) {
      cleaned += ch;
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
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j] ?? "")) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

interface TopLevelPropertySpan {
  key: string;
  valueStart: number;
  valueEnd: number;
}

/**
 * Scans a raw JSONC string to locate top-level object bounds and properties
 * while respecting strings, escapes, line comments, and block comments.
 */
function scanRootObject(source: string): {
  openBrace: number;
  closeBrace: number;
  properties: TopLevelPropertySpan[];
} {
  let i = 0;
  const len = source.length;

  const skipTrivia = (): void => {
    while (i < len) {
      const ch = source[i] ?? "";
      const next = source[i + 1] ?? "";
      if (/\s/.test(ch)) {
        i++;
      } else if (ch === "/" && next === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i++;
      } else if (ch === "/" && next === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i += 2;
      } else {
        break;
      }
    }
  };

  const readString = (): { start: number; end: number; value: string } => {
    const start = i;
    i++; // opening quote
    let raw = '"';
    while (i < len) {
      const ch = source[i] ?? "";
      raw += ch;
      if (ch === "\\") {
        i++;
        if (i < len) {
          raw += source[i] ?? "";
        }
      } else if (ch === '"') {
        i++;
        break;
      }
      i++;
    }
    return { start, end: i, value: JSON.parse(raw) as string };
  };

  const skipValue = (): { start: number; end: number } => {
    skipTrivia();
    const start = i;
    const ch = source[i] ?? "";
    if (ch === '"') {
      const s = readString();
      return { start: s.start, end: s.end };
    }
    if (ch === "{" || ch === "[") {
      const stack: string[] = [ch === "{" ? "}" : "]"];
      i++;
      while (i < len && stack.length > 0) {
        skipTrivia();
        const cur = source[i] ?? "";
        if (cur === '"') {
          readString();
          continue;
        }
        if (cur === "{") {
          stack.push("}");
        } else if (cur === "[") {
          stack.push("]");
        } else if (cur === "}" || cur === "]") {
          if (stack[stack.length - 1] === cur) {
            stack.pop();
          }
        }
        i++;
      }
      return { start, end: i };
    }
    while (i < len) {
      const cur = source[i] ?? "";
      if (cur === "," || cur === "}" || cur === "]" || /\s/.test(cur)) {
        break;
      }
      if (cur === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
        break;
      }
      i++;
    }
    return { start, end: i };
  };

  skipTrivia();
  if (source[i] !== "{") {
    throw new Error("El archivo opencode.jsonc no contiene un objeto JSON en la raíz.");
  }

  const openBrace = i;
  i++;
  const properties: TopLevelPropertySpan[] = [];

  while (i < len) {
    skipTrivia();
    if (source[i] === "}") {
      return { openBrace, closeBrace: i, properties };
    }
    if (source[i] !== '"') {
      throw new Error("Estructura JSONC inesperada al analizar opencode.jsonc.");
    }
    const keyToken = readString();
    skipTrivia();
    if (source[i] !== ":") {
      throw new Error(`Falta ':' tras la clave "${keyToken.value}" en opencode.jsonc.`);
    }
    i++;
    const valueSpan = skipValue();
    properties.push({
      key: keyToken.value,
      valueStart: valueSpan.start,
      valueEnd: valueSpan.end,
    });
    skipTrivia();
    if (source[i] === ",") {
      i++;
    }
  }

  throw new Error("Llave de cierre '}' no encontrada en opencode.jsonc.");
}

function lastNonTriviaCharIndex(source: string, start: number, end: number): number {
  const segment = source.slice(start, end);
  let lastIdx = -1;
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < segment.length) {
    const ch = segment[i] ?? "";
    const next = segment[i + 1] ?? "";
    if (inString) {
      lastIdx = start + i;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < segment.length && segment[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < segment.length && !(segment[i] === "*" && segment[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      lastIdx = start + i;
      i++;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastIdx = start + i;
    }
    i++;
  }

  return lastIdx;
}

function detectIndent(source: string): string {
  const match = /\n([ \t]+)"/.exec(source);
  return match?.[1] ?? "  ";
}

function splicePluginEntryIntoContent(
  source: string,
  pluginEntry: string,
): { alreadyInstalled: boolean; updatedContent: string } {
  const parsed = JSON.parse(stripJsoncForParse(source)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("El archivo opencode.jsonc no es un objeto JSON válido.");
  }

  const parsedObj = parsed as Record<string, unknown>;
  const existingPlugins = [
    ...(Array.isArray(parsedObj.plugins)
      ? parsedObj.plugins.filter((item): item is string => typeof item === "string")
      : []),
    ...(Array.isArray(parsedObj.plugin)
      ? parsedObj.plugin.filter((item): item is string => typeof item === "string")
      : []),
  ];

  if (existingPlugins.some((item) => entriesMatch(item, pluginEntry))) {
    return { alreadyInstalled: true, updatedContent: source };
  }

  const root = scanRootObject(source);
  const pluginProp =
    root.properties.find((prop) => prop.key === "plugins") ??
    root.properties.find((prop) => prop.key === "plugin");
  const indent = detectIndent(source);
  const serializedEntry = JSON.stringify(pluginEntry);

  if (pluginProp && source[pluginProp.valueStart] === "[") {
    const arrayOpen = pluginProp.valueStart;
    const arrayClose = pluginProp.valueEnd - 1;
    const isMultiline = source.slice(arrayOpen, arrayClose + 1).includes("\n");
    const lastIdx = lastNonTriviaCharIndex(source, arrayOpen + 1, arrayClose);

    if (lastIdx === -1) {
      const replacement = isMultiline
        ? `[\n${indent}${indent}${serializedEntry}\n${indent}]`
        : `[${serializedEntry}]`;
      return {
        alreadyInstalled: false,
        updatedContent:
          source.slice(0, arrayOpen) + replacement + source.slice(arrayClose + 1),
      };
    }

    const needsComma = source[lastIdx] !== ",";
    const comma = needsComma ? "," : "";
    const insertion = isMultiline
      ? `${comma}\n${indent}${indent}${serializedEntry}`
      : `${comma} ${serializedEntry}`;

    return {
      alreadyInstalled: false,
      updatedContent:
        source.slice(0, lastIdx + 1) + insertion + source.slice(lastIdx + 1),
    };
  }

  if (pluginProp) {
    throw new Error('La clave "plugin" existente en opencode.jsonc no es un array.');
  }

  const isMultiline = source.includes("\n");
  const lastIdx = lastNonTriviaCharIndex(source, root.openBrace + 1, root.closeBrace);

  if (lastIdx === -1) {
    const content = isMultiline
      ? `{\n${indent}"plugins": [${serializedEntry}]\n}`
      : `{ "plugins": [${serializedEntry}] }`;
    return {
      alreadyInstalled: false,
      updatedContent:
        source.slice(0, root.openBrace) + content + source.slice(root.closeBrace + 1),
    };
  }

  const needsComma = source[lastIdx] !== ",";
  const comma = needsComma ? "," : "";
  const insertion = isMultiline
    ? `${comma}\n${indent}"plugins": [${serializedEntry}]`
    : `${comma} "plugins": [${serializedEntry}]`;

  return {
    alreadyInstalled: false,
    updatedContent:
      source.slice(0, lastIdx + 1) + insertion + source.slice(lastIdx + 1),
  };
}

export function buildPluginInstallPreview(
  configPath: string = resolvePreFlightPaths().opencodeConfigPath,
  pluginPath: string = defaultPluginEntry(),
): PluginInstallPreview {
  const snippet = JSON.stringify({ plugins: [pluginPath] }, null, 2);

  if (!fs.existsSync(configPath)) {
    return {
      configPath,
      pluginEntry: pluginPath,
      alreadyInstalled: false,
      snippet,
    };
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const result = splicePluginEntryIntoContent(raw, pluginPath);
  return {
    configPath,
    pluginEntry: pluginPath,
    alreadyInstalled: result.alreadyInstalled,
    snippet: result.updatedContent,
  };
}

export function installPluginIntoOpencodeConfig(
  options: InstallPluginOptions = {},
): PluginInstallResult {
  const configPath =
    options.configPath ?? resolvePreFlightPaths().opencodeConfigPath;
  const pluginEntry = options.pluginEntry ?? defaultPluginEntry();
  const apply = options.apply ?? false;

  const currentContent = fs.existsSync(configPath)
    ? fs.readFileSync(configPath, "utf8")
    : undefined;

  const result = currentContent !== undefined
    ? splicePluginEntryIntoContent(currentContent, pluginEntry)
    : {
        alreadyInstalled: false,
        updatedContent: `${JSON.stringify({ plugins: [pluginEntry] }, null, 2)}\n`,
      };

  if (result.alreadyInstalled) {
    return {
      applied: false,
      alreadyInstalled: true,
      configPath,
      updatedContent: currentContent,
    };
  }

  if (apply) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, result.updatedContent, "utf8");
    return {
      applied: true,
      alreadyInstalled: false,
      configPath,
      updatedContent: result.updatedContent,
    };
  }

  return {
    applied: false,
    alreadyInstalled: false,
    configPath,
    updatedContent: result.updatedContent,
  };
}

function isDirectExecution(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return (
      fs.realpathSync(path.resolve(invoked)) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(invoked) === fileURLToPath(import.meta.url);
  }
}

function runCli(argv: string[]): void {
  let apply = false;
  let configPath: string | undefined;
  let pluginEntry: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg === "--plugin" && argv[i + 1]) {
      pluginEntry = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Uso: opencode-preflight-plugin-install [--apply] [--config <ruta>] [--plugin <entrada>]",
          "",
          "Por defecto ejecuta una vista previa (dry-run) sin modificar opencode.jsonc.",
          "Usa --apply para aplicar el registro preservando comentarios y permisos.",
        ].join("\n"),
      );
      return;
    }
  }

  const outcome = installPluginIntoOpencodeConfig({
    configPath,
    pluginEntry,
    apply,
  });

  if (outcome.alreadyInstalled) {
    console.log(`El plugin ya está registrado en ${outcome.configPath}.`);
    return;
  }

  if (outcome.applied) {
    console.log(`Plugin registrado en ${outcome.configPath}.`);
    return;
  }

  console.log(
    `Vista previa (sin cambios) para ${outcome.configPath}. Pasa --apply para aplicar:\n`,
  );
  console.log(outcome.updatedContent ?? "");
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2));
}
