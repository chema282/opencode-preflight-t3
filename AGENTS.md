# Instrucciones para agentes — Pop Up Open Code

Este repositorio implementa **OpenCode Pre-Flight & Quota Guard**: un **Custom Frontend para T3 Code** (`pingdotgg/t3code`, cargado vía `View → Use Custom Frontend…`) + **motor local de métricas/benchmarks** + **plugin nativo de OpenCode** (`opencode plugin`).

## Lectura obligatoria al iniciar cualquier hilo o subagente
1. `docs/ESPECIFICACION_PRODUCTO.md` — flujo UX exacto, arquitectura técnica, integración con `opencode.db`, catálogo dinámico y auto-refresco de benchmarks públicos.
2. `docs/DISENO_DEFINITIVO.md` — especificación visual exacta (aprobada por el usuario, basada en la propuesta de Muse). **No inventar valores visuales ni añadir ruido.**
3. `docs/mockups/preflight-definitivo.html` — referencia visual e interactiva definitiva.

## Reglas duras del proyecto (respetar SIEMPRE)
- **Antigravity 100 % aislado (cero riesgo de baneo):** nunca leer ni tocar credenciales/tokens de Antigravity, nunca hacer llamadas de red a endpoints de Antigravity, y nunca añadir elementos al composer cuando el modelo activo es de Antigravity. Todo actúa **exclusivamente sobre modelos de OpenCode**.
- **Diseño visual exacto (cero *AI slop*):** seguir al pie de la letra `docs/DISENO_DEFINITIVO.md` (`rgba(26,27,31,.92)`, `28px`, `#a8c7fa`, `#f2f3f5`, coral `#f28b82` solo si cuota `≤15 %`, cero verde, cero degradados decorativos, cero emojis como iconos, cero cajas anidadas).
- **Complemento limpio del composer nativo de T3 Code:** no duplicar el selector de esfuerzo (respetar el esfuerzo elegido en T3 Code) y no añadir desplegable «Opciones».
- **Catálogo 100 % dinámico (cero listas fijas):** leer siempre el catálogo vivo de OpenCode / T3 Code y refrescar automáticamente los benchmarks públicos cuando cambie la lista de modelos del proveedor.
- **Seguridad y Git:** solo lectura sobre `~/.local/share/opencode/opencode.db` (nunca leer la tabla `credential` ni `env_secret`). No hacer `git push` sin permiso explícito.
