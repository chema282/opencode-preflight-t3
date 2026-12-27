# Especificación de Producto y Arquitectura — Pop Up Open Code

*Consolidado de decisiones de diseño y arquitectura (26 dic 2026)*

## 1. Objetivo
Dar al usuario dentro de **T3 Code** un pop-up **Pre-Flight** ultrarrápido y minimalista cuando va a enviar o delegar una tarea a modelos gratuitos de **OpenCode**, para:
1. Elegir automáticamente el **mejor modelo gratuito de OpenCode** para ese prompt según **benchmarks públicos auto-refrescables** + **métricas reales de `opencode.db`** (latencia, tasa de éxito y consumo 24 h).
2. Ver de un vistazo el **consumo real de las últimas 24 h** (y si un modelo está en pausa por `429` con cuenta atrás real) sin salir de T3 Code, **sin inventar porcentajes de cuota** cuando el proveedor no publica saldo.
3. Avisar antes de enviar si el **historial acumulado del hilo** (por ejemplo al cambiar desde Antigravity a OpenCode en mitad de un hilo) pesa demasiado o excede la ventana de contexto — ofreciendo un botón de 1 clic **«Hilo limpio →»** que pasa un resumen compacto.
4. Fijar un **tope fijo real por tarea** (`100k / 250k / 600k / Libre`, con límite de pasos) aplicado por un **plugin nativo de OpenCode** que detiene la ejecución si alcanza el límite (freno anti-bucles).

---

## 2. Flujo de usuario exacto dentro de T3 Code
1. **Trabajando en Antigravity (ej. `Neon High`):**
   - El composer de T3 Code permanece **100 % intacto** (ni un píxel extra).
   - **Cero** llamadas, lecturas de auth o interacciones con Antigravity (aislamiento total para evitar cualquier riesgo de baneo).
2. **Al cambiar el selector nativo de T3 Code a un modelo de OpenCode (o delegar a OpenCode):**
   - El usuario conserva el **esfuerzo** elegido en el selector nativo de T3 Code (el pop-up **no** duplica el selector de esfuerzo ni incluye menú «Opciones»).
   - Al pulsar **Enviar (`↑`)**:
     - **Salta el pop-up Pre-Flight** si:
       a) El usuario acaba de cambiar de otro proveedor (p. ej. Antigravity) a OpenCode en ese hilo, **o**
       b) El hilo supera ~40k tokens estimados con caché fría, **o**
       c) El modelo seleccionado está en pausa `429` (`provider.free-limit`), **o**
       d) El usuario hace clic manualmente en el **mini-anillo de cuota (`18px`)** junto al selector nativo de OpenCode.
     - **No salta (envío directo sin interrupciones)** si ya está en OpenCode, el hilo es ligero y el modelo está sano.
3. **Dentro del pop-up (decisión en <2 s con teclado `↑`/`↓`, `Enter`, `Esc`):**
   - Ve los **3 mejores modelos gratuitos disponibles** (el resto bajo *«Ver más modelos»*), con el **Recomendado** arriba y su **consumo real en 24 h** (o **anillo coral con cuenta atrás** si está en pausa `429`).
   - Si el hilo pesa mucho o excede el contexto del modelo elegido, aparece la banda de aviso con **«Hilo limpio →»** (cambia a resumen compacto con opción *Deshacer*).
   - Si un modelo dio `429`, aparece deshabilitado (anillo coral con minutos restantes, saltado por `↑`/`↓`) y el siguiente mejor modelo sano queda preseleccionado.
   - Selecciona tope (`100k / 250k / 600k / Libre`) y pulsa **Enviar** (`Enter`): el frontend aplica el modelo elegido respetando el esfuerzo nativo de T3 Code, registra el presupuesto activo de la tarea y envía el turno.

---

## 3. Arquitectura técnica (3 módulos desacoplados)

### Módulo A — Motor local de cuotas, catálogo dinámico y benchmarks (`packages/core` + pequeño servicio HTTP/WS local)
1. **Catálogo 100 % dinámico (cero listas fijas):**
   - Lee el catálogo vivo de proveedores/modelos de T3 Code y `opencode models`.
   - Filtra automáticamente modelos que **no** son de chat/coding (p. ej. `safety-guard`, `riva-translate`, `ising-calibration`).
   - Detecta automáticamente incorporaciones o retiradas de modelos en OpenCode (por hash/diff de la lista de IDs).
