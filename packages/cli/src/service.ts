import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ServiceBackend = "systemd" | "launchd" | "windows-startup" | "detached" | "none";

export interface ServiceInstallResult {
  backend: ServiceBackend;
  unitPath: string | null;
  started: boolean;
  pid?: number;
  note?: string;
}

export interface ServiceStatus {
  backend: ServiceBackend;
  installed: boolean;
  running: boolean;
  unitPath: string | null;
}

export const SYSTEMD_SERVICE_NAME = "opencode-preflight.service";
export const LAUNCHD_LABEL = "dev.opencode.preflight";

export function buildServicePathEnv(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  nodeExecPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const sep = platform === "win32" ? ";" : ":";
  const parts: string[] = [];
  const add = (dir?: string) => {
    if (!dir) return;
    if (!parts.includes(dir)) parts.push(dir);
  };

  add(p.dirname(nodeExecPath));
  if (platform !== "win32") {
    add(p.join(homeDir, ".opencode", "bin"));
    add(p.join(homeDir, ".local", "bin"));
    add(p.join(homeDir, ".bun", "bin"));
    if (platform === "darwin") {
      add("/opt/homebrew/bin");
      add("/usr/local/bin");
    }
    add("/usr/local/bin");
    add("/usr/bin");
    add("/bin");
  } else {
    add(p.join(homeDir, ".opencode", "bin"));
  }

  if (env.PATH) {
    for (const seg of env.PATH.split(sep)) {
      const trimmed = seg.trim();
      // Keep strict isolation & hygiene: never inherit provider-private or transient npm/npx paths
      if (
        !trimmed ||
        /antigravity/i.test(trimmed) ||
        trimmed.includes("node_modules/.bin") ||
        trimmed.includes("@npmcli/run-script")
      ) {
        continue;
      }
      add(trimmed);
    }
  }

  return parts.join(sep);
}

export function resolveSystemdUnitPath(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return path.join(xdgConfig, "systemd", "user", SYSTEMD_SERVICE_NAME);
}

export function resolveLaunchdPlistPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function resolveWindowsStartupVbsPath(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
  return path.join(
    appData,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    "opencode-preflight.vbs",
  );
}

function collectOptionalEnvPairs(env?: NodeJS.ProcessEnv): Array<[string, string]> {
  if (!env) return [];
  const keys = [
    "T3CODE_HOME",
    "OPENCODE_PREFLIGHT_PORT",
    "T3_CODE_ASAR",
    "OPENCODE_DB_PATH",
    "OPENCODE_CONFIG_PATH",
  ];
  const pairs: Array<[string, string]> = [];
  for (const key of keys) {
    const val = env[key];
    if (val && val.trim()) {
      pairs.push([key, val.trim()]);
    }
  }
  return pairs;
}

