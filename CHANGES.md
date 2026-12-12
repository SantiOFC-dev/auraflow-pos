# CHANGES — Endurecimiento Integral de AuraFlow POS

## AuraFlow ID y tenant de POS · 2026-12-01

- El acceso de negocio se realiza con AuraFlow ID; el primer ingreso vincula el tenant existente por correo verificado o crea uno con catálogo inicial.
- Las sesiones POS enlazadas vuelven a validar la sesión central; cerrar sesión en POS revoca también AuraFlow ID.
- Se retiraron el login/registro locales de negocio. La demo conserva acceso de solo lectura.
- El índice maestro se respaldó en `data/master.db.before-sso-20261201` antes de agregar las columnas de enlace.

Este documento registra cada decisión arquitectónica, las migraciones automáticas de base de datos,
las nuevas variables de entorno y las pruebas de seguridad y fiscalidad implementadas.
Las decisiones ambiguas se resolvieron eligiendo la opción más segura y se marcan con **Decisión**.

---

## 1. Contexto de Despliegue y Estrategia Git

- El directorio `/root/auraflow-pos` original no era un repositorio Git inicializado.
  Se inicializó un repositorio con un commit base (`main`) preservando el estado inicial sin alterar.
- El servicio `auraflow-pos.service` (systemd) corre en producción sobre el puerto 3030.
  **Decisión:** Todo el desarrollo, refactorización y pruebas se realizaron en una rama aislada `hardening`
  en el worktree `/root/auraflow-pos-hardening`, con commits atómicos por fase.
- Las pruebas intermedias se ejecutaron con `DATA_DIR` en directorios temporales aislados (`/tmp/af-test*`)
  y puertos alternativos (3131, 3999), garantizando cero impacto sobre la base de producción hasta la
  integración final.

---

## 2. Resumen por Fases

### Fase 0 · Verificación y Correcciones Iniciales
- **Corrección de ReferenceError en `public/app.js`:** Se eliminaron los identificadores huérfanos
  `showAuthModal`, `setShowAuthModal`, `handleRegisterTenant` y `handleLoginTenant`. El flujo de salida
  ahora invoca `handleLogoutTenant`, invalida la sesión en el servidor vía `POST /api/auth/logout` y redirige
  a la vista de login.
- **Error Boundary React:** Se agregó el componente `ErrorBoundary` que envuelve la aplicación completa,
  capturando errores de renderizado en React y ofreciendo botones interactivos de "Reintentar" y "Recargar",
  evitando pantallas en blanco.
- **Configuración del entorno:** Se agregaron `data/`, `*.db*`, `node_modules/` y `.env*` a `.gitignore`,
  y `"engines": { "node": ">=22.13" }` a `package.json`.

### Fase 1 · Seguridad del Backend y Sesiones (Prioridad Máxima)
- **Criptografía Robusta (`src/security.js`):**
  - Reemplazo total de hashes planos SHA-256 por funciones derivadas con `crypto.scrypt` con sal aleatoria criptográfica
    por usuario (formato `scrypt$N$salt$hash`) y comparación en tiempo constante con `crypto.timingSafeEqual`.
  - **Migración Transparente:** Si un usuario o PIN coincide con un hash legacy sha256 durante el login o pin-switch,
    se actualiza automáticamente al nuevo formato scrypt en la base de datos sin requerir reset manual.
- **Protección de Sesiones (`sessions`):**
  - Migración con `ALTER TABLE`: Se agregaron las columnas `expires_at` y `last_seen`.
  - Expiración estricta de 12 horas. Las sesiones expiradas se purgan en cada login y al resolver el token.
  - `loginTenant` crea la sesión respetando el rol real del usuario en la base del tenant, eliminando la asunción de "admin" permanente.
- **Autenticación Estricta (`resolveTenant`):**
  - Se eliminó el fallback silencioso al tenant demo. Cualquier ruta bajo `/api/*` sin un token de sesión válido
    responde `401 Unauthorized` (excepto endpoints públicos: registro, login-tenant, demo y catálogo público).
