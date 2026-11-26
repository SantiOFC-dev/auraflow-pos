# CHANGES — Endurecimiento de AuraFlow POS

Este documento registra cada decisión tomada, las migraciones de base de datos y las
variables de entorno nuevas. Las decisiones ambiguas se resolvieron eligiendo la opción
más segura y se marcan con **Decisión**.

## Cómo se trabajó (importante para el despliegue)

- El directorio `/root/auraflow-pos` **no era un repositorio git**. Se inicializó git con un
  commit base (`main`) que contiene el código original exactamente como estaba.
- `auraflow-pos.service` (systemd) sirve **en producción** directamente desde
  `/root/auraflow-pos` (puerto 3030) y `public/` se sirve sin caché. Editar ahí habría
  publicado cambios de frontend a medias contra un backend viejo.
  **Decisión:** todo el trabajo se hizo en la rama `hardening`, en un *worktree* aparte
  (`/root/auraflow-pos-hardening`), con un commit por fase. Producción no se tocó ni se reinició.
- Las pruebas se hicieron con `DATA_DIR` apuntando a copias temporales (`/tmp/af-test/...`)
  y `HACIENDA_API_URL` apuntando a un puerto inexistente o a un facturador simulado, para
  **no emitir comprobantes reales** en el facturador que corre en `localhost:3095`.

## Fase 0 · Verificación

- `public/app.js`: se eliminó el modal de autenticación huérfano (usaba `showAuthModal`,
  `setShowAuthModal`, `handleRegisterTenant`, `handleLoginTenant`, nunca declarados →
  `ReferenceError`). El botón "Crear Mi Negocio / Login" ya no existía en el header; los
  botones "Salir" llaman a `handleLogoutTenant`, que ahora además invalida la sesión en el
  servidor (`POST /api/auth/logout`) y vuelve a la pantalla de login existente.
- Se agregó un `ErrorBoundary` de React con "Reintentar" / "Recargar".
- `.gitignore`: `node_modules/`, `data/`, `*.db*`, `.env*`.
- `package.json`: `"engines": { "node": ">=22.13" }`.
- **Nuevo:** `DATA_DIR` (env, opcional) para ubicar las bases SQLite; por defecto `./data`.
  Se agregó para poder probar sin tocar las bases de producción.
