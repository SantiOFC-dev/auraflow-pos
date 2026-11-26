const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { masterDb, initMasterDb, getTenantDb, registerTenant, loginTenant, hashPassword } = require("./tenantManager");
const { processAiCashierPrompt, recalculateOrderTotals, findProduct } = require("./gemini");
const { emitirDocumentoHacienda } = require("./haciendaIntegration");

// Initialize Master Multi-Tenant DB
initMasterDb();

const app = express();
const PORT = Number(process.env.PORT || 3030);

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "..", "public"), {
  setHeaders: (res, filePath) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
}));

// Public routes for digital menu / catalog
app.get(["/catalog/:slug", "/menu/:slug"], (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "catalog.html"));
});

// Multi-Tenant Session Resolution Middleware
function resolveTenant(req, _res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.replace("Bearer ", "");

  if (token) {
    const session = masterDb.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
    if (session) {
      const tenant = masterDb.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active'").get(session.tenant_id);
      if (tenant) {
        req.tenant = tenant;
        req.user = { id: session.user_id, username: "admin", name: session.user_name, role: session.user_role };
        req.db = getTenantDb(tenant.id);
        return next();
      }
    }
  }

  // Unauthenticated visitor
  req.tenant = null;
  req.user = null;
  req.db = null;
  next();
}

app.use(resolveTenant);

// Middleware to enforce authentication on all private API endpoints
app.use((req, res, next) => {
  if (
    req.path.startsWith("/api/public/") ||
    req.path.startsWith("/api/auth/login") ||
    req.path.startsWith("/api/auth/register") ||
    req.path === "/api/hacienda/status" ||
    !req.path.startsWith("/api/")
  ) {
    return next();
  }
  if (!req.tenant || !req.db) {
    return res.status(401).json({ error: "Sesión requerida. Por favor inicia sesión." });
  }
  next();
});

function getTenantConfig(db) {
  return db.prepare("SELECT * FROM business_config WHERE id = 1").get();
}