- **Sesión de Solo Lectura para Demo (`POST /api/auth/demo`):**
  - Genera una sesión vinculada al tenant demo con el rol `viewer`.
  - Cualquier intento de mutación HTTP (`POST`, `PUT`, `DELETE`, `PATCH`) por parte de un usuario `viewer`
    responde inmediatamente `403 Forbidden`.
  - El frontend se desacopló de credenciales embebidas (`demo@auraflowtech.lat` / `demo1234`).
- **Control de Acceso Basado en Roles (RBAC):**
  - Middleware `requireRole(...roles)` aplicado a todas las rutas de la API:
    - `admin`: Configuración del negocio, gestión de productos, usuarios, reportes, anulación de ventas con nota de crédito.
    - `cashier`: Venta, cobro, apertura/cierre de turno propio y descuentos hasta 10%.
    - `waiter`: Toma de órdenes, mesas, comandas y pantalla de cocina (KDS).
  - Bloqueo en `/api/sales/reset-demo`: Solo permitido si `tenant.slug === 'demo'` y el rol es `admin`.
    En cualquier tenant real responde `403 Forbidden`.
- **Protección contra Fuerza Bruta (Rate Limiting en Memoria):**
  - Se implementó la clase `RateLimiter` (5 intentos fallidos cada 5 minutos por IP o IP+usuario).
  - Aplicado a `/api/auth/login-tenant`, `/api/auth/register` y `/api/auth/pin-switch`.
  - `pin-switch` ahora exige tanto el PIN como el identificador de usuario (`username` o `user_id`), evitando
    búsquedas a ciegas por colisión de PIN.
  - Al registrar un comercio, se exige un `admin_pin` de 4 a 6 dígitos no trivial (rechaza 1234), y se crean
    `cajero1` y `mesero1` con PINs aleatorios únicos entregados una sola vez.
- **Prevención de SSRF y XSS:**
  - `POST /api/config` ya no permite sobreescribir `hacienda_api_url`. La URL del facturador se lee exclusivamente
    desde la variable de entorno `HACIENDA_API_URL` (por defecto `http://localhost:3095`).
  - Función de sanitización `escapeHtml` aplicada a todos los datos dinámicos interpolados en `/api/sales/:id/receipt-html`.
  - En `public/catalog.html` se reemplazó la inyección de `innerHTML` por manipulación directa del DOM (`textContent` y `createElement`).