2. **Benchmarks públicos auto-refrescables:**
   - **Disparador automático:** cada vez que cambia el catálogo de modelos de OpenCode (o si el caché local tiene >24 h), refresca en segundo plano feeds públicos JSON de benchmarks de coding/razonamiento (LiveCodeBench / SWE-bench / OpenRouter / `models.dev`) y los cruza con los IDs normalizados de OpenCode.
   - El pop-up lee siempre desde caché local (<10 ms, funciona offline).
   - Para modelos recién salidos o con nombre en clave sin ranking público aún (ej. `big-pickle`, `iceman-free`), lo indica honestamente y usa sus metadatos del catálogo + métricas reales locales de `opencode.db` hasta que aparezcan en rankings.
3. **Métricas y cuotas reales desde `~/.local/share/opencode/opencode.db` (solo lectura):**
   - **Prohibido** leer tablas de secretos (`credential`, `env_secret`).
   - Lee `session_message` (`type = 'assistant'` y `type = 'idle'`):
     - `tokens` (`input`, `output`, `cache.read`, `cache.write`),
     - latencias reales (`time.firstToken`, `time.completed`),
     - tasa de éxito en *tool calls* / errores,
     - eventos reales `error.type = "provider.free-limit"` (HTTP `429`) para **auto-calibrar** el techo real de cada modelo gratuito y calcular la cuenta atrás de *cooldown*.
4. **Clasificador ligero de prompt + estimador de contexto (local, <2 ms, 0 tokens de IA):**
   - Estima los tokens del hilo actual directamente desde los mensajes ya cargados en memoria en el frontend de T3 Code (cero peticiones a Antigravity).
   - Detecta si la caché del hilo está fría (cambio de proveedor o inactividad >5 min) y calcula el impacto aproximado sobre la cuota restante.
   - Si el prompt adjunta imágenes, prioriza modelos con soporte de visión (ej. `nemotron-3.5-super-vl-free`).

### Módulo B — Plugin nativo de OpenCode (`packages/opencode-plugin`)
- Registrable con `opencode plugin`.
- Lee el presupuesto activo fijado desde el Pre-Flight para la tarea/sesión (`100k / 250k / 600k / Libre`, traducido a tope concreto de tokens y pasos: `10 / 20 / 40 / sin límite`).
- Vigila el consumo real turno a turno y **detiene limpiamente la ejecución** si alcanza el límite configurado, informando del motivo.
- Si detecta `provider.free-limit` (`429`), registra el *cooldown* de inmediato para que el Pre-Flight y el relevo conozcan el estado real al segundo.

### Módulo C — Custom Frontend para T3 Code (`packages/t3-frontend`, basado en `pingdotgg/t3code`)
- Fork/extensión limpia del frontend web de `pingdotgg/t3code`, cargable directamente en T3 Code Desktop mediante **`View → Use Custom Frontend…`** (y reversible en 1 clic con **`View → Restore Bundled Frontend`**).
- **Integración mínima e invisible en el composer:**
  - Inyecta el **mini-anillo de cuota `18px`** junto al selector de modelo **solo cuando el proveedor activo es OpenCode**.
  - Intercepta el envío (`↑` / `Enter`) únicamente cuando se cumplen las reglas de disparo del Pre-Flight.
  - Renderiza el componente `<OpenCodePreFlightModal />` implementando **al pie de la letra** `docs/DISENO_DEFINITIVO.md`.
  - Implementa la acción **«Hilo limpio →»**: genera un resumen compacto local (o prompt de transferencia estructurado) y lanza la tarea en un hilo nuevo de OpenCode ahorrando el arrastre de contexto.

---

## 4. Entorno verificado en esta máquina (26 dic 2026)
- **T3 Code:** `t3 v0.1.15` (soporta `View → Use Custom Frontend…` y `View → Restore Bundled Frontend`).
- **OpenCode:** `opencode v2.6.7` (`opencode models`, `opencode plugin`, `~/.local/share/opencode/opencode.db`).
- **Node:** `v22.23.5` · **Git:** `2.43.0`.
- **Modelos OpenCode detectados actualmente en el equipo:** `opencode/deepseek-v4.1-flash-free`, `opencode/hy4-flash-free`, `opencode/flint-v1.1-free`, `opencode/iceman-free`, `opencode/mimo-v2.6-flash-free`, `opencode/muse-ember-1.1-free`, `opencode/nemotron-3.5-lightning-free`, `opencode/nemotron-3.5-super-vl-free`, `opencode/big-pickle`, más los modelos `nvidia/*` (filtrando auxiliares no-coding).