// ----------------------------------------------------
// MULTI-TENANT AUTH & REGISTRATION ENDPOINTS
// ----------------------------------------------------
app.post("/api/auth/register", (req, res) => {
  try {
    const { business_name, business_type = "supermarket", email, password, admin_name, admin_pin } = req.body;
    const result = registerTenant({
      business_name,
      business_type,
      email,
      password,
      admin_name,
      admin_pin
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/auth/login-tenant", (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: "Correo y contraseña requeridos" });
    const result = loginTenant({ email, password });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

app.post("/api/auth/logout", (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (token) {
    masterDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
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

// Quick PIN Switch inside the tenant
app.post("/api/auth/pin-switch", (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error: "PIN requerido" });

  const hashed = hashPassword(pin);
  const user = req.db.prepare("SELECT id, username, name, role FROM users WHERE pin_hash = ? AND active = 1").get(hashed);
  if (!user) return res.status(401).json({ error: "PIN incorrecto para este comercio" });

  // Update session record
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (token) {
    masterDb.prepare("UPDATE sessions SET user_id = ?, user_name = ?, user_role = ? WHERE token = ?").run(
      user.id, user.name, user.role, token
    );
  }

  res.json({ ok: true, user });
});

app.get("/api/auth/me", (req, res) => {
  res.json({ user: req.user, tenant: req.tenant });
});

app.get("/api/users", (req, res) => {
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

app.post("/api/config", (req, res) => {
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
    hacienda_enabled,
    hacienda_api_url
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
        hacienda_api_url = COALESCE(?, hacienda_api_url),
        updated_at = datetime('now', 'localtime')
    WHERE id = 1
  `).run(
    business_type, business_name, commercial_name, id_number, phone, email, address,
    currency, tax_rate_default, service_charge_percent, scanner_beep,
    receipt_header, receipt_footer, hacienda_enabled, hacienda_api_url
  );

  // Sync business_name with master DB
  if (business_name && req.tenant) {
    masterDb.prepare("UPDATE tenants SET business_name = ?, business_type = COALESCE(?, business_type) WHERE id = ?").run(
      business_name, business_type, req.tenant.id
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

app.post("/api/shifts/open", (req, res) => {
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

app.post("/api/shifts/close", (req, res) => {
  const { actual_cash = 0, notes = "" } = req.body;
  const shift = req.db.prepare("SELECT * FROM cash_shifts WHERE status = 'abierta' ORDER BY id DESC LIMIT 1").get();
  if (!shift) return res.status(400).json({ error: "No hay turno de caja abierto para cerrar." });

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
  const { category_id, search, business_type } = req.query;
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

  if (search) {
    const s = `%${search.toLowerCase()}%`;
    query += " AND (LOWER(p.name) LIKE ? OR p.barcode LIKE ? OR LOWER(p.sku) LIKE ?)";
    params.push(s, s, s);
  }

  query += " ORDER BY p.name ASC";
  const products = req.db.prepare(query).all(...params);
  res.json({ products });
});

app.post("/api/products", (req, res) => {
  const { barcode, sku, name, description, category_id, price, cost = 0, tax_rate = 13, unit = "un", stock = 100, business_type = "all", image_url = "" } = req.body;
  if (!name || price === undefined) return res.status(400).json({ error: "Nombre y precio son requeridos" });

  const finalBarcode = barcode || `PRD-${Date.now().toString().slice(-6)}`;
  try {
    const ins = req.db.prepare(`
      INSERT INTO products (barcode, sku, name, description, category_id, price, cost, tax_rate, unit, stock, business_type, image_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(finalBarcode, sku || finalBarcode, name, description || "", category_id || null, price, cost, tax_rate, unit, stock, business_type, image_url);

    const product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(ins.lastInsertRowid);
    res.json({ ok: true, product });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/products/:id", (req, res) => {
  const id = req.params.id;
  const { barcode, sku, name, description, category_id, price, cost, tax_rate, unit, stock, business_type, image_url } = req.body;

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
        image_url = COALESCE(?, image_url)
    WHERE id = ?
  `).run(barcode, sku, name, description, category_id, price, cost, tax_rate, unit, stock, business_type, image_url, id);

  const product = req.db.prepare("SELECT * FROM products WHERE id = ?").get(id);
  res.json({ ok: true, product });
});

app.delete("/api/products/:id", (req, res) => {
  req.db.prepare("UPDATE products SET active = 0 WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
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
function getOrCreateActiveOrder(db, userId, userName, orderType = "pos", tableId = null) {
  let order;
  if (tableId) {
    order = db.prepare("SELECT * FROM orders WHERE table_id = ? AND status = 'pending' LIMIT 1").get(tableId);
  } else {
    order = db.prepare("SELECT * FROM orders WHERE status = 'pending' AND table_id IS NULL AND order_type = ? ORDER BY id DESC LIMIT 1").get(orderType);
  }

  if (!order) {
    const shift = db.prepare("SELECT id FROM cash_shifts WHERE status = 'abierta' LIMIT 1").get();
    const ins = db.prepare(`
      INSERT INTO orders (shift_id, user_id, user_name, order_type, table_id, customer_name, status)
      VALUES (?, ?, ?, ?, ?, 'Cliente Contado', 'pending')
    `).run(shift ? shift.id : null, userId, userName, orderType, tableId);

    if (tableId) {
      db.prepare("UPDATE tables SET status = 'ocupada', current_order_id = ? WHERE id = ?").run(ins.lastInsertRowid, tableId);
    }

    order = db.prepare("SELECT * FROM orders WHERE id = ?").get(ins.lastInsertRowid);
  }

  return order;
}

app.get("/api/orders/current", (req, res) => {
  const { table_id, order_type = "pos" } = req.query;
  const order = getOrCreateActiveOrder(req.db, req.user.id, req.user.name, order_type, table_id ? Number(table_id) : null);
  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(order.id);
  res.json({ order, items });
});

app.post("/api/orders/items", (req, res) => {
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

app.put("/api/orders/items/:itemId", (req, res) => {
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

app.delete("/api/orders/items/:itemId", (req, res) => {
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

app.post("/api/orders/discount", (req, res) => {
  const { order_id, percent = 0 } = req.body;
  const config = getTenantConfig(req.db);
  req.db.prepare("UPDATE orders SET discount = ? WHERE id = ?").run(Number(percent), order_id);

  const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
  recalculateOrderTotals(order_id, sc, req.db);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder });
});

app.post("/api/orders/customer", (req, res) => {
  const { order_id, customer_name, customer_id, customer_id_type = "01", customer_email } = req.body;
  req.db.prepare(`
    UPDATE orders
    SET customer_name = ?, customer_id = ?, customer_id_type = ?, customer_email = ?, updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(customer_name || "Cliente Contado", customer_id || "", customer_id_type, customer_email || "", order_id);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder });
});

app.post("/api/orders/clear", (req, res) => {
  const { order_id } = req.body;
  req.db.prepare("DELETE FROM order_items WHERE order_id = ?").run(order_id);
  req.db.prepare("UPDATE orders SET subtotal = 0, discount = 0, tax = 0, service_charge = 0, total = 0 WHERE id = ?").run(order_id);

  const updatedOrder = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
  res.json({ ok: true, order: updatedOrder, items: [] });
});

// ----------------------------------------------------
// CHECKOUT & EMISIÓN DE FACTURA/TIQUETE HACIENDA
// ----------------------------------------------------
app.post("/api/orders/checkout", async (req, res) => {
  try {
    const {
      order_id,
      doc_type = "04",
      payment_method = "01",
      amount_paid = 0,
      customer = {}
    } = req.body;

    const config = getTenantConfig(req.db);
    const order = req.db.prepare("SELECT * FROM orders WHERE id = ?").get(order_id);
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(order_id);
    if (items.length === 0) return res.status(400).json({ error: "La orden no tiene productos" });

    const finalCustName = customer.name || order.customer_name || "Cliente Contado";
    const finalCustId = customer.id_number || order.customer_id || "";
    const finalCustEmail = customer.email || order.customer_email || "";

    const consecutiveSeq = req.db.prepare("SELECT COUNT(*) + 1 as c FROM sales").get().c;
    const paidAmount = Number(amount_paid) || order.total;
    const change = Math.max(0, paidAmount - order.total);

    const invoiceResult = await emitirDocumentoHacienda({
      haciendaApiUrl: config.hacienda_api_url || "http://localhost:3095",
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
      consecutiveSeq
    });

    const saleIns = req.db.prepare(`
      INSERT INTO sales (order_id, shift_id, user_id, consecutive, clave, doc_type, hacienda_status,
                         customer_name, customer_id, customer_email, payment_method, amount_paid, change_amount,
                         subtotal, discount, tax, service_charge, total, invoice_ref_id, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      order_id,
      order.shift_id,
      req.user.id,
      invoiceResult.consecutive,
      invoiceResult.clave,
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
      order.tax,
      order.service_charge,
      order.total,
      invoiceResult.invoiceId || null,
      JSON.stringify(invoiceResult)
    );

    const saleId = Number(saleIns.lastInsertRowid);

    for (const it of items) {
      req.db.prepare(`
        UPDATE products
        SET stock = MAX(0, stock - ?)
        WHERE id = ? AND track_stock = 1
      `).run(it.quantity, it.product_id);
    }

    req.db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(order_id);

    if (order.table_id) {
      req.db.prepare("UPDATE tables SET status = 'libre', current_order_id = NULL WHERE id = ?").run(order.table_id);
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
// AI CASHIER COPILOT ENDPOINT (PER TENANT)
// ----------------------------------------------------
app.post("/api/ai/command", async (req, res) => {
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
app.get("/api/sales", (req, res) => {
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

app.get("/api/sales/:id", (req, res) => {
  const sale = req.db.prepare("SELECT s.*, u.name as cashier_name FROM sales s LEFT JOIN users u ON s.user_id = u.id WHERE s.id = ?").get(req.params.id);
  if (!sale) return res.status(404).json({ error: "Venta no encontrada" });

  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(sale.order_id);
  res.json({ sale, items });
});

app.get("/api/sales/:id/receipt-html", async (req, res) => {
  const sale = req.db.prepare("SELECT s.*, u.name as cashier_name FROM sales s LEFT JOIN users u ON s.user_id = u.id WHERE s.id = ?").get(req.params.id);
  if (!sale) return res.status(404).send("Venta no encontrada");

  const items = req.db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(sale.order_id);
  const config = getTenantConfig(req.db);

  const docTypeName = sale.doc_type === "01" ? "FACTURA ELECTRÓNICA" : sale.doc_type === "04" ? "TIQUETE ELECTRÓNICO" : "TICKET DE CAJA";
  const payMap = { "01": "Efectivo", "02": "Tarjeta Débito/Crédito", "04": "SINPE Móvil", "99": "Mixto" };

  let qrImg = "";
  if (sale.clave) {
    const qrcode = require("qrcode");
    qrImg = await qrcode.toDataURL(`https://atv.hacienda.go.cr/consultas/facturas?clave=${sale.clave}`, { margin: 1, width: 140 });
  }

  const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Comprobante ${sale.consecutive}</title>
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
      <div class="text-center bold" style="font-size: 16px;">${config.business_name}</div>
      <div class="text-center">${config.commercial_name || ''}</div>
      <div class="text-center">Cédula: ${config.id_number}</div>
      <div class="text-center">Tel: ${config.phone || ''}</div>
      <div class="text-center">${config.address || ''}</div>
      <div class="divider"></div>
      <div class="text-center bold" style="font-size: 14px;">${docTypeName}</div>
      <div><b>Consecutivo:</b> ${sale.consecutive}</div>
      ${sale.clave ? `<div style="font-size: 10px; word-break: break-all;"><b>Clave Hacienda:</b> ${sale.clave}</div>` : ''}
      <div><b>Fecha:</b> ${sale.created_at}</div>
      <div><b>Cajero:</b> ${sale.cashier_name || 'Cajero 1'}</div>
      <div class="divider"></div>
      <div><b>Cliente:</b> ${sale.customer_name}</div>
      ${sale.customer_id ? `<div><b>Cédula Cliente:</b> ${sale.customer_id}</div>` : ''}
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
              <td>${it.quantity}x ${it.product_name} ${it.notes ? `(${it.notes})` : ''}</td>
              <td class="text-right">₡${it.total.toLocaleString("es-CR")}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      <div class="divider"></div>
      <div class="row"><span>Subtotal:</span><span>₡${sale.subtotal.toLocaleString("es-CR")}</span></div>
      ${sale.discount > 0 ? `<div class="row"><span>Descuento:</span><span>-₡${sale.discount.toLocaleString("es-CR")}</span></div>` : ''}
      <div class="row"><span>IVA:</span><span>₡${sale.tax.toLocaleString("es-CR")}</span></div>
      ${sale.service_charge > 0 ? `<div class="row"><span>10% Servicio Ley:</span><span>₡${sale.service_charge.toLocaleString("es-CR")}</span></div>` : ''}
      <div class="row bold" style="font-size: 15px;"><span>TOTAL:</span><span>₡${sale.total.toLocaleString("es-CR")}</span></div>
      <div class="divider"></div>
      <div class="row"><span>Medio de Pago:</span><span>${payMap[sale.payment_method] || 'Efectivo'}</span></div>
      <div class="row"><span>Monto Entregado:</span><span>₡${sale.amount_paid.toLocaleString("es-CR")}</span></div>
      <div class="row"><span>Cambio / Vuelto:</span><span>₡${sale.change_amount.toLocaleString("es-CR")}</span></div>
      <div class="divider"></div>
      ${qrImg ? `
        <div class="text-center" style="margin: 8px 0;">
          <img src="${qrImg}" alt="QR Hacienda" style="width: 120px; height: 120px;" />
          <div style="font-size: 10px;">Consulta electrónica DGT</div>
        </div>
      ` : ''}
      <div class="text-center" style="white-space: pre-line; font-size: 11px; margin-top: 6px;">
        ${config.receipt_footer || 'Gracias por su preferencia'}
      </div>
    </body>
    </html>
  `;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// ----------------------------------------------------
// DASHBOARD STATS (PER TENANT)
// ----------------------------------------------------
app.get("/api/dashboard/stats", (req, res) => {
  const today = req.db.prepare(`
    SELECT
      COUNT(*) as total_sales,
      COALESCE(SUM(total), 0) as total_revenue,
      COALESCE(SUM(tax), 0) as total_tax,
      COALESCE(SUM(CASE WHEN payment_method = '01' THEN total ELSE 0 END), 0) as cash_total,
      COALESCE(SUM(CASE WHEN payment_method = '02' THEN total ELSE 0 END), 0) as card_total,
      COALESCE(SUM(CASE WHEN payment_method = '04' THEN total ELSE 0 END), 0) as sinpe_total
    FROM sales
    WHERE DATE(created_at) = DATE('now', 'localtime')
  `).get();

  const topProducts = req.db.prepare(`
    SELECT oi.product_name, SUM(oi.quantity) as total_qty, SUM(oi.total) as total_amount
    FROM order_items oi
    JOIN sales s ON oi.order_id = s.order_id
    WHERE DATE(s.created_at) = DATE('now', 'localtime')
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
    const products = tenantDb.prepare("SELECT id, barcode, sku, name, description, category_id, price, tax_rate, unit, image_url FROM products WHERE active = 1 ORDER BY name ASC").all();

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
// KITCHEN DISPLAY SYSTEM (KDS) ENDPOINTS
// ----------------------------------------------------
app.get("/api/kds/orders", (req, res) => {
  try {
    const activeOrders = req.db.prepare(`
      SELECT o.id, o.order_type, o.table_id, o.customer_name, o.notes, o.created_at, t.name as table_name
      FROM orders o
      LEFT JOIN tables t ON o.table_id = t.id
      WHERE o.status = 'pending'
      ORDER BY o.id ASC
    `).all();

    const ordersWithItems = activeOrders.map(order => {
      const items = req.db.prepare(`
        SELECT oi.*, p.category_id, c.name as category_name
        FROM order_items oi
        LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE oi.order_id = ?
        ORDER BY oi.id ASC
      `).all(order.id);
      return { ...order, items };
    }).filter(o => o.items.length > 0);

    res.json({ ok: true, orders: ordersWithItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/kds/items/:itemId/status", (req, res) => {
  try {
    const { status } = req.body; // pendiente, cocinando, listo, entregado
    req.db.prepare("UPDATE order_items SET kitchen_status = ? WHERE id = ?").run(status, req.params.itemId);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/kds/orders/:orderId/done", (req, res) => {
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
app.get("/api/reports/sales-csv", (req, res) => {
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

    // CSV Header with BOM for Excel UTF-8
    let csv = "\uFEFF";
    csv += "ID;Fecha;Consecutivo;Clave Hacienda;Tipo Documento;Cliente;Cedula;Medio de Pago;Cajero;Subtotal;Descuento;IVA;Servicio Ley 10%;Total;Estado Hacienda\r\n";

    const docMap = { "01": "Factura Electrónica", "04": "Tiquete Electrónico", "00": "Ticket Interno" };
    const payMap = { "01": "Efectivo", "02": "Tarjeta", "04": "SINPE Móvil", "99": "Mixto" };

    for (const s of sales) {
      const docName = docMap[s.doc_type] || s.doc_type;
      const payName = payMap[s.payment_method] || s.payment_method;
      const cleanCustomer = (s.customer_name || "").replace(/;/g, " ");
      const cleanClave = s.clave || "N/A";

      csv += `${s.id};"${s.created_at}";"${s.consecutive}";"${cleanClave}";"${docName}";"${cleanCustomer}";"${s.customer_id || ''}";"${payName}";"${s.cashier_name || ''}";${s.subtotal};${s.discount};${s.tax};${s.service_charge};${s.total};"${s.hacienda_status}"\r\n`;
    }

    const filename = `Reporte_Ventas_D104_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send("Error generando reporte: " + err.message);
  }
});

// ----------------------------------------------------
// RESET DEMO SALES (PER TENANT)
// ----------------------------------------------------
app.post("/api/sales/reset-demo", (req, res) => {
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
// HACIENDA HEALTH CHECK
// ----------------------------------------------------
app.get("/api/hacienda/status", async (req, res) => {
  const config = getTenantConfig(req.db);
  try {
    const r = await fetch(`${config.hacienda_api_url}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const data = await r.json();
      return res.json({ online: true, ...data });
    }
  } catch (e) {
    // Offline or not responding
  }
  res.json({ online: false, message: "Facturador electrónico no conectado o en modo local simulado." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 AuraFlow Multi-Tenant Adaptive POS running on http://0.0.0.0:${PORT}`);
});
