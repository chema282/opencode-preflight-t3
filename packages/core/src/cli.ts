#!/usr/bin/env node
import fs from "node:fs";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "@opencode-preflight/shared";
import { resolvePreFlightPaths } from "@opencode-preflight/shared/paths";
import { createDaemonServer } from "./server.js";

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

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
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
