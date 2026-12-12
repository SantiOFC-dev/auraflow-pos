"use strict";
// FASE 2.1: Zona horaria America/Costa_Rica
process.env.TZ = process.env.TZ || "America/Costa_Rica";

const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const QRCode = require("qrcode");
const {
  masterDb,
  initMasterDb,
  getTenantDb,
  registerTenant,
  loginTenant,
  loginTenantWithIdentity,
  createDemoSession,
  hashPassword
} = require("./tenantManager");
const { verifyAuraFlowIdentity, getCookieToken } = require("./auraflowId");
const {
  RateLimiter,
  escapeHtml,
  verifySecret,
  hashSecretSync
} = require("./security");
const {
  HACIENDA_TAX_CODES,
  getTaxRateCode,
  round2,
  isValidCabys,
  calculateLineAmounts,
  recalculateOrderTotals
} = require("./taxCalculator");
const { processAiCashierPrompt, findProduct } = require("./gemini");
const { emitirDocumentoHacienda } = require("./haciendaIntegration");

// Initialize Master Multi-Tenant DB
initMasterDb();

const app = express();
const PORT = Number(process.env.PORT || 3030);
const HACIENDA_API_URL = process.env.HACIENDA_API_URL || "http://127.0.0.1:3095";
const ALLOWED_CORS_ORIGINS = new Set([
  "https://pos.auraflowtech.lat",
  "https://auraflowtech.lat",
  ...(process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(",").map(s => s.trim()).filter(s => s && s !== "*")
    : [])
]);

// CORS estricto: nunca reflejar orígenes arbitrarios con credentials: true
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOWED_CORS_ORIGINS.has(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true
  })
);

// Payload limit 200kb (FASE 1.11)
app.use(express.json({ limit: "200kb" }));

// Security headers (Helmet-equivalente manual: FASE 1.11)
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// Verify compiled bundle exists before serving (FASE 5.1)
const bundlePath = path.join(__dirname, "..", "public", "dist", "bundle.js");
if (!fs.existsSync(bundlePath)) {
  console.error("❌ ERROR: El bundle compilado (public/dist/bundle.js) no existe. El servidor no puede arrancar sin un build exitoso. Ejecuta 'npm run build'.");
  process.exit(1);
}

// Static assets (FASE 5.3: Cache headers)
app.use(
  express.static(path.join(__dirname, "..", "public"), {
    setHeaders: (res, filePath) => {
      if (filePath.includes(path.sep + "dist" + path.sep) || filePath.endsWith("dist/bundle.js") || filePath.endsWith("bundle.js")) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (filePath.endsWith(".html") || filePath.endsWith("sw.js")) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
      } else {
        res.setHeader("Cache-Control", "public, max-age=3600");
      }
    }
  })
);

// Rate Limiters en memoria (FASE 1.5)
const loginLimiter = new RateLimiter({ windowMs: 5 * 60 * 1000, max: 5 });
const registerLimiter = new RateLimiter({ windowMs: 5 * 60 * 1000, max: 5 });
const pinSwitchLimiter = new RateLimiter({ windowMs: 5 * 60 * 1000, max: 5 });

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return String(forwarded).split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "127.0.0.1";
}

// Public routes for digital menu / catalog
app.get(["/catalog/:slug", "/menu/:slug"], (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "catalog.html"));
});

// Public health check verifying masterDb
app.get("/api/health", (_req, res) => {
  try {
    const row = masterDb.prepare("SELECT 1 AS ok").get();
    if (!row || row.ok !== 1) throw new Error("masterDb check failed");
    res.json({ ok: true, service: "auraflow-pos", db: "ok" });
  } catch (err) {
    res.status(503).json({ ok: false, service: "auraflow-pos", error: err.message });
  }
});

// Multi-Tenant Session Resolution Middleware (FASE 1.1 y 1.3)
async function resolveTenant(req, res, next) {
  if (req.path.startsWith("/api/") && typeof req.query.token === "string" && req.query.token.length > 0) {
    return res.status(400).json({ error: "No se permite enviar token en query string; usa el header Authorization: Bearer." });
  }
  const authHeader = req.headers.authorization;
  const token = authHeader?.replace(/^Bearer\s+/i, "");

  if (token) {
    const session = masterDb.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
    if (session) {
      const nowIso = new Date().toISOString();
      if (session.expires_at && session.expires_at < nowIso) {
        masterDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
        req.tenant = null; req.user = null; req.db = null;
        return next();
      }

      if (session.identity_subject) {
        const central = await verifyAuraFlowIdentity(req, true);
        if (!central.ok && central.status === 503) {
          return res.status(503).json({ error: "AuraFlow ID no disponible; intenta de nuevo en unos minutos." });
        }
        if (!central.ok || central.identity.id !== session.identity_subject) {
          masterDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
          req.tenant = null; req.user = null; req.db = null;
          return next();
        }
      }

      const tenant = masterDb.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active'").get(session.tenant_id);
      if (tenant) {
        masterDb.prepare("UPDATE sessions SET last_seen = ? WHERE token = ?").run(nowIso, token);
        req.tenant = tenant;
        req.user = { id: session.user_id, username: session.user_name, name: session.user_name, role: session.user_role };
        req.db = getTenantDb(tenant.id);
        return next();
      }
    }
  }

  req.tenant = null;
  req.user = null;
  req.db = null;
  next();
}

app.use((req, res, next) => {
  resolveTenant(req, res, next).catch(next);
});

