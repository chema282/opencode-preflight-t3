# Política de seguridad

## Qué lee y qué NO lee esta herramienta

**OpenCode Pre-Flight for T3 Code** funciona **100 % en local**:

- **Base de datos de OpenCode (`~/.local/share/opencode/opencode.db`):** se abre estrictamente con `{ readOnly: true }`. Solo consulta métricas de uso, latencias, errores `429` y metadatos de sesión.
- **Tablas prohibidas:** está bloqueado a nivel de código y verificado en [`tests/security/isolation-audit.test.ts`](./tests/security/isolation-audit.test.ts) leer o consultar `credential`, `env_secret`, `account`, `control_account` o `account_state`.
- **Otros agentes (Antigravity, Claude Code, Codex, etc.):** cero lectura de credenciales/tokens, cero peticiones de red y cero modificaciones sobre su composer.
- **Daemon local:** escucha únicamente en `127.0.0.1:47891` con validación de origen/CORS (rechaza orígenes externos y `Origin: null`).
- **Reversibilidad:** puedes restaurar el frontend original de T3 Code en 1 clic (`View → Restore Bundled Frontend`) o eliminar todo con `npm run preflight:uninstall`.

## Cómo reportar una vulnerabilidad

Si encuentras un fallo de seguridad (por ejemplo, exposición de datos sensibles, bypass de CORS/origen o ejecución inesperada de comandos), **no abras una Issue pública**.

Repórtalo de forma privada desde la pestaña **Security → Advisories → Report a vulnerability** de este repositorio en GitHub. Incluye versión, sistema operativo y pasos mínimos para reproducirlo.
