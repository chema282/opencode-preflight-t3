# Pre-Flight para T3 Code — Especificación de diseño definitiva

Mockup de referencia definitivo: `docs/mockups/preflight-definitivo.html` (basado fielmente en la propuesta aprobada de Muse en `docs/mockups/preflight-muse-original.html`).
**Implementa el diseño tal cual está especificado aquí. No inventes valores ni añadas ruido visual.**

## Concepto

Pop-up pequeño y rápido de despachar, estilo mezcla Apple/Gemini: cristal suave translúcido, cápsulas, un solo azul tonal de acento y botón de enviar en blanco. Sobrio, sin estética genérica de IA: sin degradados, sin sombras exageradas, sin emojis como iconos, sin barras de dashboard, sin colores extra (**nada de verde**: el único color semántico permitido en anillos es el rojo coral cuando la cuota baja del 15 %, y el ámbar suave exclusivamente en el aviso de hilo cargado).

**Reglas de limpieza cerradas por el usuario:**
- **Sin desplegable «Opciones»** y **sin selector de esfuerzo duplicado** (el esfuerzo se respeta del selector nativo de T3 Code).
- **Sin elementos extra en el composer cuando el modelo activo es de Antigravity.**

## Contenedor

- Ancho: `424px` máximo, `100%` en pantallas estrechas.
- Fondo: `rgba(26,27,31,.92)` con `backdrop-filter: blur(18px) saturate(150%)`.
- Borde: `1px solid rgba(255,255,255,.08)`.
- Radio: `28px`.
- Sombra: `0 22px 60px rgba(0,0,0,.55)` + luz interior superior `inset 0 1px 0 rgba(255,255,255,.06)`.
- Padding: `26px` arriba, `24px` laterales, `22px` abajo.
- Tipografía: `"Google Sans", -apple-system, "SF Pro Text", sans-serif`, base `14px / 1.5`, antialiasing activado.
- Foco teclado (`:focus-visible`): `2px solid #a8c7fa`, `outline-offset: 2px`.

## Cabecera

- Título: `18px`, peso `600`, `letter-spacing: -.015em`, color `#e8eaed`.
  - Normal: «Enviar con OpenCode»
  - Hilo cargado: «Este hilo pesa mucho»
  - 429: «[Modelo] está en pausa»
  - Cargando: «Consultando cuotas»
  - Vacío: «Sin modelos gratuitos»
- Subtítulo: `13.5px`, color `#9aa0a6`, margen `3px` arriba y `20px` abajo. Una línea que explica el porqué (p. ej. «DeepSeek encaja mejor con este prompt.» o «68k tokens, caché fría.»).

## Aviso de contexto (solo estado Hilo cargado)

- Aviso estándar: fondo `#2a2415`, texto `#f5d98b`, radio `14px`, padding `11px 14px`, `13px`, margen inferior `14px`.
  - Izquierda: «Leerlo costaría ~30% de cuota» · Derecha en blanco peso `500`: «Hilo limpio →».
- Si el modelo seleccionado tiene ventana menor que el hilo: fondo `rgba(242,139,130,.13)`, texto `#f6aea9` avisando del desborde + «Hilo limpio →».
- Si el usuario pulsa «Hilo limpio →»: cambia in-place a fondo `rgba(168,199,250,.11)`, texto `#c8ddfd` («Hilo limpio · ~2.8k tokens (−96%)») + acción «Deshacer».

## Filas de modelo

- Layout: flex, centrado vertical, `gap: 14px`, `padding: 13px 14px`, `border-radius: 16px`, `cursor: pointer`.
- Hover: `rgba(255,255,255,.04)`. Seleccionada: `rgba(255,255,255,.07)`. Transición `150ms`.
- **Fila en `429` (`0%`):** `disabled`, `opacity: 0.44`, `cursor: not-allowed`, **saltada por flechas `↑`/`↓`** y no seleccionable.
- Radio button: `20×20px`, círculo, borde `2px #5f6368`.
  - Seleccionado: relleno `#a8c7fa`, borde `#a8c7fa` y anillo interior `box-shadow: inset 0 0 0 3.5px #23242a`.
- Nombre: `14px`, peso `550`, `#e8eaed`. Junto a él, si aplica, «Recomendado» en `12px`, peso `600`, `#a8c7fa`.
- Motivo: `13px`, `#9aa0a6`, una sola línea con elipsis (resume benchmark/capacidad real del modelo para el prompt).
- Se muestran **3 modelos**; el resto tras «Ver más modelos» (`13px`, `#9aa0a6`, `padding: 10px 14px`).

## Anillo de cuota (único indicador, sin porcentaje duplicado)

- Tamaño `46×46px`, a la derecha de la fila, centrado vertical.
- SVG: `r="20"`, trazo `3.5px`, `stroke-linecap="round"`, rotación `-90°`.
- Pista: `rgba(255,255,255,.09)`.
- Arco: `#a8c7fa`. Solo si cuota `≤15%`: `#f28b82`.
- Centro exacto: cifra en `12px`, peso `600`, `tabular-nums`, `#e8eaed`, con `%` en `9px`, peso `500`, `#80868b`.

## Pie (siempre dos filas)

1. «Tope por tarea» (`12.5px`, `#80868b`) a la izquierda + selector segmentado alineado a la derecha (`rgba(255,255,255,.06)`, radio `999px`, `padding: 3px`, alto `36px`): **`10%` / `25%` / `50%` / `Libre`** (`height: 30px`, `padding: 0 11px`, activa `rgba(255,255,255,.15)` y texto `#fff`).
2. Alineados a la derecha (`gap: 10px`, `margin-top: 14px`): **Cancelar** y **Enviar**.
   - Ambos botones: `height: 40px`, `padding: 0 20px`, `border-radius: 999px`, `14px`.
   - **Enviar:** `#f2f3f5`, texto `#101116`, peso `650`. Texto fijo «Enviar».
   - **Cancelar:** sin fondo, texto `#a8c7fa`, peso `500`.

Estado **Cargando**: 3 filas *skeleton* limpias (círculo `20px` + 2 líneas + círculo `46px`) y botón «Enviar» deshabilitado.
Estado **Vacío**: sin filas ni selector de tope; botones «Cerrar» y «Abrir archivo».

## Mini-indicador en el composer de T3 Code (cuando el pop-up está cerrado)

- Aparece **únicamente cuando el proveedor seleccionado es OpenCode** (invisible en Antigravity).
- Cápsula discreta pegada al selector nativo del composer: `background: rgba(255,255,255,.06)`, `border-radius: 999px`, **mini-anillo SVG de `18×18px`** (`#a8c7fa` o `#f28b82` si `≤15%`) + porcentaje tabular. Clicable para abrir el Pre-Flight manualmente.