// Middleware to enforce authentication on all private API endpoints (FASE 1.1)
app.use((req, res, next) => {
  if (
    req.path === "/api/health" ||
    req.path.startsWith("/api/public/") ||
    req.path === "/api/auth/register" ||
    req.path === "/api/auth/login-tenant" ||
    req.path === "/api/auth/sso" ||
    req.path === "/api/auth/demo" ||
    !req.path.startsWith("/api/")
  ) {
    return next();
  }

  if (!req.tenant || !req.db || !req.user) {
    return res.status(401).json({ error: "Sesión requerida. Por favor inicia sesión." });
  }

  // FASE 1.2: Los POST/PUT/DELETE de un viewer devuelven 403
  if (req.user.role === "viewer" && ["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) {
    return res.status(403).json({ error: "Modo demo de solo lectura. Acción no permitida para observadores." });
  }

  next();
});

// Role enforcement middleware (FASE 1.6)
function requireRole(...allowedRoles) {
  const roles = allowedRoles.flat();
  return (req, res, next) => {
    if (!req.user || !req.tenant) {
      return res.status(401).json({ error: "Sesión requerida" });
    }
    if (req.user.role === "viewer") {
      return res.status(403).json({ error: "Modo demo de solo lectura" });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Acceso denegado. Se requiere uno de los siguientes roles: ${roles.join(", ")}`
      });
    }
    next();
  };
}

function getTenantConfig(db) {
  const cfg = db.prepare("SELECT * FROM business_config WHERE id = 1").get();
  if (cfg) {
    // SSRF: siempre usar HACIENDA_API_URL desde el entorno (FASE 1.8)
    cfg.hacienda_api_url = HACIENDA_API_URL;
  }
  return cfg;
}

// ----------------------------------------------------
// MULTI-TENANT AUTH & REGISTRATION ENDPOINTS
// ----------------------------------------------------
app.post("/api/auth/register", (_req, res) => {
  res.status(410).json({ error: "El alta de negocios se realiza en AuraFlow App Portal. Luego entra aquí con AuraFlow ID." });
});

app.post("/api/auth/login-tenant", (_req, res) => {
  res.status(410).json({ error: "El acceso por contraseña local fue retirado. Continúa con AuraFlow ID." });
});

// AuraFlow ID login exchange; the opaque central session is never used as a POS tenant token.
app.get("/api/auth/sso", async (req, res) => {
  const verified = await verifyAuraFlowIdentity(req);
  if (!verified.ok) {
    const status = verified.status === 503 ? 503 : verified.status;
    return res.status(status).json({ error: status === 503 ? "AuraFlow ID no disponible" : "Inicia sesión con AuraFlow ID" });
  }
  try {
    const result = loginTenantWithIdentity(verified.identity);
    return res.json({ ok: true, ...result, auth_provider: "auraflow-id" });
  } catch (err) {
    return res.status(403).json({ error: err.message });
  }
});

// FASE 1.2: POST /api/auth/demo
app.post("/api/auth/demo", (_req, res) => {
  try {
    const result = createDemoSession();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (token) masterDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  const identityToken = getCookieToken(req);
  if (identityToken) {
    try {
      await fetch(process.env.AURAFLOW_LOGOUT_URL || "http://127.0.0.1:8000/api/sso/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${identityToken}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(2500)
      });
    } catch {}
  }
  res.json({ ok: true });
});

app.get("/api/auth/tenant-info", (req, res) => {
  if (!req.tenant) return res.status(401).json({ error: "No autenticado" });
  res.json({
    tenant: {
      id: req.tenant.id,
      slug: req.tenant.slug,
      business_name: req.tenant.business_name,
      business_type: req.tenant.business_type,
      email: req.tenant.email,
      plan: req.tenant.plan
    },
    user: req.user
  });
});

// FASE 1.5: Quick PIN Switch inside the tenant con user_id/username y rate limit
app.post("/api/auth/pin-switch", async (req, res) => {
  const { pin, username, user_id } = req.body;
  if (!pin) return res.status(400).json({ error: "PIN requerido" });
  if (!username && (user_id === undefined || user_id === null)) {
    return res.status(400).json({ error: "Debe especificar el usuario o user_id para cambiar de PIN" });
  }

  const ip = getClientIp(req);
  const identifier = username ? String(username).toLowerCase() : String(user_id);
  const rateKey = `${ip}:${identifier}`;
  const rate = pinSwitchLimiter.check(rateKey);
  if (rate.blocked) {
    return res.status(429).json({ error: `Demasiados intentos fallidos de PIN. Bloqueado temporalmente (${rate.retryAfterSec}s).` });
  }

  let user = null;
  if (user_id !== undefined && user_id !== null) {
    user = req.db.prepare("SELECT id, username, name, role, pin_hash, active FROM users WHERE id = ? AND active = 1").get(user_id);
  } else {
    user = req.db.prepare("SELECT id, username, name, role, pin_hash, active FROM users WHERE LOWER(username) = ? AND active = 1").get(identifier);
  }

  if (!user) {
    pinSwitchLimiter.hit(rateKey);
    return res.status(401).json({ error: "Usuario no encontrado en este comercio" });
  }

  const verified = await verifySecret(pin, user.pin_hash);
  if (!verified.ok) {
    pinSwitchLimiter.hit(rateKey);
    return res.status(401).json({ error: "PIN incorrecto para este usuario" });
  }

  // Éxito: resetear rate limit
  pinSwitchLimiter.reset(rateKey);

  // Migración transparente si el hash era antiguo
  if (verified.needsRehash) {
    const newHash = hashSecretSync(pin);
    req.db.prepare("UPDATE users SET pin_hash = ? WHERE id = ?").run(newHash, user.id);
  }

  // Update session record
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (token) {
    masterDb.prepare("UPDATE sessions SET user_id = ?, user_name = ?, user_role = ?, last_seen = ? WHERE token = ?").run(
      user.id, user.name, user.role, new Date().toISOString(), token
    );
  }

  const safeUser = { id: user.id, username: user.username, name: user.name, role: user.role };
  req.user = safeUser;
  res.json({ ok: true, user: safeUser });
});

app.get("/api/auth/me", (req, res) => {
  res.json({ user: req.user, tenant: req.tenant });
});

app.get("/api/users", requireRole("admin"), (req, res) => {
  const users = req.db.prepare("SELECT id, username, name, role, active, created_at FROM users").all();
  res.json({ users });
});

// ----------------------------------------------------
// CONFIG & BUSINESS MODES (PER TENANT)
// ----------------------------------------------------
app.get("/api/config", (req, res) => {
  const cfg = getTenantConfig(req.db);
  res.json({ config: cfg });
});

app.post("/api/config", requireRole("admin"), (req, res) => {
  // FASE 1.8 (SSRF): NO se acepta hacienda_api_url desde el body
  const {
    business_type,
    business_name,
    commercial_name,
    id_number,
    phone,
    email,
    address,
    currency,
    tax_rate_default,
    service_charge_percent,
    scanner_beep,
    receipt_header,
    receipt_footer,
    hacienda_enabled
  } = req.body;

  req.db.prepare(`
    UPDATE business_config
    SET business_type = COALESCE(?, business_type),
        business_name = COALESCE(?, business_name),
        commercial_name = COALESCE(?, commercial_name),
        id_number = COALESCE(?, id_number),
        phone = COALESCE(?, phone),
        email = COALESCE(?, email),
        address = COALESCE(?, address),
        currency = COALESCE(?, currency),
        tax_rate_default = COALESCE(?, tax_rate_default),
        service_charge_percent = COALESCE(?, service_charge_percent),
        scanner_beep = COALESCE(?, scanner_beep),
        receipt_header = COALESCE(?, receipt_header),
        receipt_footer = COALESCE(?, receipt_footer),
        hacienda_enabled = COALESCE(?, hacienda_enabled),
        updated_at = datetime('now', 'localtime')
    WHERE id = 1
  `).run(
    business_type ?? null, business_name ?? null, commercial_name ?? null, id_number ?? null, phone ?? null, email ?? null, address ?? null,
    currency ?? null, tax_rate_default ?? null, service_charge_percent ?? null, scanner_beep ?? null,
    receipt_header ?? null, receipt_footer ?? null, hacienda_enabled ?? null
  );

  // Sync business_name with master DB
  if (business_name && req.tenant) {
    masterDb.prepare("UPDATE tenants SET business_name = ?, business_type = COALESCE(?, business_type) WHERE id = ?").run(
      business_name, business_type ?? null, req.tenant.id
    );
  }

  res.json({ ok: true, config: getTenantConfig(req.db) });
});

// ----------------------------------------------------
// CASH SHIFTS (CONTROL DE CAJA PER TENANT)
// ----------------------------------------------------
app.get("/api/shifts/current", (req, res) => {
  const shift = req.db.prepare("SELECT * FROM cash_shifts WHERE status = 'abierta' ORDER BY id DESC LIMIT 1").get();
  res.json({ shift: shift || null });
});

app.post("/api/shifts/open", requireRole("admin", "cashier"), (req, res) => {
  const { initial_cash = 0, notes = "" } = req.body;
  const current = req.db.prepare("SELECT id FROM cash_shifts WHERE status = 'abierta' LIMIT 1").get();
  if (current) return res.status(400).json({ error: "Ya existe un turno de caja abierto en este comercio." });

  const ins = req.db.prepare(`
    INSERT INTO cash_shifts (user_id, user_name, initial_cash, notes, status)
    VALUES (?, ?, ?, ?, 'abierta')
  `).run(req.user.id, req.user.name, initial_cash, notes);

  const shift = req.db.prepare("SELECT * FROM cash_shifts WHERE id = ?").get(ins.lastInsertRowid);
  res.json({ ok: true, shift });
});

app.post("/api/shifts/close", requireRole("admin", "cashier"), (req, res) => {
  const { actual_cash = 0, notes = "" } = req.body;
  const shift = req.db.prepare("SELECT * FROM cash_shifts WHERE status = 'abierta' ORDER BY id DESC LIMIT 1").get();
  if (!shift) return res.status(400).json({ error: "No hay turno de caja abierto para cerrar." });

  // Si es cajero, solo puede cerrar su propio turno o admin
  if (req.user.role === "cashier" && shift.user_id !== req.user.id) {
    return res.status(403).json({ error: "No tienes permiso para cerrar el turno de otro cajero." });
  }

  const cashSales = req.db.prepare(`
    SELECT COALESCE(SUM(total), 0) as total_cash
    FROM sales
    WHERE shift_id = ? AND payment_method = '01'
  `).get(shift.id).total_cash;

  const expected = shift.initial_cash + cashSales;
  const difference = actual_cash - expected;

  req.db.prepare(`
    UPDATE cash_shifts
    SET closed_at = datetime('now', 'localtime'),
        expected_cash = ?,
        actual_cash = ?,
        difference = ?,
        notes = ?,
        status = 'cerrada'
    WHERE id = ?
  `).run(expected, actual_cash, difference, notes, shift.id);

  const closed = req.db.prepare("SELECT * FROM cash_shifts WHERE id = ?").get(shift.id);
  res.json({ ok: true, shift: closed });
});

// ----------------------------------------------------
// CATALOG: PRODUCTS & CATEGORIES (PER TENANT)
// ----------------------------------------------------
app.get("/api/categories", (req, res) => {
  const cats = req.db.prepare("SELECT * FROM categories ORDER BY id ASC").all();
  res.json({ categories: cats });
});

app.get("/api/products", (req, res) => {
  const { category_id, search, q, business_type, limit, offset, page } = req.query;
  const searchTerm = search || q;
  let query = "SELECT p.*, c.name as category_name FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.active = 1";
  const params = [];

  if (category_id) {
    query += " AND p.category_id = ?";
    params.push(category_id);
  }

  if (business_type && business_type !== "all") {
    query += " AND (p.business_type = ? OR p.business_type = 'all')";
    params.push(business_type);
  }

  if (searchTerm) {
    const s = `%${searchTerm.toLowerCase()}%`;
    query += " AND (LOWER(p.name) LIKE ? OR p.barcode LIKE ? OR LOWER(p.sku) LIKE ?)";
    params.push(s, s, s);
  }

  query += " ORDER BY p.name ASC";

  if (limit) {
    const l = Math.max(1, parseInt(limit, 10) || 50);
    const o = page ? (Math.max(1, parseInt(page, 10)) - 1) * l : (parseInt(offset, 10) || 0);
    query += " LIMIT ? OFFSET ?";
    params.push(l, o);
  }

  const products = req.db.prepare(query).all(...params);
  res.json({ products });
});

app.post("/api/products", requireRole("admin"), (req, res) => {
  const { barcode, sku, name, description, category_id, price, cost = 0, tax_rate = 13, unit = "un", stock = 100, business_type = "all", image_url = "", cabys_code = null } = req.body;
  if (!name || price === undefined) return res.status(400).json({ error: "Nombre y precio son requeridos" });
  if (Number(price) < 0) return res.status(400).json({ error: "El precio no puede ser negativo" });

  if (cabys_code && !isValidCabys(cabys_code)) {
    return res.status(400).json({ error: "El código CABYS debe contener exactamente 13 dígitos numéricos" });
  }

  const finalBarcode = barcode || `PRD-${Date.now().toString().slice(-6)}`;
  try {
    const ins = req.db.prepare(`
      INSERT INTO products (barcode, sku, name, description, category_id, price, cost, tax_rate, unit, stock, business_type, image_url, cabys_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(finalBarcode, sku || finalBarcode, name, description || "", category_id || null, price, cost, tax_rate, unit, stock, business_type, image_url, cabys_code || null);

    const product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(ins.lastInsertRowid);
    res.json({ ok: true, product });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/products/:id", requireRole("admin"), (req, res) => {
  const id = req.params.id;
  const { barcode, sku, name, description, category_id, price, cost, tax_rate, unit, stock, business_type, image_url, cabys_code } = req.body;

  if (price !== undefined && Number(price) < 0) {
    return res.status(400).json({ error: "El precio no puede ser negativo" });
  }

  if (cabys_code !== undefined && cabys_code !== null && cabys_code !== "" && !isValidCabys(cabys_code)) {
    return res.status(400).json({ error: "El código CABYS debe contener exactamente 13 dígitos numéricos" });
  }

  req.db.prepare(`
    UPDATE products
    SET barcode = COALESCE(?, barcode),
        sku = COALESCE(?, sku),
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        category_id = COALESCE(?, category_id),
        price = COALESCE(?, price),
        cost = COALESCE(?, cost),
        tax_rate = COALESCE(?, tax_rate),
        unit = COALESCE(?, unit),
        stock = COALESCE(?, stock),
        business_type = COALESCE(?, business_type),
        image_url = COALESCE(?, image_url),
        cabys_code = COALESCE(?, cabys_code)
    WHERE id = ?
  `).run(
    barcode ?? null, sku ?? null, name ?? null, description ?? null, category_id ?? null,
    price ?? null, cost ?? null, tax_rate ?? null, unit ?? null, stock ?? null,
    business_type ?? null, image_url ?? null, cabys_code ?? null, id
  );

  const product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(id);
  res.json({ ok: true, product });
});

app.delete("/api/products/:id", requireRole("admin"), (req, res) => {
  req.db.prepare("UPDATE products SET active = 0 WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// ----------------------------------------------------
// INVENTORY & QR ENDPOINTS (SUPERMARKET SHELF LABELS & STOCK)
// ----------------------------------------------------
app.get("/api/products/:id/qr", async (req, res) => {
  const product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(req.params.id);
  if (!product) return res.status(404).json({ error: "Producto no encontrado" });

  const codeValue = product.barcode || product.sku || `PRD-${product.id}`;
  try {
    const qrDataUrl = await QRCode.toDataURL(codeValue, {
      width: 280,
      margin: 2,
      color: { dark: "#0f172a", light: "#ffffff" }
    });
    res.json({ ok: true, product, code: codeValue, qr_data_url: qrDataUrl });
  } catch (err) {
    res.status(500).json({ error: "Error generando código QR: " + err.message });
  }
});

app.post("/api/inventory/quick-adjust", requireRole(["owner", "admin", "manager"]), (req, res) => {
  const { product_id, code, change_qty, new_stock, reason } = req.body;
  let product = null;
  if (product_id) {
    product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(product_id);
  } else if (code) {
    product = req.db.prepare("SELECT * FROM products WHERE (barcode = ? OR sku = ?) AND active = 1").get(code, code);
  }

  if (!product) {
    return res.status(404).json({ error: "Producto no encontrado en inventario" });
  }

  const prevStock = Number(product.stock) || 0;
  let targetStock = prevStock;

  if (new_stock !== undefined && new_stock !== null) {
    targetStock = Math.max(0, Number(new_stock) || 0);
  } else if (change_qty !== undefined && change_qty !== null) {
    targetStock = Math.max(0, prevStock + Number(change_qty));
  } else {
    return res.status(400).json({ error: "Debe indicar change_qty o new_stock" });
  }

  req.db.prepare("UPDATE products SET stock = ? WHERE id = ?").run(targetStock, product.id);
  const updatedProduct = req.db.prepare("SELECT * FROM products WHERE id = ?").get(product.id);

  res.json({
    ok: true,
    product: updatedProduct,
    previous_stock: prevStock,
    new_stock: targetStock,
    difference: round2(targetStock - prevStock),
    reason: reason || "Ajuste rápido QR"
  });
});

app.get("/api/products/labels-html", async (req, res) => {
  const { id, category_id, search, limit } = req.query;
  let query = "SELECT p.*, c.name as category_name FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.active = 1";
  const params = [];

  if (id) {
    query += " AND p.id = ?";
    params.push(id);
  }
  if (category_id) {
    query += " AND p.category_id = ?";
    params.push(category_id);
  }
  if (search) {
    const s = `%${String(search).toLowerCase()}%`;
    query += " AND (LOWER(p.name) LIKE ? OR p.barcode LIKE ? OR LOWER(p.sku) LIKE ?)";
    params.push(s, s, s);
  }

  query += " ORDER BY p.name ASC";
  if (limit) {
    query += " LIMIT ?";
    params.push(Math.min(300, parseInt(limit, 10) || 50));
  } else if (!id) {
    query += " LIMIT 200";
  }

  const products = req.db.prepare(query).all(...params);
  const businessName = req.tenant?.business_name || "AuraFlow Supermercado";

  const labels = [];
  for (const p of products) {
    const codeValue = p.barcode || p.sku || `PRD-${p.id}`;
    let qrDataUrl = "";
    try {
      qrDataUrl = await QRCode.toDataURL(codeValue, {
        width: 130,
        margin: 1,
        color: { dark: "#0f172a", light: "#ffffff" }
      });
    } catch (e) {
      qrDataUrl = "";
    }

    const basePrice = Number(p.price) || 0;
    const taxRate = Number(p.tax_rate) || 0;
    const taxAmount = round2(basePrice * (taxRate / 100));
    const totalPrice = round2(basePrice + taxAmount);

    labels.push({
      ...p,
      codeValue,
      qrDataUrl,
      basePrice,
      taxRate,
      taxAmount,
      totalPrice
    });
  }

  const fmtCRC = (val) => "₡" + Number(val || 0).toLocaleString("es-CR", { minimumFractionDigits: 0, maximumFractionDigits: 0 });

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Etiquetas de Góndola y Precio QR - ${escapeHtml(businessName)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #f1f5f9;
      color: #0f172a;
      padding: 20px;
    }
    .toolbar {
      position: sticky;
      top: 0;
      background: #1e293b;
      color: white;
      padding: 12px 20px;
      border-radius: 8px;
      margin-bottom: 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
      z-index: 100;
    }
    .toolbar h1 { font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .toolbar .actions { display: flex; gap: 10px; }
    .btn {
      background: #2563eb;
      color: white;
      border: none;
      padding: 8px 16px;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: background 0.2s;
    }
    .btn:hover { background: #1d4ed8; }
    .btn-secondary { background: #475569; }
    .btn-secondary:hover { background: #334155; }

    .labels-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
      gap: 12px;
    }

    /* Standard Supermarket Shelf Tag (Etiqueta de Góndola) */
    .label-card {
      background: #ffffff;
      border: 1.5px dashed #94a3b8;
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      position: relative;
      page-break-inside: avoid;
      break-inside: avoid;
      min-height: 140px;
    }
    .label-header {
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 4px;
      margin-bottom: 6px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .store-badge {
      font-size: 9px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #64748b;
    }
    .unit-badge {
      font-size: 9px;
      background: #e2e8f0;
      color: #334155;
      padding: 1px 5px;
      border-radius: 4px;
      font-weight: 700;
    }
    .product-title {
      font-size: 13px;
      font-weight: 800;
      line-height: 1.25;
      color: #0f172a;
      margin-bottom: 8px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      min-height: 32px;
    }
    .label-body {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .price-col {
      flex: 1;
    }
    .price-main {
      font-size: 24px;
      font-weight: 900;
      color: #047857;
      letter-spacing: -0.5px;
      line-height: 1;
      margin-bottom: 2px;
    }
    .tax-detail {
      font-size: 9.5px;
      color: #475569;
      font-weight: 600;
    }
    .sku-detail {
      font-size: 9px;
      font-family: monospace;
      color: #64748b;
      margin-top: 4px;
    }
    .qr-col {
      width: 72px;
      height: 72px;
      flex-shrink: 0;
      background: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .qr-col img {
      width: 100%;
      height: 100%;
      display: block;
      image-rendering: pixelated;
    }
    .label-footer {
      margin-top: 6px;
      padding-top: 4px;
      border-top: 1px dotted #cbd5e1;
      display: flex;
      justify-content: space-between;
      font-size: 8.5px;
      color: #94a3b8;
      font-family: monospace;
    }

    @media print {
      body { background: white; padding: 0; }
      .toolbar { display: none !important; }
      .labels-grid {
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
      }
      .label-card {
        border: 1px solid #64748b;
        border-radius: 4px;
        box-shadow: none;
      }
      @page {
        margin: 8mm;
        size: letter;
      }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <h1>🏷️ Etiquetas de Góndola y Códigos QR (${labels.length} productos)</h1>
    <div class="actions">
      <button class="btn btn-secondary" onclick="window.close()">✕ Cerrar</button>
      <button class="btn" onclick="window.print()">🖨️ Imprimir Etiquetas</button>
    </div>
  </div>

  <div class="labels-grid">
    ${labels.map(l => `
      <div class="label-card">
        <div class="label-header">
          <span class="store-badge">${escapeHtml(businessName)}</span>
          <span class="unit-badge">${escapeHtml(l.unit || "un")}</span>
        </div>
        <div class="product-title" title="${escapeHtml(l.name)}">${escapeHtml(l.name)}</div>
        <div class="label-body">
          <div class="price-col">
            <div class="price-main">${fmtCRC(l.totalPrice)}</div>
            <div class="tax-detail">IVA Incluido (${l.taxRate}%)</div>
            <div class="sku-detail">Base: ${fmtCRC(l.basePrice)}</div>
          </div>
          <div class="qr-col">
            ${l.qrDataUrl ? `<img src="${l.qrDataUrl}" alt="${escapeHtml(l.codeValue)}" />` : ""}
          </div>
        </div>
        <div class="label-footer">
          <span>COD: ${escapeHtml(l.codeValue)}</span>
          ${l.cabys_code ? `<span>CABYS: ${escapeHtml(l.cabys_code)}</span>` : `<span>Stock: ${l.stock}</span>`}
        </div>
      </div>
    `).join("")}
  </div>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// ----------------------------------------------------
// RESTAURANT TABLES (PER TENANT)
// ----------------------------------------------------
app.get("/api/tables", (req, res) => {
  const tables = req.db.prepare(`
    SELECT t.*, o.total as order_total, o.customer_name
    FROM tables t
    LEFT JOIN orders o ON t.current_order_id = o.id AND o.status = 'pending'
    ORDER BY t.zone ASC, t.number ASC
  `).all();
  res.json({ tables });
});

// ----------------------------------------------------
// ORDERS & CART OPERATIONS (PER TENANT)
// ----------------------------------------------------
/**
 * Consecutivos atómicos por tipo de documento según normativa DGT Costa Rica (FASE 2.2)
 */
function getNextConsecutive(db, docType = "04", branch = "001", terminal = "00001") {
  const b = String(branch || "001").padStart(3, "0");
  const t = String(terminal || "00001").padStart(5, "0");
  const dt = String(docType || "04").padStart(2, "0");

  db.exec(`
    CREATE TABLE IF NOT EXISTS counters (
      doc_type TEXT NOT NULL,
      branch TEXT NOT NULL,
      terminal TEXT NOT NULL,
      last_value INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (doc_type, branch, terminal)
    );
  `);

  const countRow = db.prepare("SELECT COUNT(*) as c FROM counters WHERE doc_type = ? AND branch = ? AND terminal = ?").get(dt, b, t);
  if (!countRow || countRow.c === 0) {
    const existingSales = db.prepare("SELECT COUNT(*) as c FROM sales WHERE doc_type = ?").get(dt);
    db.prepare(`
      INSERT OR IGNORE INTO counters (doc_type, branch, terminal, last_value)
      VALUES (?, ?, ?, ?)
    `).run(dt, b, t, existingSales ? existingSales.c : 0);
  }

  const res = db.prepare(`
    INSERT INTO counters (doc_type, branch, terminal, last_value)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(doc_type, branch, terminal)
    DO UPDATE SET last_value = counters.last_value + 1
    RETURNING last_value
  `).get(dt, b, t);

  return res.last_value;
}

function getOrCreateActiveOrder(db, userId, userName, orderType = "pos", tableId = null, terminalId = null) {
  let order;
  if (tableId) {
    order = db.prepare("SELECT * FROM orders WHERE table_id = ? AND status = 'pending' LIMIT 1").get(tableId);
  } else {
    order = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'pending'
        AND table_id IS NULL
        AND order_type = ?
        AND (terminal_id = ? OR (? IS NULL AND terminal_id IS NULL))
      ORDER BY id DESC LIMIT 1
    `).get(orderType, terminalId ?? null, terminalId ?? null);
  }

  if (!order) {
    const shift = db.prepare("SELECT id FROM cash_shifts WHERE status = 'abierta' LIMIT 1").get();
    const ins = db.prepare(`
      INSERT INTO orders (shift_id, user_id, user_name, order_type, table_id, terminal_id, customer_name, status)
      VALUES (?, ?, ?, ?, ?, ?, 'Cliente Contado', 'pending')
    `).run(shift ? shift.id : null, userId, userName, orderType, tableId ?? null, terminalId ?? null);

    if (tableId) {
      db.prepare("UPDATE tables SET status = 'ocupada', current_order_id = ? WHERE id = ?").run(ins.lastInsertRowid, tableId);
    }

    order = db.prepare("SELECT * FROM orders WHERE id = ?").get(ins.lastInsertRowid);
  }

  return order;
}

// Generación local de códigos QR con la biblioteca qrcode (FASE 4.11)
app.get("/api/public/qr", async (req, res) => {
  try {
    const text = req.query.text || req.query.url;
    if (!text) return res.status(400).send("Falta parámetro text o url");
    const textStr = String(text);
    if (textStr.length > 512) {
      return res.status(400).send("El texto o URL excede el límite máximo de 512 caracteres");
    }
    const qrcode = require("qrcode");
    const buf = await qrcode.toBuffer(textStr, { margin: 1, width: 260 });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(buf);
  } catch (err) {
    res.status(500).send("Error generando QR: " + err.message);
  }
});

app.get("/api/orders/current", (req, res) => {
  const { table_id, order_type = "pos", terminal_id } = req.query;
  const terminalId = terminal_id || req.headers["x-terminal-id"] || null;
  const order = getOrCreateActiveOrder(req.db, req.user.id, req.user.name, order_type, table_id ? Number(table_id) : null, terminalId);
  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(order.id);
  res.json({ order, items });
});

app.post("/api/orders/items", requireRole("admin", "cashier", "waiter"), (req, res) => {
  const { order_id, product_id, barcode, quantity = 1, notes = "" } = req.body;
  const config = getTenantConfig(req.db);

  let prod;
  if (product_id) {
    prod = req.db.prepare("SELECT * FROM products WHERE id = ? AND active = 1").get(product_id);
  } else if (barcode) {
    prod = findProduct(barcode, req.db);
  }

  if (!prod) return res.status(404).json({ error: "Producto no encontrado" });

  let orderId = order_id;
  if (!orderId) {
    const o = getOrCreateActiveOrder(req.db, req.user.id, req.user.name);
    orderId = o.id;
  }

  const qty = Number(quantity) || 1;
  const unitPrice = prod.price;
  const taxRate = prod.tax_rate !== undefined ? prod.tax_rate : 13;
  const taxAmount = (unitPrice * qty * taxRate) / 100;
  const total = (unitPrice * qty) + taxAmount;

  const existing = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? AND product_id = ? AND (notes IS NULL OR notes = ?)").get(
    orderId, prod.id, notes || null
  );

  if (existing) {
    const newQty = existing.quantity + qty;
    const newTax = (unitPrice * newQty * taxRate) / 100;
    const newTotal = (unitPrice * newQty) + newTax;
    req.db.prepare("UPDATE order_items SET quantity = ?, tax_amount = ?, total = ? WHERE id = ?").run(
      newQty, newTax, newTotal, existing.id
    );
  } else {
    req.db.prepare(`
      INSERT INTO order_items (order_id, product_id, product_name, barcode, unit_price, quantity, tax_rate, tax_amount, total, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(orderId, prod.id, prod.name, prod.barcode, unitPrice, qty, taxRate, taxAmount, total, notes);
  }

  const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
  recalculateOrderTotals(orderId, sc, req.db);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  const updatedItems = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(orderId);

  res.json({ ok: true, order: updatedOrder, items: updatedItems });
});

app.put("/api/orders/items/:itemId", requireRole("admin", "cashier", "waiter"), (req, res) => {
  const itemId = req.params.itemId;
  const { quantity, notes } = req.body;
  const config = getTenantConfig(req.db);

  const item = req.db.prepare("SELECT * FROM order_items WHERE id = ?").get(itemId);
  if (!item) return res.status(404).json({ error: "Ítem no encontrado" });

  const qty = Number(quantity);
  if (qty <= 0) {
    req.db.prepare("DELETE FROM order_items WHERE id = ?").run(itemId);
  } else {
    const taxAmount = (item.unit_price * qty * item.tax_rate) / 100;
    const total = (item.unit_price * qty) + taxAmount;
    req.db.prepare(`
      UPDATE order_items
      SET quantity = ?, tax_amount = ?, total = ?, notes = COALESCE(?, notes)
      WHERE id = ?
    `).run(qty, taxAmount, total, notes, itemId);
  }

  const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
  recalculateOrderTotals(item.order_id, sc, req.db);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(item.order_id);
  const updatedItems = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(item.order_id);

  res.json({ ok: true, order: updatedOrder, items: updatedItems });
});

app.delete("/api/orders/items/:itemId", requireRole("admin", "cashier", "waiter"), (req, res) => {
  const itemId = req.params.itemId;
  const config = getTenantConfig(req.db);
  const item = req.db.prepare("SELECT * FROM order_items WHERE id = ?").get(itemId);
  if (!item) return res.status(404).json({ error: "Ítem no encontrado" });

  req.db.prepare("DELETE FROM order_items WHERE id = ?").run(itemId);

  const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
  recalculateOrderTotals(item.order_id, sc, req.db);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(item.order_id);
  const updatedItems = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(item.order_id);

  res.json({ ok: true, order: updatedOrder, items: updatedItems });
});

app.post("/api/orders/discount", requireRole("admin", "cashier"), (req, res) => {
  const { order_id, percent = 0 } = req.body;
  const config = getTenantConfig(req.db);
  const p = Number(percent);

  // Validación de porcentaje 0 a 100
  if (isNaN(p) || p < 0 || p > 100) {
    return res.status(400).json({ error: "El porcentaje de descuento debe estar entre 0 y 100" });
  }

  // Límite por rol: cajero máx 10%, admin 100%
  if (req.user.role === "cashier" && p > 10) {
    return res.status(403).json({ error: "El descuento máximo permitido para cajeros es del 10%. Solicite autorización del administrador." });
  }

  req.db.prepare("UPDATE orders SET discount = ? WHERE id = ?").run(p, order_id);

  const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
  recalculateOrderTotals(order_id, sc, req.db);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder });
});

app.post("/api/orders/customer", requireRole("admin", "cashier", "waiter"), (req, res) => {
  const { order_id, customer_name, customer_id, customer_id_type = "01", customer_email } = req.body;
  req.db.prepare(`
    UPDATE orders
    SET customer_name = ?, customer_id = ?, customer_id_type = ?, customer_email = ?, updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(customer_name || "Cliente Contado", customer_id || "", customer_id_type, customer_email || "", order_id);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder });
});

app.post("/api/orders/clear", requireRole("admin", "cashier", "waiter"), (req, res) => {
  const { order_id } = req.body;
  req.db.prepare("DELETE FROM order_items WHERE order_id = ?").run(order_id);
  req.db.prepare("UPDATE orders SET subtotal = 0, discount = 0, tax = 0, service_charge = 0, total = 0 WHERE id = ?").run(order_id);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder, items: [] });
});

// ----------------------------------------------------
// CHECKOUT & EMISIÓN DE FACTURA/TIQUETE HACIENDA (FASE 2)
// ----------------------------------------------------
app.post("/api/orders/checkout", requireRole("admin", "cashier"), async (req, res) => {
  try {
    const {
      order_id,
      doc_type = "04",
      payment_method = "01",
      amount_paid = 0,
      customer = {},
      terminal_id
    } = req.body;

    const config = getTenantConfig(req.db);
    const order = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    // FASE 2.3: Idempotencia: si ya está pagada, responder 409
    if (order.status === "paid") {
      return res.status(409).json({ error: "Esta orden ya fue cobrada y pagada anteriormente." });
    }

    const items = req.db.prepare(`
      SELECT oi.*, p.cabys_code
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `).all(order_id);
    if (items.length === 0) return res.status(400).json({ error: "La orden no tiene productos" });

    // FASE 2.3: Para efectivo valida amount_paid >= total
    const paidAmount = Number(amount_paid) || order.total;
    if (payment_method === "01" && paidAmount < order.total) {
      return res.status(400).json({ error: `El monto entregado en efectivo (₡${paidAmount}) es menor al total de la orden (₡${order.total}).` });
    }

    // FASE 2.3 & 2.11: Exige turno abierto (400 si no hay)
    const openShift = req.db.prepare("SELECT id FROM cash_shifts WHERE status = 'abierta' ORDER BY id DESC LIMIT 1").get();
    if (!openShift) {
      return res.status(400).json({ error: "No se puede cobrar sin un turno de caja abierto. Por favor abre caja primero." });
    }

    // FASE 2.4: Validación de código CABYS de 13 dígitos para comprobantes electrónicos
    if (doc_type === "01" || doc_type === "04") {
      for (const it of items) {
        const prod = req.db.prepare("SELECT cabys_code, name FROM products WHERE id = ?").get(it.product_id);
        if (!prod || !isValidCabys(prod.cabys_code)) {
          return res.status(400).json({
            error: `El producto "${it.product_name}" no tiene un código CABYS válido de 13 dígitos. Requerido para factura electrónica.`
          });
        }
      }
    }

    const finalCustName = customer.name || order.customer_name || "Cliente Contado";
    const finalCustId = customer.id_number || order.customer_id || "";
    const finalCustEmail = customer.email || order.customer_email || "";
    const terminalId = terminal_id || req.headers["x-terminal-id"] || order.terminal_id || "00001";

    // FASE 2.2: Consecutivo atómico dentro de transacción
    req.db.exec("BEGIN IMMEDIATE");
    let consecutiveSeq;
    try {
      consecutiveSeq = getNextConsecutive(req.db, doc_type, "001", terminalId);
      req.db.exec("COMMIT");
    } catch (cErr) {
      req.db.exec("ROLLBACK");
      throw cErr;
    }

    const change = Math.max(0, paidAmount - order.total);

    // Emisión con facturador o fallback seguro local
    const invoiceResult = await emitirDocumentoHacienda({
      haciendaApiUrl: HACIENDA_API_URL,
      docType: doc_type,
      customer: {
        name: finalCustName,
        id_type: customer.id_type || order.customer_id_type || "01",
        id_number: finalCustId,
        email: finalCustEmail
      },
      paymentMethod: payment_method,
      items,
      totals: {
        subtotal: order.subtotal,
        discount: order.discount,
        tax: order.tax,
        serviceCharge: order.service_charge,
        total: order.total
      },
      businessConfig: config,
      consecutiveSeq,
      branch: "001",
      terminal: terminalId
    });

    // FASE 2.3: Transacción atómica: registrar sale, descontar stock, asociar turno y marcar orden pagada
    req.db.exec("BEGIN IMMEDIATE");
    let saleId;
    try {
      const saleIns = req.db.prepare(`
        INSERT INTO sales (order_id, shift_id, user_id, consecutive, clave, doc_type, hacienda_status,
                           customer_name, customer_id, customer_email, payment_method, amount_paid, change_amount,
                           subtotal, discount, discount_amount, tax, service_charge, total, invoice_ref_id, terminal_id, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        order_id,
        openShift.id,
        req.user.id,
        invoiceResult.consecutive,
        invoiceResult.clave ?? null,
        doc_type,
        invoiceResult.status,
        finalCustName,
        finalCustId,
        finalCustEmail,
        payment_method,
        paidAmount,
        change,
        order.subtotal,
        order.discount,
        order.discount_amount || 0,
        order.tax,
        order.service_charge,
        order.total,
        invoiceResult.invoiceId ?? null,
        terminalId,
        JSON.stringify(invoiceResult)
      );

      saleId = Number(saleIns.lastInsertRowid);

      for (const it of items) {
        req.db.prepare(`
          UPDATE products
          SET stock = MAX(0, stock - ?)
          WHERE id = ? AND track_stock = 1
        `).run(it.quantity, it.product_id);
      }

      req.db.prepare("UPDATE orders SET status = 'paid', shift_id = ? WHERE id = ?").run(openShift.id, order_id);

      if (order.table_id) {
        req.db.prepare("UPDATE tables SET status = 'libre', current_order_id = NULL WHERE id = ?").run(order.table_id);
      }

      req.db.exec("COMMIT");
    } catch (dbErr) {
      req.db.exec("ROLLBACK");
      throw dbErr;
    }

    const sale = req.db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);

    res.json({
      ok: true,
      sale,
      invoice: invoiceResult,
      change,
      message: `Venta registrada con éxito. Consecutivo: ${invoiceResult.consecutive}`
    });
  } catch (err) {
    console.error("Checkout Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// ANULACIÓN DE VENTA / NOTA DE CRÉDITO 03 (FASE 2.6)
// ----------------------------------------------------
app.post("/api/sales/:id/void", requireRole("admin"), async (req, res) => {
  try {
    const saleId = Number(req.params.id);
    const { reason = "Anulación de venta por Nota de Crédito" } = req.body;

    const sale = req.db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);
    if (!sale) return res.status(404).json({ error: "Venta no encontrada" });

    if (sale.is_voided) {
      return res.status(409).json({ error: "Esta venta ya fue anulada previamente." });
    }

    const config = getTenantConfig(req.db);
    const items = req.db.prepare(`
      SELECT oi.*, p.cabys_code
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `).all(sale.order_id);

    // Consecutivo atómico para Nota de Crédito (tipo 03)
    req.db.exec("BEGIN IMMEDIATE");
    let consecutiveSeq;
    try {
      consecutiveSeq = getNextConsecutive(req.db, "03", "001", sale.terminal_id || "00001");
      req.db.exec("COMMIT");
    } catch (cErr) {
      req.db.exec("ROLLBACK");
      throw cErr;
    }

    let ncResult = null;
    if (sale.clave) {
      ncResult = await emitirDocumentoHacienda({
        haciendaApiUrl: HACIENDA_API_URL,
        docType: "03",
        customer: {
          name: sale.customer_name,
          id_number: sale.customer_id,
          email: sale.customer_email
        },
        paymentMethod: sale.payment_method,
        items,
        totals: {
          subtotal: sale.subtotal,
          discount: sale.discount,
          tax: sale.tax,
          serviceCharge: sale.service_charge,
          total: sale.total
        },
        businessConfig: config,
        consecutiveSeq,
        branch: "001",
        terminal: sale.terminal_id || "00001",
        reference: {
          docType: sale.doc_type,
          clave: sale.clave,
          date: sale.created_at,
          code: "01",
          reason
        }
      });
    } else {
      const ncConsec = `NC-${String(consecutiveSeq).padStart(8, "0")}`;
      ncResult = {
        success: true,
        docType: "03",
        docTypeName: "Nota de Crédito Interna",
        consecutive: ncConsec,
        clave: null,
        status: "anulado_local"
      };
    }

    // Transacción: devolver stock y marcar venta anulada
    req.db.exec("BEGIN IMMEDIATE");
    try {
      for (const it of items) {
        req.db.prepare(`
          UPDATE products
          SET stock = stock + ?
          WHERE id = ? AND track_stock = 1
        `).run(it.quantity, it.product_id);
      }

      req.db.prepare(`
        UPDATE sales
        SET is_voided = 1,
            voided_at = datetime('now', 'localtime'),
            void_reason = ?,
            void_clave = ?,
            void_consecutive = ?
        WHERE id = ?
      `).run(
        reason,
        ncResult.clave ?? null,
        ncResult.consecutive ?? null,
        saleId
      );

      req.db.exec("COMMIT");
    } catch (txErr) {
      req.db.exec("ROLLBACK");
      throw txErr;
    }

    const updatedSale = req.db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);
    res.json({
      ok: true,
      sale: updatedSale,
      creditNote: ncResult,
      message: `Venta anulada con éxito. Nota de Crédito: ${ncResult.consecutive}`
    });
  } catch (err) {
    console.error("Void Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// AI CASHIER COPILOT ENDPOINT (PER TENANT)
// ----------------------------------------------------
app.post("/api/ai/command", requireRole("admin", "cashier", "waiter"), async (req, res) => {
  try {
    const { prompt, order_id } = req.body;
    if (!prompt) return res.status(400).json({ error: "Comando vacío" });

    const config = getTenantConfig(req.db);
    let orderId = order_id;
    if (!orderId) {
      const o = getOrCreateActiveOrder(req.db, req.user.id, req.user.name);
      orderId = o.id;
    }

    const result = await processAiCashierPrompt({
      prompt,
      orderId,
      user: req.user,
      config,
      db: req.db
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("AI Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// SALES HISTORY & REPORTS & RECEIPT HTML (PER TENANT)
// ----------------------------------------------------
app.get("/api/sales", requireRole("admin", "cashier"), (req, res) => {
  const { limit = 50, date } = req.query;
  let q = "SELECT s.*, u.name as cashier_name FROM sales s LEFT JOIN users u ON s.user_id = u.id";
  const params = [];

  if (date) {
    q += " WHERE DATE(s.created_at) = DATE(?)";
    params.push(date);
  }

  q += " ORDER BY s.id DESC LIMIT ?";
  params.push(Number(limit));

  const sales = req.db.prepare(q).all(...params);
  res.json({ sales });
});

app.get("/api/sales/:id", requireRole("admin", "cashier"), (req, res) => {
  const sale = req.db.prepare("SELECT s.*, u.name as cashier_name FROM sales s LEFT JOIN users u ON s.user_id = u.id WHERE s.id = ?").get(req.params.id);
  if (!sale) return res.status(404).json({ error: "Venta no encontrada" });

  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(sale.order_id);
  res.json({ sale, items });
});

// FASE 1.9 (XSS): Escapar con escapeHtml TODO valor interpolado en receipt-html
app.get("/api/sales/:id/receipt-html", async (req, res) => {
  const sale = req.db.prepare("SELECT s.*, u.name as cashier_name FROM sales s LEFT JOIN users u ON s.user_id = u.id WHERE s.id = ?").get(req.params.id);
  if (!sale) return res.status(404).send("Venta no encontrada");

  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(sale.order_id);
  const config = getTenantConfig(req.db);

  let docTypeName = sale.doc_type === "01" ? "FACTURA ELECTRÓNICA" : sale.doc_type === "04" ? "TIQUETE ELECTRÓNICO" : sale.doc_type === "03" ? "NOTA DE CRÉDITO ELECTRÓNICA" : "TICKET DE CAJA (NO FISCAL)";
  const payMap = { "01": "Efectivo", "02": "Tarjeta Débito/Crédito", "04": "SINPE Móvil", "99": "Mixto" };

  let qrImg = "";
  // FASE 2.4: Solo mostrar QR oficial si status es aceptado o enviado
  if (sale.clave && sale.hacienda_status !== "local_simulado") {
    const qrcode = require("qrcode");
    qrImg = await qrcode.toDataURL(`https://atv.hacienda.go.cr/consultas/facturas?clave=${sale.clave}`, { margin: 1, width: 140 });
  }

  const isLocalSim = sale.hacienda_status === "local_simulado" || sale.doc_type === "00";
  const disclaimer = isLocalSim ? `<div class="text-center bold" style="color: #c00; font-size: 11px; margin: 4px 0;">*** NO VÁLIDO COMO COMPROBANTE ELECTRÓNICO ***</div>` : "";
  const voidWatermark = sale.is_voided ? `<div class="text-center bold" style="color: #b91c1c; font-size: 13px; border: 2px solid #b91c1c; padding: 4px; margin: 6px 0;">*** COMPROBANTE ANULADO ***<br/><span style="font-size: 10px;">NC: ${escapeHtml(sale.void_consecutive || '03')} - Motivo: ${escapeHtml(sale.void_reason || 'Anulación')}</span></div>` : "";

  // FASE 2.4: Quitar "Autorizado por DGT Hacienda CR" salvo que status sea "aceptado"
  let footerText = config.receipt_footer || "Gracias por su preferencia";
  if (sale.hacienda_status !== "aceptado") {
    footerText = footerText.replace(/Autorizado por DGT Hacienda CR/gi, "").trim();
  }

  const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Comprobante ${escapeHtml(sale.consecutive)}</title>
      <style>
        body { font-family: 'Courier New', monospace; font-size: 13px; max-width: 320px; margin: 0 auto; padding: 12px; color: #111; }
        .text-center { text-align: center; }
        .text-right { text-align: right; }
        .bold { font-weight: bold; }
        .divider { border-top: 1px dashed #444; margin: 8px 0; }
        .row { display: flex; justify-content: space-between; }
        table { width: 100%; border-collapse: collapse; font-size: 12px; }
        th, td { text-align: left; padding: 2px 0; }
        .print-btn { display: block; width: 100%; padding: 10px; margin-bottom: 12px; background: #2563eb; color: #fff; border: none; font-size: 14px; font-weight: bold; cursor: pointer; border-radius: 4px; }
        @media print { .print-btn { display: none; } body { padding: 0; } }
      </style>
    </head>
    <body>
      <button class="print-btn" onclick="window.print()">🖨️ IMPRIMIR COMPROBANTE</button>
      ${voidWatermark}
      <div class="text-center bold" style="font-size: 16px;">${escapeHtml(config.business_name)}</div>
      ${config.commercial_name ? `<div class="text-center">${escapeHtml(config.commercial_name)}</div>` : ''}
      <div class="text-center">Cédula: ${escapeHtml(config.id_number)}</div>
      ${config.phone ? `<div class="text-center">Tel: ${escapeHtml(config.phone)}</div>` : ''}
      ${config.address ? `<div class="text-center">${escapeHtml(config.address)}</div>` : ''}
      <div class="divider"></div>
      <div class="text-center bold" style="font-size: 14px;">${escapeHtml(docTypeName)}</div>
      ${disclaimer}
      <div><b>Consecutivo:</b> ${escapeHtml(sale.consecutive)}</div>
      ${sale.clave ? `<div style="font-size: 10px; word-break: break-all;"><b>Clave:</b> ${escapeHtml(sale.clave)}</div>` : ''}
      <div><b>Fecha:</b> ${escapeHtml(sale.created_at)}</div>
      <div><b>Cajero:</b> ${escapeHtml(sale.cashier_name || 'Cajero 1')}</div>
      <div class="divider"></div>
      <div><b>Cliente:</b> ${escapeHtml(sale.customer_name)}</div>
      ${sale.customer_id ? `<div><b>Cédula Cliente:</b> ${escapeHtml(sale.customer_id)}</div>` : ''}
      <div class="divider"></div>
      <table>
        <thead>
          <tr>
            <th>CANT/DESCR</th>
            <th class="text-right">TOTAL</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(it => `
            <tr>
              <td>${Number(it.quantity)}x ${escapeHtml(it.product_name)} ${it.notes ? `(${escapeHtml(it.notes)})` : ''}</td>
              <td class="text-right">₡${Number(it.total).toLocaleString("es-CR")}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      <div class="divider"></div>
      <div class="row"><span>Subtotal:</span><span>₡${Number(sale.subtotal).toLocaleString("es-CR")}</span></div>
      ${(sale.discount_amount > 0 || sale.discount > 0) ? `<div class="row"><span>Descuento (${sale.discount}%):</span><span>-₡${Number(sale.discount_amount || sale.discount).toLocaleString("es-CR")}</span></div>` : ''}
      <div class="row"><span>IVA:</span><span>₡${Number(sale.tax).toLocaleString("es-CR")}</span></div>
      ${sale.service_charge > 0 ? `<div class="row"><span>10% Servicio Ley:</span><span>₡${Number(sale.service_charge).toLocaleString("es-CR")}</span></div>` : ''}
      <div class="row bold" style="font-size: 15px;"><span>TOTAL:</span><span>₡${Number(sale.total).toLocaleString("es-CR")}</span></div>
      <div class="divider"></div>
      <div class="row"><span>Medio de Pago:</span><span>${escapeHtml(payMap[sale.payment_method] || 'Efectivo')}</span></div>
      <div class="row"><span>Monto Entregado:</span><span>₡${Number(sale.amount_paid).toLocaleString("es-CR")}</span></div>
      <div class="row"><span>Cambio / Vuelto:</span><span>₡${Number(sale.change_amount).toLocaleString("es-CR")}</span></div>
      <div class="divider"></div>
      ${qrImg ? `
        <div class="text-center" style="margin: 8px 0;">
          <img src="${qrImg}" alt="QR Hacienda" style="width: 120px; height: 120px;" />
          <div style="font-size: 10px;">Consulta electrónica DGT</div>
        </div>
      ` : ''}
      ${footerText ? `
        <div class="text-center" style="white-space: pre-line; font-size: 11px; margin-top: 6px;">
          ${escapeHtml(footerText)}
        </div>
      ` : ''}
    </body>
    </html>
  `;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// ----------------------------------------------------
// DASHBOARD STATS (PER TENANT)
// ----------------------------------------------------
app.get("/api/dashboard/stats", requireRole("admin"), (req, res) => {
  const today = req.db.prepare(`
    SELECT
      COUNT(*) as total_sales,
      COALESCE(SUM(total), 0) as total_revenue,
      COALESCE(SUM(CASE WHEN doc_type != '00' THEN tax ELSE 0 END), 0) as total_tax,
      COALESCE(SUM(CASE WHEN payment_method = '01' THEN total ELSE 0 END), 0) as cash_total,
      COALESCE(SUM(CASE WHEN payment_method = '02' THEN total ELSE 0 END), 0) as card_total,
      COALESCE(SUM(CASE WHEN payment_method = '04' THEN total ELSE 0 END), 0) as sinpe_total
    FROM sales
    WHERE DATE(created_at) = DATE('now', 'localtime') AND is_voided = 0
  `).get();

  const topProducts = req.db.prepare(`
    SELECT oi.product_name, SUM(oi.quantity) as total_qty, SUM(oi.total) as total_amount
    FROM order_items oi
    JOIN sales s ON oi.order_id = s.order_id
    WHERE DATE(s.created_at) = DATE('now', 'localtime') AND s.is_voided = 0
    GROUP BY oi.product_name
    ORDER BY total_qty DESC
    LIMIT 5
  `).all();

  const openShift = req.db.prepare("SELECT * FROM cash_shifts WHERE status = 'abierta' ORDER BY id DESC LIMIT 1").get();

  res.json({ stats: today, topProducts, openShift: openShift || null });
});

// ----------------------------------------------------
// PUBLIC CATALOG / MENU FOR CUSTOMERS (NO AUTH REQUIRED)
// ----------------------------------------------------
app.get("/api/public/catalog/:slug", (req, res) => {
  try {
    const slug = req.params.slug;
    const tenant = masterDb.prepare("SELECT id, slug, business_name, business_type FROM tenants WHERE slug = ? AND status = 'active'").get(slug);
    if (!tenant) return res.status(404).json({ error: "Negocio no encontrado" });

    const tenantDb = getTenantDb(tenant.id);
    const config = getTenantConfig(tenantDb);
    const categories = tenantDb.prepare("SELECT * FROM categories ORDER BY id ASC").all();
    const products = tenantDb.prepare("SELECT id, barcode, sku, name, description, category_id, price, tax_rate, unit, image_url, cabys_code FROM products WHERE active = 1 ORDER BY name ASC").all();

    res.json({
      ok: true,
      business: {
        name: config.business_name,
        commercial_name: config.commercial_name,
        slug: tenant.slug,
        type: config.business_type,
        phone: config.phone,
        email: config.email,
        address: config.address,
        currency: config.currency || "CRC"
      },
      categories,
      products
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// KITCHEN DISPLAY SYSTEM (KDS) ENDPOINTS (FASE 4.14)
// ----------------------------------------------------
app.get("/api/kds/orders", requireRole("admin", "cashier", "waiter"), (req, res) => {
  try {
    const activeOrders = req.db.prepare(`
      SELECT o.id, o.order_type, o.table_id, o.customer_name, o.notes, o.created_at, t.name as table_name
      FROM orders o
      LEFT JOIN tables t ON o.table_id = t.id
      WHERE o.status = 'pending'
      ORDER BY o.id ASC
    `).all();

    const ordersWithItems = activeOrders.map(order => {
      // Solo mostrar ítems que fueron explícitamente enviados a cocina (sent_to_kitchen_at IS NOT NULL)
      const items = req.db.prepare(`
        SELECT oi.*, p.category_id, c.name as category_name
        FROM order_items oi
        LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE oi.order_id = ? AND oi.sent_to_kitchen_at IS NOT NULL
        ORDER BY oi.id ASC
      `).all(order.id);
      return { ...order, items };
    }).filter(o => o.items.length > 0);

    res.json({ ok: true, orders: ordersWithItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// FASE 4.14: Botón "Enviar a cocina" explícito con timestamp ISO
app.post("/api/orders/:id/send-to-kitchen", requireRole("admin", "cashier", "waiter"), (req, res) => {
  try {
    const orderId = req.params.id;
    const nowIso = new Date().toISOString();
    req.db.prepare(`
      UPDATE order_items
      SET sent_to_kitchen_at = ?
      WHERE order_id = ? AND (sent_to_kitchen_at IS NULL OR sent_to_kitchen_at = '')
    `).run(nowIso, orderId);

    const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);
    res.json({ ok: true, sent_at: nowIso, items, message: "Comanda enviada a cocina correctamente" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/kds/items/:itemId/status", requireRole("admin", "cashier", "waiter"), (req, res) => {
  try {
    const { status } = req.body;
    req.db.prepare("UPDATE order_items SET kitchen_status = ? WHERE id = ?").run(status, req.params.itemId);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/kds/orders/:orderId/done", requireRole("admin", "cashier", "waiter"), (req, res) => {
  try {
    req.db.prepare("UPDATE order_items SET kitchen_status = 'listo' WHERE order_id = ?").run(req.params.orderId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// EXPORTACIÓN CONTABLE EXCEL / CSV (D-104 HACIENDA)
// ----------------------------------------------------
app.get("/api/reports/sales-csv", requireRole("admin"), (req, res) => {
  try {
    const { from, to } = req.query;
    let query = `
      SELECT s.*, u.name as cashier_name
      FROM sales s
      LEFT JOIN users u ON s.user_id = u.id
    `;
    const params = [];
    const conditions = [];

    if (from) {
      conditions.push("DATE(s.created_at) >= DATE(?)");
      params.push(from);
    }
    if (to) {
      conditions.push("DATE(s.created_at) <= DATE(?)");
      params.push(to);
    }
    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }
    query += " ORDER BY s.id DESC";

    const sales = req.db.prepare(query).all(...params);

    // FASE 2.9: Renombrar a "Exportar ventas (CSV)" y agregar desglose de base e IVA por tarifa (13, 4, 2, 1, 0)
    // FASE 2.8: El ticket interno (00) se separa de los totales fiscales de IVA
    let csv = "\uFEFF";
    csv += "ID;Fecha;Consecutivo;Clave Hacienda;Tipo Documento;Cliente;Cedula;Medio de Pago;Cajero;Subtotal;Descuento (CRC);Base 13%;IVA 13%;Base 4%;IVA 4%;Base 2%;IVA 2%;Base 1%;IVA 1%;Base 0% (Exento);Servicio Ley 10%;Total;Estado Hacienda;Anulado;Venta No Fiscal\r\n";

    const docMap = { "01": "Factura Electrónica", "04": "Tiquete Electrónico", "00": "Ticket Interno (No Fiscal)", "03": "Nota de Crédito" };
    const payMap = { "01": "Efectivo", "02": "Tarjeta", "04": "SINPE Móvil", "99": "Mixto" };

    for (const s of sales) {
      const docName = docMap[s.doc_type] || s.doc_type;
      const payName = payMap[s.payment_method] || s.payment_method;
      const cleanCustomer = (s.customer_name || "").replace(/;/g, " ");
      const cleanClave = s.clave || "N/A";
      const isInternalTicket = s.doc_type === "00";
      const isVoided = Boolean(s.is_voided);

      // FASE 2.8: El Ticket Interno (00) y las ventas anuladas no computan bases fiscales de IVA
      const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(s.order_id);
      let b13 = 0, i13 = 0, b4 = 0, i4 = 0, b2 = 0, i2 = 0, b1 = 0, i1 = 0, b0 = 0;

      if (!isInternalTicket && !isVoided) {
        for (const it of items) {
          const rate = Number(it.tax_rate);
          const sub = Number(it.unit_price) * Number(it.quantity);
          const tax = Number(it.tax_amount || 0);
          if (rate >= 13) { b13 += sub; i13 += tax; }
          else if (rate >= 4) { b4 += sub; i4 += tax; }
          else if (rate >= 2) { b2 += sub; i2 += tax; }
          else if (rate >= 1) { b1 += sub; i1 += tax; }
          else { b0 += sub; }
        }
      }

      const discountVal = Number(s.discount_amount || s.discount || 0);

      csv += `${s.id};"${s.created_at}";"${s.consecutive}";"${cleanClave}";"${docName}";"${cleanCustomer}";"${s.customer_id || ''}";"${payName}";"${s.cashier_name || ''}";${s.subtotal};${discountVal};${b13};${i13};${b4};${i4};${b2};${i2};${b1};${i1};${b0};${s.service_charge};${s.total};"${s.hacienda_status}";${isVoided ? 'SI' : 'NO'};${isInternalTicket ? 'SI' : 'NO'}\r\n`;
    }

    const filename = `Exportar_Ventas_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send("Error generando reporte: " + err.message);
  }
});

// ----------------------------------------------------
// RESET DEMO SALES (FASE 1.7)
// Solo funciona si tenant.slug === 'demo' y el rol es admin.
// En tenants reales responde 403 y nunca borra ventas.
// ----------------------------------------------------
app.post("/api/sales/reset-demo", requireRole("admin"), (req, res) => {
  if (req.tenant.slug !== "demo") {
    return res.status(403).json({
      error: "Acción no permitida: el reinicio de datos de prueba solo está disponible para el tenant demo."
    });
  }

  req.db.exec(`
    DELETE FROM sales;
    DELETE FROM order_items;
    DELETE FROM orders;
    DELETE FROM cash_shifts;
    UPDATE tables SET status = 'libre', current_order_id = NULL;
  `);
  res.json({ ok: true, message: "Datos de prueba reiniciados con éxito. Caja y ventas en cero." });
});

// ----------------------------------------------------
// HACIENDA HEALTH CHECK (FASE 1.8: usa HACIENDA_API_URL)
// ----------------------------------------------------
app.get("/api/hacienda/status", async (_req, res) => {
  try {
    const r = await fetch(`${HACIENDA_API_URL}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const data = await r.json();
      return res.json({ online: true, ...data });
    }
  } catch (e) {
    // Offline or not responding
  }
  res.json({ online: false, message: "Facturador electrónico no conectado o en modo local simulado." });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`🚀 AuraFlow Multi-Tenant Adaptive POS running on http://127.0.0.1:${PORT}`);
});
