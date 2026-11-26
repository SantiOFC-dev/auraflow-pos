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

## Fase 1 · Seguridad del backend

- `src/security.js`: Módulo de criptografía y seguridad. Reemplaza sha256 por `crypto.scrypt`
  con sal aleatoria (`scrypt$N$salt$hash`) y verificación con `timingSafeEqual`. Migración
  transparente: al verificar con éxito un hash sha256 antiguo, se re-hashea automáticamente.
  Implementa `RateLimiter` en memoria y función `escapeHtml`.
- `src/tenantManager.js`:
  - Migración segura en `initMasterDb`: agrega columnas `expires_at` y `last_seen` a `sessions`
    usando `ALTER TABLE` tras inspeccionar `PRAGMA table_info(sessions)`.
  - Las sesiones duran 12 horas. Se eliminan sesiones expiradas en cada login y en cada resolución de sesión.
  - `loginTenant` crea la sesión con el rol real obtenido del tenant (`users`), no siempre "admin".
  - `createDemoSession`: crea sesión de solo lectura para el tenant demo (rol `viewer`).
  - `registerTenant`: exige `admin_pin` de 4 a 6 dígitos numéricos no trivial (distinto de 1234). Genera
    PINs aleatorios de 4 dígitos para `cajero1` y `mesero1` mostrados solo una vez en la respuesta.
- `src/server.js`:
  - `resolveTenant`: eliminó el fallback silencioso a demo. Sin token válido, responde 401 en todas las
    rutas `/api/*`, salvo `/api/auth/register`, `/api/auth/login-tenant`, `/api/auth/demo` y
    `/api/public/catalog/:slug`.
  - Rol `viewer`: cualquier método de mutación (POST, PUT, DELETE, PATCH) devuelve 403 Forbidden.
  - Middleware `requireRole(...roles)`: aplicado a todas las rutas privadas según la matriz de roles
    (admin, cashier, waiter).
  - `POST /api/auth/pin-switch`: ahora exige `pin` y (`username` o `user_id`). Protegido con rate limit de
    5 intentos fallidos cada 5 minutos por IP y usuario.
  - Rate limit aplicado también a `login-tenant` y `register`.
  - `POST /api/sales/reset-demo`: restringido estrictamente a `tenant.slug === 'demo'` y rol `admin`.
    En cualquier tenant real responde 403.
  - SSRF: `POST /api/config` ya no acepta `hacienda_api_url`. La URL del facturador se lee de
    `process.env.HACIENDA_API_URL` (default `http://localhost:3095`).
  - XSS: `receipt-html` escapa todos los valores interpolados (`business_name`, `commercial_name`,
    `id_number`, `phone`, `address`, `docTypeName`, `consecutive`, `clave`, `cashier_name`,
    `customer_name`, `customer_id`, `product_name`, `notes`, `receipt_footer`) con `escapeHtml`.
  - Headers y CORS: CORS restringido por `CORS_ORIGIN` (env, default `*`). Payload express.json bajado
    a 200kb. Headers manuales: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`,
    `Referrer-Policy: strict-origin-when-cross-origin`.
- `public/catalog.html`:
  - `renderProducts` reescrito con `document.createElement` y `textContent` en lugar de `innerHTML`.
- `public/app.js`:
  - `enterDemoMode` usa `POST /api/auth/demo`.
  - Recibos y CSV autenticados mediante `fetch` con cabecera `Authorization: Bearer <token>` y URLs blob.
  - Botón de reinicio demo oculto para tenants reales o no-admin.
  - Formulario de registro incluye campo `admin_pin`.
  - Modal de PIN permite seleccionar el usuario destino y se eliminaron los PINs de ejemplo hardcodeados.

