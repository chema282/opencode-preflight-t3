#!/usr/bin/env node
import fs from "node:fs";
import { createDaemonServer } from "@opencode-preflight/core";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";
import { syncPreFlightFrontend } from "./installer.js";

function autoSyncT3FrontendSafe(): void {
  try {
    const result = syncPreFlightFrontend();
    if (result && result.synced) {
      console.log(
        `[opencode-preflight] T3 Code frontend auto-synced (${result.reason}, ${result.extractedFiles} files from ${result.asarPath})`,
      );
    }
  } catch (err) {
    console.warn(
      `[opencode-preflight] frontend auto-sync skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function main(): Promise<void> {
  const envPort = Number(process.env.OPENCODE_PREFLIGHT_PORT);
  const port =
    Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
      ? envPort
      : DEFAULT_DAEMON_PORT;

  const paths = resolvePreFlightPaths();
  const daemon = createDaemonServer({
    host: DEFAULT_DAEMON_HOST,
    port,
    paths,
  });

  const listening = await daemon.start();
  const dbReady = fs.existsSync(paths.opencodeDbPath);
  console.log(
    `[opencode-preflight] daemon listening on http://${listening.host}:${listening.port} (ws: /ws, opencode.db: ${dbReady ? "ready" : "not found"})`,
  );

  // Defer startup T3 Code app.asar sync until after HTTP listener is up so /health responds immediately
  const initialSyncTimer = setTimeout(autoSyncT3FrontendSafe, 1500);
  initialSyncTimer.unref();

  // Periodically check if T3 Code updated while daemon was running (every 15 min)
  const syncTimer = setInterval(autoSyncT3FrontendSafe, 15 * 60 * 1000);
  syncTimer.unref();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(initialSyncTimer);
    clearInterval(syncTimer);
    console.log(`[opencode-preflight] received ${signal}, shutting down...`);
    await daemon.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err) => {
  console.error("[opencode-preflight] fatal error:", err);
  process.exit(1);
});
