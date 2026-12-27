# Custom Frontend para T3 Code (`pingdotgg/t3code`)

Este directorio documenta las dos formas soportadas de cargar **OpenCode Pre-Flight & Quota Guard** dentro de **T3 Code Desktop** (`v0.1.18`), ambas 100 % reversibles en 1 clic mediante **`View → Restore Bundled Frontend`** y con **aislamiento total de Antigravity**.

## Opción 1 (inmediata, recomendada): Carpeta lista `dist-t3code/`

1. Arranca el daemon local de cuotas/benchmarks:
   ```bash
   npm run start:core
   ```
2. Genera la carpeta lista para T3 Code Desktop:
   ```bash
   npm run build:t3-custom-frontend
   ```
   El script [build-t3-custom-frontend.mjs](../scripts/build-t3-custom-frontend.mjs) lee en modo **solo lectura** `/opt/T3 Code (Beta)/resources/app.asar`, extrae `apps/server/dist/client/*` a `packages/t3-frontend/dist-t3code/`, copia el bundle autocontenido `dist-overlay/opencode-preflight-overlay.{js,css}` e inyecta exactamente dos etiquetas antes de `</head>` preservando todos los assets, splash y hash routing originales de T3 Code.
3. En T3 Code Desktop abre **`View → Use Custom Frontend…`** y selecciona:
   ```
   packages/t3-frontend/dist-t3code
   ```
4. Para revertir al frontend original en cualquier momento: **`View → Restore Bundled Frontend`**.

## Opción 2: Integración en código fuente (`pingdotgg/t3code` fork)

Si compilas `pingdotgg/t3code` desde código fuente, consulta [t3code-v0.1.18-integration.md](./t3code-v0.1.18-integration.md) para los puntos exactos de inserción en `ComposerControlsBar.tsx`, `ChatComposer.tsx` y `useComposerSend.ts`.

## Reglas invariantes verificadas

- **Antigravity 100 % aislado:** cero lecturas de credenciales/tokens, cero llamadas de red a endpoints de Antigravity y **cero nodos DOM extra** en el composer cuando el proveedor activo es Antigravity (`OpenCodeQuotaPill` devuelve `null`).
- **Esfuerzo nativo intacto:** el pop-up no duplica el selector de esfuerzo ni añade desplegables extra; respeta el esfuerzo elegido en T3 Code.
- **Diseño definitivo:** coincide píxel a píxel con `docs/DISENO_DEFINITIVO.md` y `docs/mockups/preflight-definitivo.html` (cero verde, coral `#f28b82` únicamente con cuota `≤ 15%`).