- **Descargas Autenticadas y Headers de Seguridad:**
  - Los recibos impresos y la exportación de ventas CSV se solicitan con `fetch` autenticado (`Authorization: Bearer`),
    mostrándose vía `Blob URL` en lugar de enlaces públicos descubribles.
  - CORS configurable mediante `CORS_ORIGIN`.
  - Límite de carga JSON en Express reducido a `200kb`.
  - Cabeceras de seguridad manuales: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`,
    `Referrer-Policy: strict-origin-when-cross-origin` y CSP en el HTML.

### Fase 2 · Lógica de Cobro y Facturación Fiscal (Hacienda CR v4.4)
- **Zona Horaria Oficial:** Se define `process.env.TZ = "America/Costa_Rica"` al inicio del runtime,
  garantizando que la clave numérica de 50 dígitos de Hacienda, los consecutivos y los timestamps de venta
  reflejen con exactitud la hora de Costa Rica.
- **Consecutivos Atómicos sin Condiciones de Carrera:**
  - Creación de la tabla `counters(doc_type, branch, terminal, last_value)` con clave primaria compuesta.
  - Incremento atómico dentro de transacciones inmediatas (`BEGIN IMMEDIATE`) usando
    `INSERT ... ON CONFLICT DO UPDATE SET last_value = counters.last_value + 1 RETURNING last_value`.
  - Consecutivos totalmente independientes por tipo de documento: Factura Electrónica (`01`),
    Nota de Crédito (`03`), Tiquete Electrónico (`04`) y Ticket Interno (`00`).
- **Checkout Atómico e Idempotente:**
  - Verificación previa del estado de la orden: si `order.status === 'paid'`, responde inmediatamente `409 Conflict`.
  - En pagos en efectivo, valida que `amount_paid >= total`.
  - Exige turno de caja abierto: si el cajero no tiene un turno activo, el checkout responde `400 Bad Request`.
  - Transacción atómica integral: reserva de consecutivo, inserción de venta, deducción de inventario (`stock`)
    y marcación de la orden como pagada.
- **Integración con Facturador Electrónico (`src/haciendaIntegration.js`):**
  - **Manejo de Fallos:** Si el facturador no está disponible o responde con error, el estado de la venta se guarda
    como `error` o `pendiente_reintento` con el detalle del error, permitiendo su reintento posterior sin duplicar cobros.
  - **Diferenciación de Modo Local:** En modo simulado, el estado se registra como `local_simulado`, se omite el QR hacia ATV
    y el encabezado del recibo advierte de forma explícita: `*** NO VÁLIDO COMO COMPROBANTE ELECTRÓNICO ***`.
  - **Validación Estricta de Código CABYS:** Se agregó la columna `cabys_code` a `products`. Se valida que contenga
    exactamente 13 dígitos numéricos. No se permite la emisión de facturas o tiquetes electrónicos si algún ítem carece
    de un CABYS válido.
  - **Mapeo Oficial de Tarifas de IVA (Hacienda v4.4):**
    Constante documentada según los lineamientos de la DGT:
    `0% → 01 (Exento/No Sujeto)`, `1% → 02 (Reducida 1%)`, `2% → 03 (Reducida 2%)`, `4% → 04 (Reducida 4%)`, `13% → 08 (Tarifa General 13%)`.
  - **Descuentos y 10% de Servicio Restaurante:**
    - Distribución proporcional del porcentaje de descuento a nivel de cada línea de detalle.
    - **Decisión:** El 10% de servicio en restaurantes se transmite al facturador como una línea de servicio adicional
      con código CABYS `8314100000000` a tarifa exenta `01`, logrando que la sumatoria total del comprobante electrónico
      coincida al céntimo con el cobro en el POS.
- **Módulo Unificado de Cálculo de Impuestos (`src/taxCalculator.js`):**
  - Una sola función compartida por backend, IA y facturador para calcular subtotal, descuentos, base imponible e IVA
    con redondeo bancario a 2 decimales (`Number.EPSILON`).
- **Anulación con Nota de Crédito Electrónica (`POST /api/sales/:id/void`):**
  - Endpoint exclusivo para rol `admin`.
  - Emite un comprobante tipo `03` (Nota de Crédito) referenciando la clave numérica original de la venta.
  - Devuelve automáticamente las cantidades de los productos al stock del inventario dentro de una transacción.
  - Marca la venta como `is_voided = 1`, almacenando el motivo, fecha y consecutivo de la NC.
- **Separación Fiscal y Reporte CSV:**
  - El "Ticket Interno" (`00`) se excluye de los totales de ventas fiscales en el dashboard y en las declaraciones.
  - Endpoint de exportación `GET /api/reports/sales-csv` renombrado a "Exportar ventas (CSV)" con desglose
    de base imponible e IVA por cada tarifa (13%, 4%, 2%, 1%, 0%).
- **Aislamiento por Terminal:**
  - Identificador único de terminal (`terminal_id`) almacenado en `localStorage` y transmitido en `x-terminal-id`.
  - `getOrCreateActiveOrder` aísla las órdenes activas por terminal y tipo de pedido, evitando colisiones entre múltiples cajas.

### Fase 3 · Copiloto IA (`src/gemini.js`)
- **Desacople de Cobro:** Se eliminó la herramienta `checkoutOrderNow` de las declaraciones de Gemini.
  Si el usuario solicita "cóbralo", el modelo responde indicando amablemente al cajero que use el botón `COBRAR`.
  Se eliminó el chip rápido "Pagar en efectivo con 10000".
- **Límites de Descuento en IA:** La herramienta `applyOrderDiscount` verifica el rol del usuario activo, limitando a los
  cajeros a un máximo de 10% de descuento.
- **Desambiguación Inteligente en `findProduct`:**
  - Algoritmo de puntuación por palabras coincidentes.
  - Si existen múltiples coincidencias cercanas, la función retorna la lista de opciones y el modelo pregunta
    al usuario cuál de ellas desea agregar, evitando inserciones erróneas.
- **Aislamiento de Fallos en Herramientas:** Si una llamada de herramienta falla, no se ejecuta el fallback de comandos de texto,
  evitando ejecuciones duplicadas no deseadas.
- **Dictado por Voz Seguro:** La transcripción de voz inserta el texto en el campo de entrada y requiere confirmación
  explícita (Enter o clic en Enviar) antes de procesarse.

### Fase 4 · Frontend Responsive, Accesibilidad y KDS (`public/app.js`, `public/index.html`)
- **Navegación Móvil Adaptable:** Barra de navegación inferior fija para pantallas menores a 768px (POS, Ventas, Catálogo, Más).
  Oculta automáticamente mesas y KDS para comercios que no son de tipo restaurante.
- **Layout Móvil del POS:** En teléfonos, el catálogo de productos ocupa la pantalla completa y el carrito se presenta
  como una barra inferior expandible (`N ítems · ₡Total · COBRAR`).
- **Limpieza de Cabecera:** En pantallas móviles se muestra solo el logo, nombre del local, indicador de estado de Hacienda
  y botón de IA. El selector de modo se trasladó a Configuración, protegido para rol `admin` y con diálogo de confirmación.
- **Modales Nativos Accesibles:** Se erradicaron `alert()`, `confirm()` y `prompt()`, reemplazándolos por componentes
  modales React accesibles y un sistema de notificaciones toast. Soporte universal para cerrar con tecla `Esc`.
- **Atajos de Teclado:** Se configuró `F9` (y `Ctrl+Enter`) para abrir el cobro, evitando colisiones con teclas reservadas del sistema.
- **Lector de Código de Barras Global:** Listener de teclado global que detecta ráfagas de caracteres ingresados en menos de
  50 milisegundos y procesa automáticamente el código de barras aunque el cursor no esté enfocado en el buscador.
- **Validación Estricta de Factura Electrónica (`01`):** El botón de cobro se bloquea hasta que el usuario ingrese un nombre,
  cédula válida (9, 10 o 12 dígitos) y correo electrónico con formato correcto.
- **Generación Local de Códigos QR:** Endpoint `/api/public/qr` utilizando la librería `qrcode`, eliminando la dependencia
  externa de servicios de terceros como `api.qrserver.com`.
- **Flujo de Cocina (KDS) Mejorado:** Botón explícito "Enviar a cocina". Los pedidos solo aparecen en el KDS una vez enviados,
  registrando `sent_to_kitchen_at` y calculando el tiempo transcurrido en minutos con base en marcas de tiempo ISO.

### Fase 5 · Compilación, PWA y Rendimiento
- **Eliminación de Babel Standalone:** Se eliminó la descarga de `@babel/standalone/babel.min.js` (~2.5 MB) en el navegador.
  Se incorporó `esbuild` como script de compilación (`scripts/build.js`), empaquetando y minificando `public/app.js`
  en `public/dist/bundle.js` (~85 KB).
- **Arranque Seguro:** El servidor Express verifica al inicio la existencia de `public/dist/bundle.js`. Si no existe,
  aborta la ejecución con código 1 indicando que debe ejecutarse `npm run build`.
- **Soporte PWA:** Se incorporó `public/manifest.json`, `public/icon.svg` y un Service Worker (`public/sw.js`) que cachea
  el App Shell para carga instantánea y funcionamiento en redes inestables.
- **Políticas de Caché en Express:**
  - `public/dist/`: `Cache-Control: public, max-age=31536000, immutable`.
  - `.html` y `sw.js`: `Cache-Control: no-cache, no-store, must-revalidate`.
- **Limpieza de Código:** Se eliminó el archivo obsoleto `src/db.js` (que requería `better-sqlite3` no instalado) y se limpiaron
  los logs innecesarios de depuración en todo el proyecto.

### Fase 6 · Suite de Pruebas de Humo Automatizada (`scripts/smoke-test.sh`)
- Script Bash integral con limpieza automática (`trap`) que:
  1. Inicia una instancia limpia del servidor en un puerto temporal con una base SQLite aislada en `/tmp`.
  2. Valida respuesta `401 Unauthorized` ante solicitudes sin token.
  3. Registra un nuevo comercio y verifica la creación de sesión admin con PIN seguro.
  4. Valida respuesta `403 Forbidden` al intentar resetear ventas en comercios reales.
  5. Conmuta usuario a cajero vía `pin-switch` y valida bloqueo `403` al intentar anular ventas o crear productos.
  6. Valida rechazo `400 Bad Request` al intentar cobrar sin apertura de turno.
  7. Valida apertura de turno y restricciones de descuento (`400` en >100% y `403` en cajeros >10%).
  8. Ejecuta un checkout exitoso y valida respuesta `409 Conflict` ante un intento inmediato de cobro duplicado.
  9. Anula la venta mediante Nota de Crédito tipo `03`, verificando la restitución de inventario.
  10. Registra un segundo comercio (Tenant B) y valida el aislamiento total de datos: Tenant B no puede leer recibos ni ventas de Tenant A (`404 Not Found`).
  11. Valida el endpoint `/api/auth/demo` y verifica que el rol `viewer` no pueda mutar datos (`403 Forbidden`).

---

## 3. Variables de Entorno

| Variable | Tipo | Por Defecto | Descripción |
|---|---|---|---|
| `PORT` | Entero | `3030` | Puerto TCP en el que escucha el servidor Express. |
| `DATA_DIR` | Ruta | `./data` | Directorio donde se almacenan la base maestra (`master.db`) y las bases por tenant (`tenants/*.db`). |
| `HACIENDA_API_URL` | URL | `http://localhost:3095` | URL base del microservicio facturador de Hacienda Costa Rica. |
| `CORS_ORIGIN` | Cadena | `*` | Origen permitido para solicitudes CORS. |
| `GEMINI_API_KEY` | Cadena | `""` | Llave de API para el copiloto inteligente de Gemini. |
| `TZ` | Zona Horaria | `America/Costa_Rica` | Definida automáticamente en el inicio para sincronización fiscal. |

---

## 4. Limitaciones de Verificación en Producción

Las siguientes funcionalidades no pudieron ser validadas contra los servicios en vivo de Hacienda y requieren credenciales reales de producción o sandbox para su certificación final:
1. **Comunicación en Vivo con el ATV de Hacienda:**
   - La emisión y consulta de estado ante el Ministerio de Hacienda (`POST /comprobantes` y `GET /comprobantes/{clave}`)
     se probó en modo simulado local y contra endpoints de prueba, ya que no se dispone de un certificado criptográfico `.p12`,
     PIN del certificado ni credenciales de usuario IDP (sandbox/producción) de un contribuyente real de Costa Rica.
2. **Recepción de Mensajes de Aceptación/Rechazo de Hacienda:**
   - El procesamiento de los XML de confirmación (`MensajeHacienda`) devueltos por los servidores tributarios
     depende de una llave criptográfica activa y del buzón electrónico del facturador.
3. **Escaneo de Hardware Físico:**
   - La funcionalidad de escaneo de códigos de barras se validó mediante inyección de eventos de teclado de alta velocidad (<50 ms);
     se recomienda verificar con pistolas láser o escáneres USB físicos en el punto de venta de destino.
