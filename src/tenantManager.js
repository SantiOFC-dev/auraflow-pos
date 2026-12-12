"use strict";
// FASE 2.1: Zona horaria America/Costa_Rica antes de abrir las DBs
process.env.TZ = process.env.TZ || "America/Costa_Rica";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const {
  hashSecretSync,
  verifySecret,
  validatePin,
  randomPin,
  EMAIL_RE
} = require("./security");

// DATA_DIR configurable para poder probar sin tocar las bases de producción
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "..", "data");
const TENANTS_DIR = path.join(DATA_DIR, "tenants");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TENANTS_DIR, { recursive: true });

// Master Database for SaaS Tenants and global sessions
const masterDb = new DatabaseSync(path.join(DATA_DIR, "master.db"));
masterDb.exec("PRAGMA journal_mode = WAL;");
masterDb.exec("PRAGMA foreign_keys = ON;");

function hashPassword(pass) {
  return hashSecretSync(pass);
}

function initMasterDb() {
  masterDb.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      business_name TEXT NOT NULL,
      business_type TEXT NOT NULL DEFAULT 'supermarket',
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      identity_subject TEXT,
      plan TEXT NOT NULL DEFAULT 'pro',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      expires_at TEXT,
      last_seen TEXT,
      identity_subject TEXT,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    );
  `);

  const tenantCols = masterDb.prepare("PRAGMA table_info(tenants)").all().map(c => c.name);
  if (!tenantCols.includes("identity_subject")) {
    masterDb.exec("ALTER TABLE tenants ADD COLUMN identity_subject TEXT;");
  }
  masterDb.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_identity_subject ON tenants(identity_subject) WHERE identity_subject IS NOT NULL;");

  // Migraciones seguras de sesiones existentes.
  const sessionCols = masterDb.prepare("PRAGMA table_info(sessions)").all().map(c => c.name);
  if (!sessionCols.includes("expires_at")) {
    masterDb.exec("ALTER TABLE sessions ADD COLUMN expires_at TEXT;");
  }
  if (!sessionCols.includes("last_seen")) {
    masterDb.exec("ALTER TABLE sessions ADD COLUMN last_seen TEXT;");
  }
  if (!sessionCols.includes("identity_subject")) {
    masterDb.exec("ALTER TABLE sessions ADD COLUMN identity_subject TEXT;");
  }
  // Retire legacy password sessions; the public demo viewer remains read-only.
  masterDb.prepare("DELETE FROM sessions WHERE identity_subject IS NULL AND user_role <> 'viewer'").run();

  // Create default demo tenant if empty
  const demoTenant = masterDb.prepare("SELECT id FROM tenants WHERE slug = 'demo'").get();
  if (!demoTenant) {
    const demoId = "tenant_demo_pos";
    masterDb.prepare(`
      INSERT INTO tenants (id, slug, business_name, business_type, email, password_hash, plan)
      VALUES (?, 'demo', 'Supermercado AuraFlow Market', 'supermarket', 'demo@auraflowtech.lat', ?, 'pro')
    `).run(demoId, hashSecretSync("demo1234"));

    const oldDbPath = path.join(DATA_DIR, "pos.db");
    const demoDbPath = path.join(TENANTS_DIR, `${demoId}.db`);
    if (fs.existsSync(oldDbPath) && !fs.existsSync(demoDbPath)) {
      fs.copyFileSync(oldDbPath, demoDbPath);
    } else {
      provisionNewTenantDb(demoId, "Supermercado AuraFlow Market", "supermarket", "Administrador Principal", hashSecretSync("1234"));
    }
  }
}

// In-memory cache of open tenant database connections for high performance
const tenantConnections = new Map();

function getTenantDb(tenantId) {
  if (!tenantId) throw new Error("tenant_id requerido");
  if (tenantConnections.has(tenantId)) {
    return tenantConnections.get(tenantId);
  }

  const dbPath = path.join(TENANTS_DIR, `${tenantId}.db`);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Base de datos no encontrada para el negocio: ${tenantId}`);
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  // FASE 2: Migraciones automáticas seguras para bases de datos existentes
  try {
    // 1. Tabla de contadores atómicos
    db.exec(`
      CREATE TABLE IF NOT EXISTS counters (
        doc_type TEXT NOT NULL,
        branch TEXT NOT NULL,
        terminal TEXT NOT NULL,
        last_value INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (doc_type, branch, terminal)
      );
    `);

    // 2. Columnas en products (cabys_code)
    const prodCols = db.prepare("PRAGMA table_info(products)").all().map(c => c.name);
    if (!prodCols.includes("cabys_code")) {
      db.exec("ALTER TABLE products ADD COLUMN cabys_code TEXT;");
    }

    // 3. Columnas en orders
    const orderCols = db.prepare("PRAGMA table_info(orders)").all().map(c => c.name);
    if (!orderCols.includes("terminal_id")) {
      db.exec("ALTER TABLE orders ADD COLUMN terminal_id TEXT;");
    }
    if (!orderCols.includes("discount_amount")) {
      db.exec("ALTER TABLE orders ADD COLUMN discount_amount REAL NOT NULL DEFAULT 0;");
    }

    // 4. Columnas en order_items
    const itemCols = db.prepare("PRAGMA table_info(order_items)").all().map(c => c.name);
    if (!itemCols.includes("discount_amount")) {
      db.exec("ALTER TABLE order_items ADD COLUMN discount_amount REAL NOT NULL DEFAULT 0;");
    }
    if (!itemCols.includes("sent_to_kitchen_at")) {
      db.exec("ALTER TABLE order_items ADD COLUMN sent_to_kitchen_at TEXT;");
    }

    // 5. Columnas en sales
    const saleCols = db.prepare("PRAGMA table_info(sales)").all().map(c => c.name);
    if (!saleCols.includes("terminal_id")) {
      db.exec("ALTER TABLE sales ADD COLUMN terminal_id TEXT;");
    }
    if (!saleCols.includes("discount_amount")) {
      db.exec("ALTER TABLE sales ADD COLUMN discount_amount REAL NOT NULL DEFAULT 0;");
    }
    if (!saleCols.includes("is_voided")) {
      db.exec("ALTER TABLE sales ADD COLUMN is_voided INTEGER NOT NULL DEFAULT 0;");
    }
    if (!saleCols.includes("voided_at")) {
      db.exec("ALTER TABLE sales ADD COLUMN voided_at TEXT;");
    }
    if (!saleCols.includes("void_reason")) {
      db.exec("ALTER TABLE sales ADD COLUMN void_reason TEXT;");
    }
    if (!saleCols.includes("void_clave")) {
      db.exec("ALTER TABLE sales ADD COLUMN void_clave TEXT;");
    }
    if (!saleCols.includes("void_consecutive")) {
      db.exec("ALTER TABLE sales ADD COLUMN void_consecutive TEXT;");
    }

    // Asegurar que los productos existentes en el catálogo tengan CABYS válido por defecto si es nulo
    db.exec(`
      UPDATE products
      SET cabys_code = CASE
        WHEN business_type = 'supermarket' THEN '2111101009900'
        WHEN business_type = 'restaurant' THEN '6331000000000'
        WHEN business_type = 'retail' THEN '2823000000000'
        WHEN business_type = 'services' THEN '8714100000000'
        ELSE '2111101009900'
      END
      WHERE cabys_code IS NULL OR cabys_code = '';
    `);
  } catch (migErr) {
    console.warn("Aviso en migración de tenant DB:", migErr.message);
  }

  tenantConnections.set(tenantId, db);
  return db;
}