export function renderSystemdUnit(options: {
  nodeExecPath: string;
  daemonScriptPath: string;
  installDir: string;
  logPath: string;
  pathEnv: string;
  t3Home?: string;
  extraEnv?: Record<string, string | undefined>;
}): string {
  const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const lines = [
    "[Unit]",
    "Description=OpenCode Pre-Flight & Quota Guard local daemon",
    "After=network.target",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${options.installDir}`,
    `Environment=${quote(`PATH=${options.pathEnv}`)}`,
    `Environment=${quote(`OPENCODE_PREFLIGHT_INSTALL_DIR=${options.installDir}`)}`,
  ];
  const emitted = new Set<string>(["PATH", "OPENCODE_PREFLIGHT_INSTALL_DIR"]);
  if (options.t3Home) {
    lines.push(`Environment=${quote(`T3CODE_HOME=${options.t3Home}`)}`);
    emitted.add("T3CODE_HOME");
  }
  for (const [k, v] of collectOptionalEnvPairs(options.extraEnv)) {
    if (!emitted.has(k)) {
      lines.push(`Environment=${quote(`${k}=${v}`)}`);
      emitted.add(k);
    }
  }
  lines.push(
    `ExecStart=${quote(options.nodeExecPath)} ${quote(options.daemonScriptPath)}`,
    "Restart=on-failure",
    "RestartSec=2",
    `StandardOutput=append:${options.logPath}`,
    `StandardError=append:${options.logPath}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  );
  return lines.join("\n");
}

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderLaunchdPlist(options: {
  nodeExecPath: string;
  daemonScriptPath: string;
  installDir: string;
  logPath: string;
  pathEnv: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(options.nodeExecPath)}</string>
    <string>${xmlEscape(options.daemonScriptPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(options.installDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(options.pathEnv)}</string>
    <key>OPENCODE_PREFLIGHT_INSTALL_DIR</key>
    <string>${xmlEscape(options.installDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(options.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(options.logPath)}</string>
</dict>
</plist>
`;
}

export function renderWindowsStartupVbs(options: {
  nodeExecPath: string;
  daemonScriptPath: string;
  installDir?: string;
}): string {
  const esc = (s: string) => s.replace(/"/g, '""');
  const lines = ['Set WshShell = CreateObject("WScript.Shell")'];
  if (options.installDir) {
    lines.push(`WshShell.CurrentDirectory = "${esc(options.installDir)}"`);
  }
  lines.push(
    `WshShell.Run """${esc(options.nodeExecPath)}"" ""${esc(options.daemonScriptPath)}""", 0, False`,
    "",
  );
  return lines.join("\r\n");
}

function hasSystemdUser(): boolean {
  try {
    execFileSync("systemctl", ["--user", "show-environment"], {
      stdio: "ignore",
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopDetachedPid(installDir: string): void {
  const pidPath = path.join(installDir, "daemon.pid");
  if (!fs.existsSync(pidPath)) return;
  try {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already dead
      }
      // Wait briefly (up to 1.2s) for the old daemon to release 127.0.0.1:47891
      const deadline = Date.now() + 1200;
      const sab = new SharedArrayBuffer(4);
      const view = new Int32Array(sab);
      while (Date.now() < deadline && isPidAlive(pid)) {
        Atomics.wait(view, 0, 0, 50);
      }
    }
  } catch {
    // Ignore
  } finally {
    fs.rmSync(pidPath, { force: true });
  }
}

function startDetachedDaemon(options: {
  nodeExecPath: string;
  daemonScriptPath: string;
  installDir: string;
  logPath: string;
  pathEnv: string;
}): number | undefined {
  stopDetachedPid(options.installDir);
  fs.mkdirSync(options.installDir, { recursive: true });
  const logFd = fs.openSync(options.logPath, "a");
  try {
    const child = spawn(options.nodeExecPath, [options.daemonScriptPath], {
      cwd: options.installDir,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        PATH: options.pathEnv,
        OPENCODE_PREFLIGHT_INSTALL_DIR: options.installDir,
      },
    });
    child.unref();
    if (child.pid) {
      fs.writeFileSync(
        path.join(options.installDir, "daemon.pid"),
        String(child.pid),
        "utf8",
      );
    }
    return child.pid;
  } finally {
    fs.closeSync(logFd);
  }
}

export function installBackgroundService(options: {
  installDir: string;
  daemonScriptPath: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  dryRunServiceCommands?: boolean;
}): ServiceInstallResult {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const logPath = path.join(options.installDir, "daemon.log");
  const pathEnv = buildServicePathEnv(env, homeDir, nodeExecPath, platform);

  if (platform === "linux") {
    const unitPath = resolveSystemdUnitPath(homeDir, env);
    const unitContent = renderSystemdUnit({
      nodeExecPath,
      daemonScriptPath: options.daemonScriptPath,
      installDir: options.installDir,
      logPath,
      pathEnv,
      t3Home: env.T3CODE_HOME,
      extraEnv: env,
    });
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, unitContent, "utf8");

    if (options.dryRunServiceCommands) {
      return { backend: "systemd", unitPath, started: false };
    }

    if (hasSystemdUser()) {
      stopDetachedPid(options.installDir);
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 8000 });
      execFileSync("systemctl", ["--user", "enable", SYSTEMD_SERVICE_NAME], {
        stdio: "ignore",
        timeout: 8000,
      });
      execFileSync("systemctl", ["--user", "restart", SYSTEMD_SERVICE_NAME], {
        stdio: "ignore",
        timeout: 8000,
      });
      return { backend: "systemd", unitPath, started: true };
    }

    const pid = startDetachedDaemon({
      nodeExecPath,
      daemonScriptPath: options.daemonScriptPath,
      installDir: options.installDir,
      logPath,
      pathEnv,
    });
    return {
      backend: "detached",
      unitPath,
      started: Boolean(pid),
      pid,
      note: "systemd --user unavailable; started daemon detached in background.",
    };
  }

  if (platform === "darwin") {
    const plistPath = resolveLaunchdPlistPath(homeDir);
    const plistContent = renderLaunchdPlist({
      nodeExecPath,
      daemonScriptPath: options.daemonScriptPath,
      installDir: options.installDir,
      logPath,
      pathEnv,
    });
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plistContent, "utf8");

    if (options.dryRunServiceCommands) {
      return { backend: "launchd", unitPath: plistPath, started: false };
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    try {
      execFileSync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
        stdio: "ignore",
        timeout: 5000,
      });
    } catch {
      // Not previously loaded
    }
    try {
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], {
        stdio: "ignore",
        timeout: 8000,
      });
    } catch {
      execFileSync("launchctl", ["load", "-w", plistPath], {
        stdio: "ignore",
        timeout: 8000,
      });
    }
    return { backend: "launchd", unitPath: plistPath, started: true };
  }

  if (platform === "win32") {
    const vbsPath = resolveWindowsStartupVbsPath(homeDir, env);
    const vbsContent = renderWindowsStartupVbs({
      nodeExecPath,
      daemonScriptPath: options.daemonScriptPath,
      installDir: options.installDir,
    });
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    fs.writeFileSync(vbsPath, vbsContent, "utf8");

    if (options.dryRunServiceCommands) {
      return { backend: "windows-startup", unitPath: vbsPath, started: false };
    }

    const pid = startDetachedDaemon({
      nodeExecPath,
      daemonScriptPath: options.daemonScriptPath,
      installDir: options.installDir,
      logPath,
      pathEnv,
    });
    return {
      backend: "windows-startup",
      unitPath: vbsPath,
      started: Boolean(pid),
      pid,
    };
  }

  const pid = options.dryRunServiceCommands
    ? undefined
    : startDetachedDaemon({
        nodeExecPath,
        daemonScriptPath: options.daemonScriptPath,
        installDir: options.installDir,
        logPath,
        pathEnv,
      });
  return {
    backend: "detached",
    unitPath: null,
    started: Boolean(pid),
    pid,
  };
}

export function uninstallBackgroundService(options: {
  installDir: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  dryRunServiceCommands?: boolean;
}): { backend: ServiceBackend; removedUnitPath: string | null } {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  stopDetachedPid(options.installDir);

  if (platform === "linux") {
    const unitPath = resolveSystemdUnitPath(homeDir, env);
    if (!options.dryRunServiceCommands && hasSystemdUser()) {
      try {
        execFileSync("systemctl", ["--user", "disable", "--now", SYSTEMD_SERVICE_NAME], {
          stdio: "ignore",
          timeout: 8000,
        });
      } catch {
        // Not installed or already stopped
      }
    }
    let removedUnitPath: string | null = null;
    if (fs.existsSync(unitPath)) {
      fs.rmSync(unitPath, { force: true });
      removedUnitPath = unitPath;
    }
    if (!options.dryRunServiceCommands && hasSystemdUser()) {
      try {
        execFileSync("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
          timeout: 8000,
        });
      } catch {
        // Ignore
      }
    }
    return { backend: "systemd", removedUnitPath };
  }

  if (platform === "darwin") {
    const plistPath = resolveLaunchdPlistPath(homeDir);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    if (!options.dryRunServiceCommands && fs.existsSync(plistPath)) {
      try {
        execFileSync("launchctl", ["bootout", `gui/${uid}`, plistPath], {
          stdio: "ignore",
          timeout: 5000,
        });
      } catch {
        try {
          execFileSync("launchctl", ["unload", "-w", plistPath], {
            stdio: "ignore",
            timeout: 5000,
          });
        } catch {
          // Ignore
        }
      }
    }
    let removedUnitPath: string | null = null;
    if (fs.existsSync(plistPath)) {
      fs.rmSync(plistPath, { force: true });
      removedUnitPath = plistPath;
    }
    return { backend: "launchd", removedUnitPath };
  }

  if (platform === "win32") {
    const vbsPath = resolveWindowsStartupVbsPath(homeDir, env);
    let removedUnitPath: string | null = null;
    if (fs.existsSync(vbsPath)) {
      fs.rmSync(vbsPath, { force: true });
      removedUnitPath = vbsPath;
    }
    return { backend: "windows-startup", removedUnitPath };
  }

  return { backend: "none", removedUnitPath: null };
}

export function getBackgroundServiceStatus(options: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  installDir?: string;
}): ServiceStatus {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  if (platform === "linux") {
    const unitPath = resolveSystemdUnitPath(homeDir, env);
    const installed = fs.existsSync(unitPath);
    let running = false;
    if (installed && hasSystemdUser()) {
      try {
        const out = execFileSync("systemctl", ["--user", "is-active", SYSTEMD_SERVICE_NAME], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 3000,
        }).trim();
        running = out === "active";
      } catch {
        running = false;
      }
    }
    return { backend: "systemd", installed, running, unitPath };
  }

  if (platform === "darwin") {
    const plistPath = resolveLaunchdPlistPath(homeDir);
    const installed = fs.existsSync(plistPath);
    let running = false;
    if (installed) {
      try {
        execFileSync("launchctl", ["list", LAUNCHD_LABEL], {
          stdio: "ignore",
          timeout: 3000,
        });
        running = true;
      } catch {
        running = false;
      }
    }
    return { backend: "launchd", installed, running, unitPath: plistPath };
  }

  if (platform === "win32") {
    const vbsPath = resolveWindowsStartupVbsPath(homeDir, env);
    let running = false;
    if (options.installDir) {
      const pidPath = path.join(options.installDir, "daemon.pid");
      try {
        if (fs.existsSync(pidPath)) {
          const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
          running = isPidAlive(pid);
        }
      } catch {
        running = false;
      }
    }
    return {
      backend: "windows-startup",
      installed: fs.existsSync(vbsPath),
      running,
      unitPath: vbsPath,
    };
  }

  return { backend: "none", installed: false, running: false, unitPath: null };
}
