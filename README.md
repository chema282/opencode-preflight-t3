# OpenCode Pre-Flight for T3 Code

[![CI](https://github.com/chema282/opencode-preflight-t3/actions/workflows/ci.yml/badge.svg)](https://github.com/chema282/opencode-preflight-t3/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >=22.5](https://img.shields.io/badge/Node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org/)

**Pre-Flight & Quota Guard para OpenCode dentro de [T3 Code](https://github.com/pingdotgg/t3code).**

Un pop-up ligero y 100 % local (cargado vía `View → Use Custom Frontend…`), un daemon local de métricas/benchmarks (`127.0.0.1:47891`) y un plugin nativo de OpenCode (`v2.6.7+`) para decidir el mejor modelo en <2 segundos antes de enviar, evitar arrastrar hilos pesados y frenar bucles sin tocar ningún otro agente.

| Hilo pesado y «Hilo limpio →» | Relevo real ante HTTP 429 |
| :---: | :---: |
| ![Modal Pre-Flight en hilo pesado](./docs/screenshots/preflight-heavy-thread.png) | ![Modal Pre-Flight en pausa 429](./docs/screenshots/preflight-429-failover.png) |

![Hilo limpio creado en T3 Code con enlaces a archivos y tope activo](./docs/screenshots/preflight-clean-thread.png)

---

## Características principales

- **Ranking real en <2 s (catálogo 100 % dinámico):** cruza benchmarks públicos auto-refrescables (`models.dev`, Terminal-Bench 4, SWE-rebench, SWE-bench, LiveCodeBench, OpenRouter) con la latencia y tasa de éxito reales de tu `~/.local/share/opencode/opencode.db`, más detección automática de visión y ventana de contexto. Sin listas fijas de modelos.
- **Cero porcentajes inventados:** OpenCode no publica un saldo de cuota para modelos gratuitos, así que la UI **no inventa porcentajes**. Muestra tu consumo real de las últimas 24 h (`2.8M`, `310k`, `0`), enciende un **aro coral `#f28b82` con cuenta atrás real** únicamente cuando el proveedor devuelve un `HTTP 429` (`provider.free-limit`), y reserva el anillo con `%` para cuotas reales verificables.
- **Aviso de hilo pesado + «Hilo limpio →»:** detecta hilos largos (`≥40k` con caché fría o `≥60k` en caché caliente) y desbordes de ventana. En 1 clic genera un resumen estructurado con enlaces clicables a los archivos relevantes (usando un modelo libre alternativo de OpenCode con fallback heurístico instantáneo) y lanza la tarea en un hilo nuevo del mismo proyecto.
- **Freno anti-bucles real por tarea:** topes fijos **`100k` (10 pasos) / `250k` (20 pasos) / `600k` (40 pasos) / `Libre`** aplicados por el plugin nativo de OpenCode (incluyendo herencia de subagentes vía `parentID`). Al alcanzarse, detiene la sesión limpiamente y te devuelve el control.
- **Relevo ante `HTTP 429`:** cuando OpenCode devuelve `429` con `retryAfterMs`, el plugin registra el *cooldown* real al instante, deshabilita ese modelo con su cuenta atrás y preselecciona el siguiente mejor modelo sano al abrir Pre-Flight.

---

## Aislamiento total multi-agente (cero solapamiento)

Diseñado para convivir con **Antigravity, Claude Code, Codex / OpenAI, Cursor** o cualquier otro agente configurado en T3 Code sin interferir nunca:

- **Inyección estrictamente exclusiva de OpenCode:** lee el `driverKind` oficial del selector de T3 Code (además de reglas fail-closed por proveedor) y **elimina completamente** el nodo del pill del DOM cuando el agente activo no es OpenCode. **0 píxeles extra, 0 intercepciones de envío, 0 toasts cruzados.**
- **Respeta los controles nativos de T3 Code:** no duplica el selector de esfuerzo (*Low / Medium / High / Extra*) ni añade menús extra.
- **Cero lectura de credenciales ni llamadas a otros proveedores:** `opencode.db` se abre estrictamente con `{ readOnly: true }` y bloquea a nivel de código cualquier consulta sobre tablas `credential`, `env_secret`, `account`, `control_account` o `account_state` (verificado en [isolation-audit.test.ts](./tests/security/isolation-audit.test.ts)).
- **100 % local y reversible:** daemon en `127.0.0.1:47891` con validación estricta de CORS/origen. Puedes volver al frontend original de T3 Code en 1 clic con **`View → Restore Bundled Frontend`**.

---

## Requisitos

- **Node.js `>= 22.5.0`** (requerido por `node:sqlite`).
- **OpenCode CLI** (`v2.6.7+`, `opencode` disponible en `PATH`).
- **T3 Code Desktop** (`v0.1.15+`; probado a fondo en `v0.1.18` en Linux).
- **Sistema operativo:** Linux (`systemd --user`) es el entorno principal verificado; el CLI incluye soporte experimental para macOS (`launchd`) y Windows.

---

## Instalación rápida

Cierra T3 Code y ejecuta:

```bash
git clone https://github.com/chema282/opencode-preflight-t3.git
cd opencode-preflight-t3
npm install
npm run build
npm run preflight:install
```

Después abre T3 Code: el Custom Frontend, el plugin de OpenCode y el servicio local quedan configurados automáticamente (sin tener que abrir terminales cada vez).

Si `app.asar` de T3 Code está en una ruta personalizada:

```bash
node packages/cli/dist/cli.mjs install --asar "/ruta/a/app.asar"
```

### Comandos útiles

```bash
# Comprobar estado del daemon, servicio, frontend y plugin
npm run preflight:status

# Resincronizar el overlay tras actualizar T3 Code
node packages/cli/dist/cli.mjs sync

# Desinstalar todo limpiamente (servicio, settings de T3, plugin y estado local)
npm run preflight:uninstall
```

---

## Arquitectura del monorepo

| Paquete | Responsabilidad |
| :--- | :--- |
| [`packages/shared`](./packages/shared) | Contratos TypeScript compartidos, topes fijos (`100k/250k/600k/Libre`) y rutas locales (`~/.local/share/opencode/opencode.db`, caché y estado). |
| [`packages/core`](./packages/core) | Motor local + daemon HTTP/WS (`127.0.0.1:47891`): catálogo dinámico, lector estrictamente solo-lectura de `opencode.db`, benchmarks públicos auto-refrescables, clasificador ES/EN y resumidor híbrido de «Hilo limpio». |
| [`packages/opencode-plugin`](./packages/opencode-plugin) | Plugin nativo de OpenCode: aplica topes de tokens/pasos con herencia por `parentID`, escucha `chat.message` + eventos de paso/error y reporta `429` reales al daemon. |
| [`packages/t3-frontend`](./packages/t3-frontend) | Overlay y componentes React fieles a [`docs/DISENO_DEFINITIVO.md`](./docs/DISENO_DEFINITIVO.md), detección fail-closed multi-agente y Workbench local interactivo. |
| [`packages/cli`](./packages/cli) | Instalador/desinstalador todo-en-uno (`install`, `sync`, `status`, `uninstall`), servicio local y parcheo seguro de `opencode.jsonc` y `app.asar`. |
| [`tests`](./tests) | Suite Vitest (103 tests): unitarios, integración HTTP/WS, E2E de overlay/multi-agente y auditoría de seguridad/aislamiento. |

---

## Desarrollo y tests

```bash
npm run typecheck
npm run build
npm test
npm run dev:frontend   # Workbench local interactivo
```

## Documentación

- [`docs/ESPECIFICACION_PRODUCTO.md`](./docs/ESPECIFICACION_PRODUCTO.md) — flujo de producto y arquitectura técnica.
- [`docs/DISENO_DEFINITIVO.md`](./docs/DISENO_DEFINITIVO.md) — tokens visuales, estados y reglas de interfaz.
- [`AGENTS.md`](./AGENTS.md) — reglas duras del repositorio para colaboradores y agentes.

## Licencia

[MIT](./LICENSE) © 2026 José María
