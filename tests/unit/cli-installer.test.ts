import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractAndPatchFrontend,
  getCandidateAsarPaths,
  OVERLAY_CSS,
  OVERLAY_JS,
} from "../../packages/cli/src/asar.js";
import {
  installPreFlight,
  uninstallPreFlight,
} from "../../packages/cli/src/installer.js";
import {
  registerPluginInOpencodeConfig,
  removePluginFromOpencodeConfig,
} from "../../packages/cli/src/opencodeConfig.js";
import {
  buildServicePathEnv,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsStartupVbs,
} from "../../packages/cli/src/service.js";
import {
  clearT3CustomFrontend,
  setT3CustomFrontend,
} from "../../packages/cli/src/t3Settings.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Builds a minimal valid ASAR archive containing `apps/server/dist/client/index.html`
 * and an asset file so we can test read-only ASAR extraction without touching host files.
 */
function createSyntheticAsar(destPath: string, htmlContent: string): void {
  const indexBuf = Buffer.from(htmlContent, "utf8");
  const appJsBuf = Buffer.from("console.log('t3');", "utf8");

  const headerObj = {
    files: {
      apps: {
        files: {
          server: {
            files: {
              dist: {
                files: {
                  client: {
                    files: {
                      "index.html": { size: indexBuf.length, offset: "0" },
                      assets: {
                        files: {
                          "app.js": {
                            size: appJsBuf.length,
                            offset: String(indexBuf.length),
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
  const padding = (4 - (jsonBuf.length % 4)) % 4;
  const paddedJson = Buffer.concat([jsonBuf, Buffer.alloc(padding)]);

  const preamble = Buffer.alloc(16);
  preamble.writeUInt32LE(4, 0);
  preamble.writeUInt32LE(paddedJson.length + 8, 4);
  preamble.writeUInt32LE(paddedJson.length + 4, 8);
  preamble.writeUInt32LE(jsonBuf.length, 12);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, Buffer.concat([preamble, paddedJson, indexBuf, appJsBuf]));
}

function createFakeBundle(bundleDir: string): void {
  fs.mkdirSync(path.join(bundleDir, "overlay"), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, "plugin"), { recursive: true });
  fs.writeFileSync(path.join(bundleDir, "daemon.mjs"), "console.log('daemon');\n");
  fs.writeFileSync(path.join(bundleDir, "overlay", OVERLAY_JS), "export {};\n");
  fs.writeFileSync(path.join(bundleDir, "overlay", OVERLAY_CSS), ".pf{}\n");
  fs.writeFileSync(path.join(bundleDir, "plugin", "index.js"), "export default {};\n");
  fs.writeFileSync(
    path.join(bundleDir, "plugin", "package.json"),
    JSON.stringify({ name: "@opencode-preflight/opencode-plugin", type: "module", main: "./index.js" }),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("opencode-preflight CLI installer", () => {
  it("resolves candidate app.asar paths for Linux, macOS, and Windows", () => {
    const mac = getCandidateAsarPaths("darwin", {}, "/Users/dev");
    expect(mac.some((p) => p.includes("T3 Code (Beta).app"))).toBe(true);

    const win = getCandidateAsarPaths("win32", { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "C:\\Users\\dev");
    expect(win.some((p) => p.includes("T3 Code (Beta)"))).toBe(true);

    const linux = getCandidateAsarPaths("linux", {}, "/home/dev");
    expect(linux.some((p) => p.includes("/opt/T3 Code (Beta)/resources/app.asar"))).toBe(true);
  });

  it("extracts ASAR read-only, injects overlay, skips when unchanged, and re-syncs when ASAR updates", () => {
    const root = makeTempDir("pf-asar-");
    const asarPath = path.join(root, "app.asar");
    const overlayDir = path.join(root, "overlay");
    const frontendDir = path.join(root, "frontend");

    fs.mkdirSync(overlayDir, { recursive: true });
    fs.writeFileSync(path.join(overlayDir, OVERLAY_JS), "console.log('overlay');");
    fs.writeFileSync(path.join(overlayDir, OVERLAY_CSS), "body{}");
    createSyntheticAsar(asarPath, "<!doctype html><html><head><title>T3</title></head><body></body></html>");

    const first = extractAndPatchFrontend({ asarPath, overlayDir, frontendDir });
    expect(first.synced).toBe(true);
    expect(first.reason).toBe("created");
    expect(first.extractedFiles).toBe(2);

    const patchedHtml = fs.readFileSync(path.join(frontendDir, "index.html"), "utf8");
    expect(patchedHtml).toContain(`/opencode-preflight/${OVERLAY_JS}`);
    expect(patchedHtml).toContain(`/opencode-preflight/${OVERLAY_CSS}`);

    const second = extractAndPatchFrontend({ asarPath, overlayDir, frontendDir });
    expect(second.synced).toBe(false);
    expect(second.reason).toBe("up-to-date");

    // Simulate T3 Code upgrade writing a new app.asar
    createSyntheticAsar(asarPath, "<!doctype html><html><head><title>T3 v2</title></head><body>updated</body></html>");
    const third = extractAndPatchFrontend({ asarPath, overlayDir, frontendDir });
    expect(third.synced).toBe(true);
    expect(third.reason).toBe("asar-updated");
    expect(fs.readFileSync(path.join(frontendDir, "index.html"), "utf8")).toContain("T3 v2");
  });

  it("updates and restores T3 Code desktop-settings.json while preserving unrelated keys", () => {
    const root = makeTempDir("pf-t3-");
    const settingsPath = path.join(root, "desktop-settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ mainWindowMaximized: true, mainWindowBounds: { width: 1400 } }),
    );

    const frontendDir = path.join(root, ".opencode-preflight", "frontend");
    const setRes = setT3CustomFrontend(frontendDir, { settingsPath });
    expect(setRes.changed).toBe(true);
    expect(fs.existsSync(`${settingsPath}.preflight.bak`)).toBe(true);

    const afterSet = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(afterSet.mainWindowMaximized).toBe(true);
    expect((afterSet.customFrontend as { directory: string }).directory).toBe(frontendDir);

    const clearRes = clearT3CustomFrontend({ settingsPath, onlyIfMatchesPreFlight: true });
    expect(clearRes.changed).toBe(true);

    const afterClear = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(afterClear.customFrontend).toBeUndefined();
    expect(afterClear.mainWindowMaximized).toBe(true);
  });

  it("replaces legacy repo plugin entry and removes plugin cleanly while preserving JSONC comments", () => {
    const root = makeTempDir("pf-oc-");
    const configPath = path.join(root, "opencode.jsonc");
    fs.writeFileSync(
      configPath,
      `{
  // Keep this user comment
  "model": "opencode/deepseek-v4.1-flash-free",
  "plugins": ["file:///home/user/Pop_Up_Open_Code/packages/opencode-plugin", "other-plugin"]
}\n`,
    );

    const pluginDir = path.join(root, ".opencode-preflight", "plugin");
    const reg = registerPluginInOpencodeConfig(pluginDir, { configPath });
    expect(reg.changed).toBe(true);
    expect(reg.removedEntries).toHaveLength(1);

    const afterReg = fs.readFileSync(configPath, "utf8");
    expect(afterReg).toContain("// Keep this user comment");
    expect(afterReg).toContain("other-plugin");
    expect(afterReg).not.toContain("Pop_Up_Open_Code/packages/opencode-plugin");

    const rem = removePluginFromOpencodeConfig({ configPath });
    expect(rem.changed).toBe(true);
    const afterRem = fs.readFileSync(configPath, "utf8");
    expect(afterRem).toContain("// Keep this user comment");
    expect(afterRem).toContain("other-plugin");
    expect(afterRem).not.toContain(".opencode-preflight");
  });

  it("renders background service units with ~/.opencode/bin in PATH across Linux, macOS, and Windows", () => {
    const linuxPath = buildServicePathEnv(
      { PATH: "/usr/bin:/home/dev/.t3/userdata/providers/antigravity/bin" },
      "/home/dev",
      "/usr/bin/node",
      "linux",
    );
    expect(linuxPath).toContain("/home/dev/.opencode/bin");
    expect(linuxPath.toLowerCase()).not.toContain("antigravity");

    const unit = renderSystemdUnit({
      nodeExecPath: "/usr/bin/node",
      daemonScriptPath: "/home/dev/.opencode-preflight/daemon.mjs",
      installDir: "/home/dev/.opencode-preflight",
      logPath: "/home/dev/.opencode-preflight/daemon.log",
      pathEnv: linuxPath,
    });
    expect(unit).toContain("WorkingDirectory=/home/dev/.opencode-preflight\n");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("/home/dev/.opencode/bin");

    const plist = renderLaunchdPlist({
      nodeExecPath: "/opt/homebrew/bin/node",
      daemonScriptPath: "/Users/dev/.opencode-preflight/daemon.mjs",
      installDir: "/Users/dev/.opencode-preflight",
      logPath: "/Users/dev/.opencode-preflight/daemon.log",
      pathEnv: "/opt/homebrew/bin:/Users/dev/.opencode/bin:/usr/bin",
    });
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("dev.opencode.preflight");

    const vbs = renderWindowsStartupVbs({
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
      daemonScriptPath: "C:\\Users\\dev\\.opencode-preflight\\daemon.mjs",
    });
    expect(vbs).toContain("WScript.Shell");
    expect(vbs).toContain(", 0, False");
  });

  it("refuses to corrupt opencode.jsonc on unparseable JSONC and ignores braces inside trailing comments", () => {
    const root = makeTempDir("pf-jsonc-safe-");
    const pluginDir = path.join(root, ".opencode-preflight", "plugin");

    const trailingCommentPath = path.join(root, "comment-brace.jsonc");
    fs.writeFileSync(
      trailingCommentPath,
      `{\n  "model": "opencode/deepseek-v4.1-flash-free"\n}\n// trailing comment with }\n`,
    );
    const res = registerPluginInOpencodeConfig(pluginDir, { configPath: trailingCommentPath });
    expect(res.changed).toBe(true);
    const updated = fs.readFileSync(trailingCommentPath, "utf8");
    expect(updated).toContain('"plugins":');
    expect(updated).toContain("// trailing comment with }");
    // Must stay valid JSON once comment lines are stripped
    const stripped = updated.replace(/^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(stripped) as { plugins?: string[] };
    expect(parsed.plugins).toHaveLength(1);

    const brokenPath = path.join(root, "broken.jsonc");
    const brokenContent = "{ invalid jsonc !!!\n";
    fs.writeFileSync(brokenPath, brokenContent);
    expect(() => registerPluginInOpencodeConfig(pluginDir, { configPath: brokenPath })).toThrow();
    expect(fs.readFileSync(brokenPath, "utf8")).toBe(brokenContent);
  });

  it("runs a full install + uninstall --purge round-trip leaving zero traces", async () => {
    const homeDir = makeTempDir("pf-home-");
    const bundleDir = path.join(homeDir, "src-bundle");
    const asarPath = path.join(homeDir, "t3", "app.asar");
    createFakeBundle(bundleDir);
    createSyntheticAsar(asarPath, "<!doctype html><html><head></head><body>ok</body></html>");

    const t3SettingsPath = path.join(homeDir, ".t3", "userdata", "desktop-settings.json");
    fs.mkdirSync(path.dirname(t3SettingsPath), { recursive: true });
    fs.writeFileSync(t3SettingsPath, JSON.stringify({ mainWindowMaximized: true }));

    const opencodeConfigPath = path.join(homeDir, ".config", "opencode", "opencode.jsonc");
    fs.mkdirSync(path.dirname(opencodeConfigPath), { recursive: true });
    fs.writeFileSync(opencodeConfigPath, '{\n  "model": "opencode/deepseek-v4.1-flash-free"\n}\n');

    const env = {
      XDG_CONFIG_HOME: path.join(homeDir, ".config"),
      XDG_CACHE_HOME: path.join(homeDir, ".cache"),
      XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
    };

    const installed = await installPreFlight({
      homeDir,
      bundleDir,
      asarPath,
      platform: "linux",
      env,
      t3SettingsPath,
      opencodeConfigPath,
      dryRunServiceCommands: true,
    });

    expect(fs.existsSync(installed.daemonPath)).toBe(true);
    expect(fs.existsSync(path.join(installed.pluginDir, "index.js"))).toBe(true);
    expect(installed.frontendDir && fs.existsSync(path.join(installed.frontendDir, "index.html"))).toBe(true);
    expect(installed.service?.unitPath && fs.existsSync(installed.service.unitPath)).toBe(true);

    // Seed fake cache + state to verify --purge removes them
    fs.mkdirSync(path.join(homeDir, ".cache", "opencode-preflight"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".local", "state", "opencode-preflight"), { recursive: true });

    const uninstalled = uninstallPreFlight({
      homeDir,
      platform: "linux",
      env,
      t3SettingsPath,
      opencodeConfigPath,
      purge: true,
      dryRunServiceCommands: true,
    });

    expect(uninstalled.removedInstallDir).toBe(true);
    expect(uninstalled.removedServiceUnit).toBeTruthy();
    expect(uninstalled.t3Settings.changed).toBe(true);
    expect(uninstalled.opencodeConfig.changed).toBe(true);
    expect(uninstalled.purgedCacheDir).toBe(true);
    expect(uninstalled.purgedStateDir).toBe(true);

    expect(fs.existsSync(installed.installDir)).toBe(false);
    expect(installed.service?.unitPath && fs.existsSync(installed.service.unitPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(t3SettingsPath, "utf8"))).toEqual({
      mainWindowMaximized: true,
    });
    expect(JSON.parse(fs.readFileSync(opencodeConfigPath, "utf8"))).toEqual({
      model: "opencode/deepseek-v4.1-flash-free",
    });
  });
});