function seedTenantCatalog(db, businessType) {
  const categoriesByType = {
    supermarket: [
      { name: "Abarrotes y Granos", icon: "shopping-bag", color: "#f59e0b", type: "supermarket" },
      { name: "Lácteos y Quesos", icon: "coffee", color: "#3b82f6", type: "supermarket" },
      { name: "Bebidas y Refrescos", icon: "cup-soda", color: "#10b981", type: "supermarket" },
      { name: "Frutas y Verduras (Peso)", icon: "apple", color: "#84cc16", type: "supermarket" },
      { name: "Carnicería y Embutidos", icon: "drumstick", color: "#ef4444", type: "supermarket" },
      { name: "Limpieza y Cuidado", icon: "sparkles", color: "#06b6d4", type: "supermarket" }
    ],
    restaurant: [
      { name: "Entradas y Aperitivos", icon: "utensils", color: "#f97316", type: "restaurant" },
      { name: "Platos Fuertes", icon: "flame", color: "#dc2626", type: "restaurant" },
      { name: "Hamburguesas y Sandwiches", icon: "sandwich", color: "#d97706", type: "restaurant" },
      { name: "Pizzas Artesanales", icon: "pizza", color: "#b45309", type: "restaurant" },
      { name: "Bebidas y Cervezas", icon: "beer", color: "#0284c7", type: "restaurant" },
      { name: "Cafetería y Postres", icon: "cake", color: "#ec4899", type: "restaurant" }
    ],
    retail: [
      { name: "Ropa Masculina", icon: "shirt", color: "#6366f1", type: "retail" },
      { name: "Ropa Femenina", icon: "sparkles", color: "#a855f7", type: "retail" },
      { name: "Calzado y Zapatos", icon: "footprints", color: "#14b8a6", type: "retail" },
      { name: "Accesorios y Bolsos", icon: "briefcase", color: "#ec4899", type: "retail" }
    ],
    services: [
      { name: "Mano de Obra y Revisión", icon: "wrench", color: "#64748b", type: "services" },
      { name: "Mantenimiento Preventivo", icon: "settings", color: "#475569", type: "services" },
      { name: "Repuestos y Accesorios", icon: "tool", color: "#334155", type: "services" }
    ]
  };

  const cats = categoriesByType[businessType] || categoriesByType.supermarket;
  const catMap = {};

  const catStmt = db.prepare("INSERT INTO categories (name, icon, color, business_type) VALUES (?, ?, ?, ?)");
  for (const c of cats) {
    const res = catStmt.run(c.name, c.icon, c.color, c.type);
    catMap[c.name] = Number(res.lastInsertRowid);
  }

  const productsByType = {
    supermarket: [
      { barcode: "74410012001", sku: "ARR-001", name: "Arroz Grano Entero 1.8kg", cat: "Abarrotes y Granos", price: 1850, tax: 1, unit: "un", stock: 100, cabys: "2111101009900" },
      { barcode: "74410012002", sku: "FRI-002", name: "Frijoles Negros 800g", cat: "Abarrotes y Granos", price: 1350, tax: 1, unit: "un", stock: 80, cabys: "2111201009900" },
      { barcode: "74410012004", sku: "LEC-004", name: "Leche Semidescremada 1L", cat: "Lácteos y Quesos", price: 1050, tax: 1, unit: "un", stock: 120, cabys: "2211000000000" },
      { barcode: "74410012006", sku: "QUE-006", name: "Queso Fresco Artesanal (x Kg)", cat: "Lácteos y Quesos", price: 4800, tax: 1, unit: "kg", stock: 25.0, cabys: "2212000000000" },
      { barcode: "74410012007", sku: "BEB-007", name: "Coca Cola Sabor Original 2.5L", cat: "Bebidas y Refrescos", price: 2100, tax: 13, unit: "un", stock: 60, cabys: "2449000000000" },
      { barcode: "74410012010", sku: "FRU-010", name: "Tomate Manzano Fresco (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1200, tax: 1, unit: "kg", stock: 40.0, cabys: "0121100000000" },
      { barcode: "74410012011", sku: "FRU-011", name: "Papas Lavadas (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1100, tax: 1, unit: "kg", stock: 50.0, cabys: "0121200000000" }
    ],
    restaurant: [
      { barcode: "RES-001", sku: "ENT-001", name: "Ceviche Mixto con Patacones", cat: "Entradas y Aperitivos", price: 4800, tax: 13, unit: "un", stock: 999, cabys: "6331000000000" },
      { barcode: "RES-002", sku: "HAM-002", name: "Hamburguesa Artesanal con Bacon", cat: "Hamburguesas y Sandwiches", price: 5500, tax: 13, unit: "un", stock: 999, cabys: "6331000000000" },
      { barcode: "RES-003", sku: "PIZ-003", name: "Pizza Margarita Artesanal", cat: "Pizzas Artesanales", price: 6900, tax: 13, unit: "un", stock: 999, cabys: "6331000000000" },
      { barcode: "RES-004", sku: "PLA-004", name: "Casado Tradicional con Carne", cat: "Platos Fuertes", price: 4200, tax: 13, unit: "un", stock: 999, cabys: "6331000000000" },
      { barcode: "RES-005", sku: "BEB-005", name: "Cerveza Imperial Silver 350ml", cat: "Bebidas y Cervezas", price: 1800, tax: 13, unit: "un", stock: 150, cabys: "2449000000000" },
      { barcode: "RES-006", sku: "CAF-006", name: "Café Americano Tarrazú", cat: "Cafetería y Postres", price: 1500, tax: 13, unit: "un", stock: 999, cabys: "6331000000000" }
    ],
    retail: [
      { barcode: "RET-001", sku: "CAM-001", name: "Camisa Polo de Algodón (M/L)", cat: "Ropa Masculina", price: 18500, tax: 13, unit: "un", stock: 30, cabys: "2823000000000" },
      { barcode: "RET-002", sku: "JEAN-002", name: "Pantalón Denim Jeans Slim Fit", cat: "Ropa Masculina", price: 24900, tax: 13, unit: "un", stock: 25, cabys: "2823000000000" },
      { barcode: "RET-003", sku: "VES-003", name: "Vestido Casual de Temporada", cat: "Ropa Femenina", price: 22000, tax: 13, unit: "un", stock: 15, cabys: "2823000000000" },
      { barcode: "RET-004", sku: "ZAP-004", name: "Tenis Deportivas Urban", cat: "Calzado y Zapatos", price: 34500, tax: 13, unit: "un", stock: 20, cabys: "2921000000000" }
    ],
    services: [
      { barcode: "SRV-001", sku: "MAN-001", name: "Diagnóstico y Revisión General", cat: "Mano de Obra y Revisión", price: 15000, tax: 13, unit: "serv", stock: 999, cabys: "8714100000000" },
      { barcode: "SRV-002", sku: "MAN-002", name: "Servicio de Mantenimiento Preventivo", cat: "Mantenimiento Preventivo", price: 20000, tax: 13, unit: "serv", stock: 999, cabys: "8714100000000" },
      { barcode: "SRV-003", sku: "REP-003", name: "Aceite Sintético Multigrado Galón", cat: "Repuestos y Accesorios", price: 28000, tax: 13, unit: "un", stock: 20, cabys: "3338000000000" }
    ]
  };

  const prods = productsByType[businessType] || productsByType.supermarket;
  const prodStmt = db.prepare(`
    INSERT INTO products (barcode, sku, name, category_id, price, tax_rate, unit, stock, business_type, cabys_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of prods) {
    const cid = catMap[p.cat] || null;
    prodStmt.run(p.barcode, p.sku, p.name, cid, p.price, p.tax, p.unit, p.stock, businessType, p.cabys);
  }
}

function seedTenantTables(db) {
  const tables = [
    { number: 1, name: "Mesa 1", zone: "Salón Principal", capacity: 4 },
    { number: 2, name: "Mesa 2", zone: "Salón Principal", capacity: 4 },
    { number: 3, name: "Mesa 3 (Ventana)", zone: "Salón Principal", capacity: 2 },
    { number: 4, name: "Mesa 4 (Familiar)", zone: "Salón Principal", capacity: 6 },
    { number: 5, name: "Mesa 5", zone: "Terraza", capacity: 4 },
    { number: 6, name: "Barra 1", zone: "Barra", capacity: 1 },
    { number: 7, name: "Mesa VIP", zone: "VIP", capacity: 8 }
  ];

  const stmt = db.prepare("INSERT INTO tables (number, name, zone, capacity) VALUES (?, ?, ?, ?)");
  for (const t of tables) {
    stmt.run(t.number, t.name, t.zone, t.capacity);
  }
}

function provisionNewTenantDb(tenantId, businessName, businessType, adminName = "Administrador", adminPinHash = null, cajeroPinHash = null, meseroPinHash = null) {
  const dbPath = path.join(TENANTS_DIR, `${tenantId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      pin_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS business_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      business_type TEXT NOT NULL,
      business_name TEXT NOT NULL,
      commercial_name TEXT,
      id_type TEXT NOT NULL DEFAULT '02',
      id_number TEXT NOT NULL DEFAULT '3101000000',
      activity_code TEXT NOT NULL DEFAULT '521101',
      email TEXT NOT NULL DEFAULT 'facturacion@comercio.cr',
      phone TEXT DEFAULT '+506 2200-0000',
      address TEXT NOT NULL DEFAULT 'San José, Costa Rica',
      currency TEXT NOT NULL DEFAULT 'CRC',
      tax_rate_default REAL NOT NULL DEFAULT 13.0,
      service_charge_percent REAL NOT NULL DEFAULT 10.0,
      scanner_beep INTEGER NOT NULL DEFAULT 1,
      receipt_header TEXT DEFAULT '*** GRACIAS POR SU PREFERENCIA ***',
      receipt_footer TEXT DEFAULT 'Autorizado por DGT Hacienda CR\nAuraFlow POS v2.0',
      hacienda_enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      icon TEXT DEFAULT 'tag',
      color TEXT DEFAULT '#3b82f6',
      business_type TEXT DEFAULT 'all'
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      barcode TEXT UNIQUE,
      sku TEXT,
      name TEXT NOT NULL,
      description TEXT,
      category_id INTEGER,
      price REAL NOT NULL,
      cost REAL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 13.0,
      unit TEXT NOT NULL DEFAULT 'un',
      stock REAL NOT NULL DEFAULT 100,
      min_stock REAL DEFAULT 5,
      track_stock INTEGER NOT NULL DEFAULT 1,
      business_type TEXT DEFAULT 'all',
      image_url TEXT,
      modifiers_json TEXT DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      cabys_code TEXT,
      FOREIGN KEY (category_id) REFERENCES categories (id)
    );

    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER UNIQUE NOT NULL,
      name TEXT NOT NULL,
      zone TEXT NOT NULL DEFAULT 'Salón Principal',
      capacity INTEGER NOT NULL DEFAULT 4,
      status TEXT NOT NULL DEFAULT 'libre',
      current_order_id INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS cash_shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      opened_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      closed_at TEXT,
      initial_cash REAL NOT NULL DEFAULT 0,
      expected_cash REAL DEFAULT 0,
      actual_cash REAL,
      difference REAL,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'abierta',
      FOREIGN KEY (user_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shift_id INTEGER,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      order_type TEXT NOT NULL DEFAULT 'pos',
      table_id INTEGER,
      customer_name TEXT DEFAULT 'Cliente Contado',
      customer_id TEXT,
      customer_id_type TEXT DEFAULT '01',
      customer_email TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      subtotal REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax REAL NOT NULL DEFAULT 0,
      service_charge REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      terminal_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (shift_id) REFERENCES cash_shifts (id),
      FOREIGN KEY (user_id) REFERENCES users (id),
      FOREIGN KEY (table_id) REFERENCES tables (id)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      barcode TEXT,
      unit_price REAL NOT NULL,
      quantity REAL NOT NULL DEFAULT 1,
      tax_rate REAL NOT NULL DEFAULT 13.0,
      tax_amount REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      notes TEXT,
      kitchen_status TEXT NOT NULL DEFAULT 'pendiente',
      sent_to_kitchen_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products (id)
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      shift_id INTEGER,
      user_id INTEGER NOT NULL,
      consecutive TEXT NOT NULL,
      clave TEXT,
      doc_type TEXT NOT NULL DEFAULT '04',
      hacienda_status TEXT NOT NULL DEFAULT 'local',
      customer_name TEXT NOT NULL DEFAULT 'Cliente Contado',
      customer_id TEXT,
      customer_email TEXT,
      payment_method TEXT NOT NULL DEFAULT '01',
      amount_paid REAL NOT NULL DEFAULT 0,
      change_amount REAL NOT NULL DEFAULT 0,
      subtotal REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax REAL NOT NULL DEFAULT 0,
      service_charge REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      invoice_ref_id INTEGER,
      raw_json TEXT,
      is_voided INTEGER NOT NULL DEFAULT 0,
      voided_at TEXT,
      void_reason TEXT,
      void_clave TEXT,
      void_consecutive TEXT,
      terminal_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (order_id) REFERENCES orders (id),
      FOREIGN KEY (shift_id) REFERENCES cash_shifts (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS counters (
      doc_type TEXT NOT NULL,
      branch TEXT NOT NULL,
      terminal TEXT NOT NULL,
      last_value INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (doc_type, branch, terminal)
    );
  `);

  db.prepare(`
    INSERT INTO business_config (id, business_type, business_name, commercial_name)
    VALUES (1, ?, ?, ?)
  `).run(businessType, businessName, businessName);

  const defaultAdminPin = adminPinHash || hashSecretSync("9876");
  const defaultCajeroPin = cajeroPinHash || hashSecretSync(randomPin(4));
  const defaultMeseroPin = meseroPinHash || hashSecretSync(randomPin(4));

  db.prepare(`
    INSERT INTO users (username, name, role, pin_hash)
    VALUES ('admin', ?, 'admin', ?),
           ('cajero1', 'Cajero 1', 'cashier', ?),
           ('mesero1', 'Mesero 1', 'waiter', ?)
  `).run(adminName, defaultAdminPin, defaultCajeroPin, defaultMeseroPin);

  seedTenantCatalog(db, businessType);
  seedTenantTables(db);

  tenantConnections.set(tenantId, db);
  return db;
}

// Register a new tenant account
function registerTenant({ business_name, business_type = "supermarket", email, password, admin_name = "Administrador Principal", admin_pin }) {
  if (!business_name || !email || !password) {
    throw new Error("Nombre del negocio, correo y contraseña son obligatorios");
  }

  const cleanEmail = email.trim().toLowerCase();
  if (!EMAIL_RE.test(cleanEmail)) {
    throw new Error("Formato de correo electrónico inválido");
  }

  if (password.length < 8) {
    throw new Error("La contraseña debe tener al menos 8 caracteres");
  }

  // Validar admin_pin: 4 a 6 dígitos numéricos, distinto de 1234
  if (!admin_pin) {
    throw new Error("admin_pin es obligatorio para el administrador");
  }
  const pinErr = validatePin(admin_pin, { label: "PIN del administrador" });
  if (pinErr) {
    throw new Error(pinErr);
  }

  const existing = masterDb.prepare("SELECT id FROM tenants WHERE email = ?").get(cleanEmail);
  if (existing) {
    throw new Error("Ya existe un negocio registrado con este correo electrónico");
  }

  const baseSlug = business_name.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").slice(0, 30);
  const randomSuffix = crypto.randomBytes(3).toString("hex");
  const slug = `${baseSlug}-${randomSuffix}`;
  const tenantId = `tenant_${Date.now()}_${randomSuffix}`;

  const passHash = hashSecretSync(password);
  const adminPinHash = hashSecretSync(admin_pin);

  // Crear PINs aleatorios para cajero1 y mesero1 (mostrados una sola vez)
  const cajero1Pin = randomPin(4);
  const mesero1Pin = randomPin(4);
  const cajeroPinHash = hashSecretSync(cajero1Pin);
  const meseroPinHash = hashSecretSync(mesero1Pin);

  masterDb.prepare(`
    INSERT INTO tenants (id, slug, business_name, business_type, email, password_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tenantId, slug, business_name, business_type, cleanEmail, passHash);

  provisionNewTenantDb(tenantId, business_name, business_type, admin_name, adminPinHash, cajeroPinHash, meseroPinHash);

  // Sesión dura 12 horas
  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(16).toString("hex")}`;
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  masterDb.prepare(`
    INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role, expires_at, last_seen)
    VALUES (?, ?, 1, ?, 'admin', ?, ?)
  `).run(token, tenantId, admin_name, expiresAt, now);

  const tenant = masterDb.prepare("SELECT id, slug, business_name, business_type, email, plan FROM tenants WHERE id = ?").get(tenantId);
  return {
    tenant,
    token,
    user: { id: 1, username: "admin", name: admin_name, role: "admin" },
    initial_pins: {
      cajero1: cajero1Pin,
      mesero1: mesero1Pin,
      notice: "Guarda estos PINs iniciales. No se volverán a mostrar."
    }
  };
}

// Exchange a verified AuraFlow ID identity for a tenant-scoped POS session.
function loginTenantWithIdentity(identity) {
  const subject = String(identity?.id || "").trim();
  const email = String(identity?.email || "").trim().toLowerCase();
  if (!subject || !EMAIL_RE.test(email) || !["ACTIVE", "TRIAL"].includes(identity.status)) {
    throw new Error("Identidad AuraFlow ID inválida o inactiva");
  }

  let tenant = masterDb.prepare("SELECT * FROM tenants WHERE identity_subject = ? AND status = 'active'").get(subject);
  if (!tenant) {
    tenant = masterDb.prepare("SELECT * FROM tenants WHERE email = ? AND status = 'active' AND slug <> 'demo'").get(email);
    const demoTenant = masterDb.prepare("SELECT id FROM tenants WHERE email = ? AND slug = 'demo'").get(email);
    if (demoTenant) throw new Error("La cuenta demo POS no se puede enlazar a AuraFlow ID");
    if (tenant?.identity_subject && tenant.identity_subject !== subject) {
      throw new Error("El negocio POS ya está enlazado a otra identidad AuraFlow ID");
    }
  }

  let createdSession = null;
  if (!tenant) {
    let adminPin = randomPin(6);
    while (validatePin(adminPin, { label: "PIN del administrador" })) adminPin = randomPin(6);
    createdSession = registerTenant({
      business_name: String(identity.business_name || identity.name || email).trim().slice(0, 100),
      business_type: "services",
      email,
      password: crypto.randomBytes(32).toString("hex"),
      admin_name: String(identity.name || identity.business_name || "Administrador").trim().slice(0, 80),
      admin_pin: adminPin
    });
    tenant = masterDb.prepare("SELECT * FROM tenants WHERE id = ?").get(createdSession.tenant.id);
  }

  if (!tenant || tenant.status !== "active") throw new Error("El negocio POS no está activo");
  if (!tenant.identity_subject) {
    masterDb.prepare("UPDATE tenants SET identity_subject = ? WHERE id = ? AND identity_subject IS NULL").run(subject, tenant.id);
    tenant = masterDb.prepare("SELECT * FROM tenants WHERE id = ?").get(tenant.id);
  }
  if (tenant.identity_subject !== subject) throw new Error("No se pudo vincular la identidad AuraFlow ID al negocio POS");

  if (createdSession) {
    masterDb.prepare("UPDATE sessions SET identity_subject = ? WHERE token = ?").run(subject, createdSession.token);
    const safeTenant = masterDb.prepare("SELECT id, slug, business_name, business_type, email, plan FROM tenants WHERE id = ?").get(tenant.id);
    return { tenant: safeTenant, token: createdSession.token, user: createdSession.user };
  }

  const tenantDb = getTenantDb(tenant.id);
  const adminUser = tenantDb.prepare("SELECT id, username, name, role FROM users WHERE role = 'admin' AND active = 1 ORDER BY id ASC LIMIT 1").get()
    || tenantDb.prepare("SELECT id, username, name, role FROM users WHERE active = 1 ORDER BY id ASC LIMIT 1").get();
  if (!adminUser) throw new Error("El negocio POS no tiene usuarios activos");
  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(24).toString("hex")}`;
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
  masterDb.prepare(`INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role, expires_at, last_seen, identity_subject) VALUES (?, ?, ?, ?, 'admin', ?, ?, ?)`)
    .run(token, tenant.id, adminUser.id, adminUser.name, expiresAt, nowIso, subject);
  return {
    tenant: { id: tenant.id, slug: tenant.slug, business_name: tenant.business_name, business_type: tenant.business_type, email: tenant.email, plan: tenant.plan },
    token,
    user: { id: adminUser.id, username: adminUser.username, name: adminUser.name, role: "admin" }
  };
}

// Authenticate tenant user
async function loginTenant({ email, password }) {
  const cleanEmail = email.trim().toLowerCase();
  const tenant = masterDb.prepare("SELECT * FROM tenants WHERE email = ? AND status = 'active'").get(cleanEmail);
  if (!tenant) {
    throw new Error("Correo o contraseña incorrectos");
  }

  const verify = await verifySecret(password, tenant.password_hash);
  if (!verify.ok) {
    throw new Error("Correo o contraseña incorrectos");
  }

  // Migración transparente: si el hash era sha256 antiguo, actualizar a scrypt
  if (verify.needsRehash) {
    const newHash = hashSecretSync(password);
    masterDb.prepare("UPDATE tenants SET password_hash = ? WHERE id = ?").run(newHash, tenant.id);
  }

  // Eliminar sesiones expiradas en cada login
  const nowIso = new Date().toISOString();
  masterDb.prepare("DELETE FROM sessions WHERE expires_at IS NOT NULL AND expires_at < ?").run(nowIso);

  // Obtener el rol real del usuario desde la base de datos del tenant
  const tenantDb = getTenantDb(tenant.id);
  const adminUser = tenantDb.prepare("SELECT id, username, name, role FROM users WHERE role = 'admin' LIMIT 1").get() ||
                    tenantDb.prepare("SELECT id, username, name, role FROM users ORDER BY id ASC LIMIT 1").get() ||
                    { id: 1, username: "admin", name: "Administrador", role: "admin" };

  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(16).toString("hex")}`;
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

  masterDb.prepare(`
    INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role, expires_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(token, tenant.id, adminUser.id, adminUser.name, adminUser.role, expiresAt, nowIso);

  return {
    tenant: {
      id: tenant.id,
      slug: tenant.slug,
      business_name: tenant.business_name,
      business_type: tenant.business_type,
      email: tenant.email,
      plan: tenant.plan
    },
    token,
    user: { id: adminUser.id, username: adminUser.username, name: adminUser.name, role: adminUser.role }
  };
}

// Crear sesión de solo lectura para demo (rol "viewer")
function createDemoSession() {
  const demoTenant = masterDb.prepare("SELECT * FROM tenants WHERE slug = 'demo' AND status = 'active'").get();
  if (!demoTenant) {
    throw new Error("Tenant demo no disponible");
  }

  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(16).toString("hex")}`;
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  // Limpiar sesiones expiradas
  masterDb.prepare("DELETE FROM sessions WHERE expires_at IS NOT NULL AND expires_at < ?").run(nowIso);

  masterDb.prepare(`
    INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role, expires_at, last_seen)
    VALUES (?, ?, 0, 'Visitante Demo', 'viewer', ?, ?)
  `).run(token, demoTenant.id, expiresAt, nowIso);

  return {
    tenant: {
      id: demoTenant.id,
      slug: demoTenant.slug,
      business_name: demoTenant.business_name,
      business_type: demoTenant.business_type,
      email: demoTenant.email,
      plan: demoTenant.plan
    },
    token,
    user: { id: 0, username: "demo_viewer", name: "Visitante Demo", role: "viewer" }
  };
}

module.exports = {
  masterDb,
  initMasterDb,
  getTenantDb,
  registerTenant,
  loginTenant,
  loginTenantWithIdentity,
  createDemoSession,
  hashPassword,
  TENANTS_DIR
};
