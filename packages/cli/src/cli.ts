#!/usr/bin/env node
import {
  checkNodeCompatibility,
  getPreFlightStatus,
  installPreFlight,
  syncPreFlightFrontend,
  uninstallPreFlight,
} from "./installer.js";

function parseArgs(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
} {
  const args = argv.slice(2);
  let command = "help";
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    if (!token.startsWith("-") && command === "help") {
      command = token;
      continue;
    }
    if (token === "--purge") {
      flags.purge = true;
    } else if (token === "--force") {
      flags.force = true;
    } else if (token === "--skip-service") {
      flags.skipService = true;
    } else if (token === "--asar" && args[i + 1] && !args[i + 1]!.startsWith("-")) {
      flags.asar = args[++i] ?? "";
    } else if (token.startsWith("--asar=")) {
      flags.asar = token.slice("--asar=".length);
    } else if (token === "-h" || token === "--help") {
      command = "help";
    }
  }

  return { command, flags };
}

function printHelp(): void {
  console.log(`
OpenCode Pre-Flight & Quota Guard para T3 Code

Uso:
  opencode-preflight install [--asar <ruta>]   Instala overlay, plugin y servicio en segundo plano
  opencode-preflight uninstall [--purge]       Desinstala todo y restaura el frontend oficial de T3 Code
  opencode-preflight status                    Muestra estado del servicio, plugin y T3 Code
  opencode-preflight sync [--force]            Re-parchea el frontend si T3 Code se actualizó

Opciones:
  --asar <ruta>   Ruta manual a app.asar de T3 Code si no está en una ubicación estándar
  --purge         (con uninstall) Borra también cachés de benchmarks y presupuestos guardados
  --force         (con sync) Fuerza re-extracción aunque app.asar no haya cambiado
`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);

  if (command === "help") {
    printHelp();
    return;
  }

  if (command === "install") {
    const nodeCheck = checkNodeCompatibility();
    if (!nodeCheck.supported) {
      console.error(
        `[opencode-preflight] Se requiere Node >= 22.5.0 (tienes v${nodeCheck.version}) para leer opencode.db con node:sqlite.`,
      );
      process.exit(1);
    }

    console.log("Instalando OpenCode Pre-Flight & Quota Guard...\n");
    const result = await installPreFlight({
      asarPath: typeof flags.asar === "string" ? flags.asar : undefined,
      skipService: Boolean(flags.skipService),
    });

    console.log(`  ✓ Archivos instalados en: ${result.installDir}`);
    if (result.frontendPatch && result.frontendDir) {
      console.log(
        `  ✓ Custom Frontend generado (${result.frontendPatch.extractedFiles} archivos) desde ${result.asarPath}`,
      );
    }
    if (result.t3Settings?.currentDirectory) {
      console.log(
        `  ✓ T3 Code configurado automáticamente (${result.t3Settings.settingsPath})`,
      );
    }
    console.log(
      `  ✓ Plugin de OpenCode registrado en: ${result.opencodeConfig.configPath}`,
    );
    if (result.service) {
      const state = result.daemonHealthy ? "activo y respondiendo" : "registrado";
      console.log(
        `  ✓ Servicio en segundo plano (${result.service.backend}): ${state}`,
      );
      if (result.service.unitPath) {
        console.log(`    Unidad: ${result.service.unitPath}`);
      }
    }

    if (result.warnings.length > 0) {
      console.log("\nAvisos:");
      for (const warning of result.warnings) {
        console.log(`  ! ${warning}`);
      }
    }

    console.log(
      "\nListo. Reinicia T3 Code y ya tienes el Pre-Flight activo (sin abrir ninguna terminal nunca más).",
    );
    console.log("Para quitarlo todo: opencode-preflight uninstall --purge\n");
    return;
  }

  if (command === "uninstall") {
    const purge = Boolean(flags.purge);
    console.log("Desinstalando OpenCode Pre-Flight & Quota Guard...\n");
    const result = uninstallPreFlight({ purge });

    console.log(
      result.removedServiceUnit
        ? `  ✓ Servicio en segundo plano detenido y eliminado (${result.removedServiceUnit})`
        : "  ✓ Servicio en segundo plano detenido (no había unidad instalada)",
    );
    console.log(
      result.t3Settings.changed
        ? `  ✓ T3 Code restaurado al frontend oficial (${result.t3Settings.settingsPath})`
        : "  ✓ T3 Code ya usaba el frontend oficial (sin cambios)",
    );
    console.log(
      result.opencodeConfig.changed
        ? `  ✓ Plugin eliminado de ${result.opencodeConfig.configPath}`
        : "  ✓ No había plugin de Pre-Flight en opencode.jsonc",
    );
    console.log(
      result.removedInstallDir
        ? `  ✓ Directorio eliminado: ${result.installDir}`
        : `  ✓ No existía ${result.installDir}`,
    );
    if (purge) {
      console.log(
        `  ✓ Caché/estado limpiados (cache: ${result.purgedCacheDir ? "borrada" : "no existía"}, state: ${result.purgedStateDir ? "borrado" : "no existía"})`,
      );
    }

    console.log("\nListo. Reinicia T3 Code para volver 100 % al frontend original.\n");
    return;
  }

  if (command === "sync") {
    const synced = syncPreFlightFrontend({
      asarPath: typeof flags.asar === "string" ? flags.asar : undefined,
      force: Boolean(flags.force),
    });
    if (!synced) {
      console.error(
        "[opencode-preflight] No está instalado o no se encontró T3 Code app.asar.",
      );
      process.exit(1);
    }
    console.log(
      synced.synced
        ? `✓ Frontend sincronizado (${synced.reason}, ${synced.extractedFiles} archivos). Reinicia T3 Code.`
        : `✓ Frontend ya estaba al día con ${synced.asarPath}.`,
    );
    return;
  }

  if (command === "status") {
    const status = await getPreFlightStatus();
    console.log("Estado de OpenCode Pre-Flight:\n");
    console.log(`  Instalación:       ${status.installed ? status.installDir : "no instalado"}`);
    console.log(
      `  Daemon (47891):    ${status.daemonHealthy ? "online" : "offline"}`,
    );
    console.log(
      `  Servicio (${status.service.backend}): ${status.service.installed ? (status.service.running ? "activo" : "instalado pero detenido") : "no instalado"}`,
    );
    console.log(
      `  T3 Custom Frontend:${status.t3CustomFrontendDir ? ` ${status.t3CustomFrontendDir}` : " oficial (sin custom frontend)"}`,
    );
    if (status.frontendSyncedWithAsar !== null) {
      console.log(
        `  Sincronizado ASAR: ${status.frontendSyncedWithAsar ? "sí" : "pendiente (ejecuta sync)"}`,
      );
    }
    console.log(
      `  Plugin OpenCode:   ${status.registeredPlugins.length > 0 ? status.registeredPlugins.join(", ") : "no registrado"}`,
    );
    console.log("");
    return;
  }

  console.error(`Comando desconocido: "${command}". Usa --help para ver opciones.`);
  process.exit(1);
}

main().catch((err) => {
  console.error(
    `[opencode-preflight] Error: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
