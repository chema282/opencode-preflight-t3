# Guía de contribución

Gracias por echar un vistazo a **OpenCode Pre-Flight for T3 Code**. Las contribuciones pequeñas, claras y bien probadas son muy bienvenidas :).

## Dónde hace más falta ayuda

- Pruebas reales y arreglos en **Windows** y **macOS** (hoy el entorno verificado a fondo es Linux).
- Detección automática de `app.asar` en instalaciones **AppImage** de Linux.
- Compatibilidad cuando T3 Code u OpenCode actualicen selectores DOM o APIs de plugins.

## Puesta en marcha local

Requisitos: Node.js `>= 22.5.0`, OpenCode CLI y T3 Code Desktop.

```bash
npm install
npm run build
npm run typecheck
npm test
```

Para comprobar tu instalación local sin tocar otros proyectos:

```bash
npm run preflight:status
```

## Reglas del proyecto (respetar siempre)

1. **Aislamiento total de otros agentes:** prohibido leer credenciales/tokens, hacer llamadas de red o añadir elementos al composer cuando el modelo activo no sea OpenCode (Antigravity, Claude Code, Codex, etc.).
2. **`opencode.db` siempre en solo lectura:** nunca ejecutar SQL sobre tablas de credenciales o cuenta (`credential`, `env_secret`, `account`, `control_account`, `account_state`).
3. **Cero porcentajes inventados:** si el proveedor no publica saldo de cuota real, mostrar consumo 24 h o pausa `429` real.
4. **Diseño minimalista:** respetar los tokens de [`docs/DISENO_DEFINITIVO.md`](./docs/DISENO_DEFINITIVO.md) (sin verde, sin degradados decorativos, sin duplicar el selector de esfuerzo nativo).
5. **Tests de regresión:** si corriges un bug, incluye un test en [`tests/`](./tests) que falle sin tu arreglo (sin mockear formatos de archivo o contratos críticos).

## Cómo enviar una Pull Request

1. Haz un **Fork** del repositorio y crea una rama desde `main` (p. ej. `fix/windows-asar`).
2. Haz cambios pequeños y enfocados en un solo problema.
3. Ejecuta `npm run build && npm run typecheck && npm test`.
4. Abre la **Pull Request** contra `main` rellenando la plantilla y espera a que la CI (Ubuntu + Windows) esté en verde.
