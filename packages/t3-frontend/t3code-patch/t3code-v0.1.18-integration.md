# Integración a nivel de código fuente — `pingdotgg/t3code` (`v0.1.18`)

Esta guía detalla los tres puntos exactos donde conectar los componentes exportados por `@opencode-preflight/t3-frontend` dentro de un fork de `pingdotgg/t3code`.

## 1. `ComposerControlsBar.tsx` — Mini-anillo `18px` junto al selector de modelo

Renderiza `<OpenCodeQuotaPill />` inmediatamente después del botón `group/model-trigger` del selector de modelo nativo (antes del selector nativo de esfuerzo `[data-composer-shortcut*="composer.effort"]`):

```tsx
import { OpenCodeQuotaPill } from "@opencode-preflight/t3-frontend";

// Dentro de ComposerControlsBar:
<ModelPickerTrigger ... />
<OpenCodeQuotaPill
  activeProvider={activeProvider}
  pct={activeOpenCodeQuota?.remainingPct ?? 100}
  modelLabel={activeModelDisplayName}
  capPercent={activeTaskCap}
  onClick={() => openPreFlightModal({ manualTrigger: true })}
/>
<EffortSelector ... /> {/* Se mantiene nativo en T3 Code, nunca duplicado */}
```

> **Invariante Antigravity:** `<OpenCodeQuotaPill />` ejecuta `if (!isOpenCodeProvider(activeProvider)) return null;` en la primera línea. Cuando el usuario usa Antigravity, no se monta ningún nodo DOM ni píxel adicional.

## 2. `useComposerSend.ts` — Intercepción selectiva antes de despachar el turno

Antes de enviar el turno al backend de T3 Code, evalúa `shouldTriggerPreFlight(...)`:

```ts
import { shouldTriggerPreFlight } from "@opencode-preflight/t3-frontend";

const decision = shouldTriggerPreFlight({
  activeProvider,
  previousProvider: threadLastProvider,
  estimatedThreadTokens,
  coldCache,
  selectedModelInCooldown: Boolean(activeOpenCodeQuota?.inCooldown),
  manualTrigger: false,
});

if (decision.trigger) {
  openPreFlightModal({ manualTrigger: false });
  return; // Espera confirmación o cancelación en el modal
}

// Envío directo sin interrupciones (Antigravity siempre, u OpenCode ligero y sano)
await dispatchTurn();
```

## 3. `ChatComposer.tsx` — Montaje de `<OpenCodePreFlightModal />` y flujo «Hilo limpio →»

Monta el modal y conéctalo con `usePreFlightClient()`:

```tsx
import {
  OpenCodePreFlightModal,
  usePreFlightClient,
  type PreFlightConfirmPayload,
} from "@opencode-preflight/t3-frontend";

const preflightClient = usePreFlightClient({ enableWebSocket: true });

async function handleConfirmPreFlight(payload: PreFlightConfirmPayload) {
  await preflightClient.registerBudget({
    threadId,
    modelId: payload.model.id,
    capPercent: payload.capPercent,
    cleanThread: payload.cleanThread,
  });

  // Actualiza solo el modelo de OpenCode preservando `modelOptions` (esfuerzo nativo de T3 Code)
  setComposerModel("opencode", payload.model.id, { preserveEffort: true });

  if (payload.cleanThread) {
    const clean = await preflightClient.requestCleanThread({
      prompt: currentPrompt,
      messages: inMemoryThreadMessages,
      targetModelId: payload.model.id,
    });
    // Abre hilo nuevo de OpenCode con el resumen compacto o sustituye el prompt de transferencia
    await startCleanOpenCodeThread(clean.transferPrompt, payload.model.id);
    return;
  }

  await dispatchTurn();
}
```

## 4. Configuración del daemon local

Por defecto el cliente apunta a `http://127.0.0.1:47891` y `ws://127.0.0.1:47891/ws`. Se puede sobreescribir en tiempo de compilación con `VITE_PREFLIGHT_DAEMON_URL` o en tiempo de ejecución mediante `window.__OPENCODE_PREFLIGHT_DAEMON_URL__`.
