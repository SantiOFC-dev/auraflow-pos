const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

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
  return crypto.createHash("sha256").update(String(pass)).digest("hex");
}

function initMasterDb() {
  masterDb.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      business_name TEXT NOT NULL,
      business_type TEXT NOT NULL DEFAULT 'supermarket', -- supermarket, restaurant, retail, services
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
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
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    );
  `);

  // Create default demo tenant if empty
  const demoTenant = masterDb.prepare("SELECT id FROM tenants WHERE slug = 'demo'").get();
  if (!demoTenant) {
    const demoId = "tenant_demo_pos";
    masterDb.prepare(`
      INSERT INTO tenants (id, slug, business_name, business_type, email, password_hash, plan)
      VALUES (?, 'demo', 'Supermercado AuraFlow Market', 'supermarket', 'demo@auraflowtech.lat', ?, 'pro')
    `).run(demoId, hashPassword("demo1234"));

    // If pos.db exists, move it or initialize demo database
    const oldDbPath = path.join(DATA_DIR, "pos.db");
    const demoDbPath = path.join(TENANTS_DIR, `${demoId}.db`);
    if (fs.existsSync(oldDbPath) && !fs.existsSync(demoDbPath)) {
      fs.copyFileSync(oldDbPath, demoDbPath);
    } else {
      provisionNewTenantDb(demoId, "Supermercado AuraFlow Market", "supermarket", "Administrador Principal", hashPassword("1234"));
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
  tenantConnections.set(tenantId, db);
  return db;
}

// Seed catalog for new tenants based on their selected business type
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
      { barcode: "74410012001", sku: "ARR-001", name: "Arroz Grano Entero 1.8kg", cat: "Abarrotes y Granos", price: 1850, tax: 1, unit: "un", stock: 100 },
      { barcode: "74410012002", sku: "FRI-002", name: "Frijoles Negros 800g", cat: "Abarrotes y Granos", price: 1350, tax: 1, unit: "un", stock: 80 },
      { barcode: "74410012004", sku: "LEC-004", name: "Leche Semidescremada 1L", cat: "Lácteos y Quesos", price: 1050, tax: 1, unit: "un", stock: 120 },
      { barcode: "74410012006", sku: "QUE-006", name: "Queso Fresco Artesanal (x Kg)", cat: "Lácteos y Quesos", price: 4800, tax: 1, unit: "kg", stock: 25.0 },
      { barcode: "74410012007", sku: "BEB-007", name: "Coca Cola Sabor Original 2.5L", cat: "Bebidas y Refrescos", price: 2100, tax: 13, unit: "un", stock: 60 },
      { barcode: "74410012010", sku: "FRU-010", name: "Tomate Manzano Fresco (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1200, tax: 1, unit: "kg", stock: 40.0 },
      { barcode: "74410012011", sku: "FRU-011", name: "Papas Lavadas (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1100, tax: 1, unit: "kg", stock: 50.0 }
    ],
    restaurant: [
      { barcode: "RES-001", sku: "ENT-001", name: "Ceviche Mixto con Patacones", cat: "Entradas y Aperitivos", price: 4800, tax: 13, unit: "un", stock: 999 },
      { barcode: "RES-002", sku: "HAM-002", name: "Hamburguesa Artesanal con Bacon", cat: "Hamburguesas y Sandwiches", price: 5500, tax: 13, unit: "un", stock: 999 },
      { barcode: "RES-003", sku: "PIZ-003", name: "Pizza Margarita Artesanal", cat: "Pizzas Artesanales", price: 6900, tax: 13, unit: "un", stock: 999 },
      { barcode: "RES-004", sku: "PLA-004", name: "Casado Tradicional con Carne", cat: "Platos Fuertes", price: 4200, tax: 13, unit: "un", stock: 999 },
      { barcode: "RES-005", sku: "BEB-005", name: "Cerveza Imperial Silver 350ml", cat: "Bebidas y Cervezas", price: 1800, tax: 13, unit: "un", stock: 150 },
      { barcode: "RES-006", sku: "CAF-006", name: "Café Americano Tarrazú", cat: "Cafetería y Postres", price: 1500, tax: 13, unit: "un", stock: 999 }
    ],
    retail: [
      { barcode: "RET-001", sku: "CAM-001", name: "Camisa Polo de Algodón (M/L)", cat: "Ropa Masculina", price: 18500, tax: 13, unit: "un", stock: 30 },
      { barcode: "RET-002", sku: "JEAN-002", name: "Pantalón Denim Jeans Slim Fit", cat: "Ropa Masculina", price: 24900, tax: 13, unit: "un", stock: 25 },
      { barcode: "RET-003", sku: "VES-003", name: "Vestido Casual de Temporada", cat: "Ropa Femenina", price: 22000, tax: 13, unit: "un", stock: 15 },
      { barcode: "RET-004", sku: "ZAP-004", name: "Tenis Deportivas Urban", cat: "Calzado y Zapatos", price: 34500, tax: 13, unit: "un", stock: 20 }
    ],
    services: [
      { barcode: "SRV-001", sku: "MAN-001", name: "Diagnóstico y Revisión General", cat: "Mano de Obra y Revisión", price: 15000, tax: 13, unit: "serv", stock: 999 },
      { barcode: "SRV-002", sku: "MAN-002", name: "Servicio de Mantenimiento Preventivo", cat: "Mantenimiento Preventivo", price: 20000, tax: 13, unit: "serv", stock: 999 },
      { barcode: "SRV-003", sku: "REP-003", name: "Aceite Sintético Multigrado Galón", cat: "Repuestos y Accesorios", price: 28000, tax: 13, unit: "un", stock: 20 }
    ]
  };

  const prods = productsByType[businessType] || productsByType.supermarket;
  const prodStmt = db.prepare(`
    INSERT INTO products (barcode, sku, name, category_id, price, tax_rate, unit, stock, business_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of prods) {
    const cid = catMap[p.cat] || null;
    prodStmt.run(p.barcode, p.sku, p.name, cid, p.price, p.tax, p.unit, p.stock, businessType);
  }
}

// Seed tables for restaurant mode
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

// Provision a brand new isolated database for a new registered business
function provisionNewTenantDb(tenantId, businessName, businessType, adminName = "Administrador", adminPinHash = null) {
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
      hacienda_api_url TEXT NOT NULL DEFAULT 'http://localhost:3095',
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
      tax REAL NOT NULL DEFAULT 0,
      service_charge REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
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
      tax REAL NOT NULL DEFAULT 0,
      service_charge REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      invoice_ref_id INTEGER,
      raw_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (order_id) REFERENCES orders (id),
      FOREIGN KEY (shift_id) REFERENCES cash_shifts (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  // Insert initial business config
  db.prepare(`
    INSERT INTO business_config (id, business_type, business_name, commercial_name)
    VALUES (1, ?, ?, ?)
  `).run(businessType, businessName, businessName);

  // Insert default admin user and cashiers
  const defaultPin = adminPinHash || hashPassword("1234");
  db.prepare(`
    INSERT INTO users (username, name, role, pin_hash)
    VALUES ('admin', ?, 'admin', ?),
           ('cajero1', 'Cajero 1', 'cashier', ?),
           ('mesero1', 'Mesero 1', 'waiter', ?)
  `).run(adminName, defaultPin, hashPassword("1111"), hashPassword("2222"));

  // Seed Catalog
  seedTenantCatalog(db, businessType);

  // Seed Tables if restaurant
  seedTenantTables(db);

  tenantConnections.set(tenantId, db);
  return db;
}

// Register a new tenant account
function registerTenant({ business_name, business_type = "supermarket", email, password, admin_name = "Administrador Principal", admin_pin = "1234" }) {
  if (!business_name || !email || !password) {
    throw new Error("Nombre del negocio, correo y contraseña son obligatorios");
  }

  const cleanEmail = email.trim().toLowerCase();
  const existing = masterDb.prepare("SELECT id FROM tenants WHERE email = ?").get(cleanEmail);
  if (existing) {
    throw new Error("Ya existe un negocio registrado con este correo electrónico");
  }

  // Generate unique slug & tenant ID
  const baseSlug = business_name.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").slice(0, 30);
  const randomSuffix = crypto.randomBytes(3).toString("hex");
  const slug = `${baseSlug}-${randomSuffix}`;
  const tenantId = `tenant_${Date.now()}_${randomSuffix}`;

  const passHash = hashPassword(password);
  const pinHash = hashPassword(admin_pin);

  // Insert into master DB
  masterDb.prepare(`
    INSERT INTO tenants (id, slug, business_name, business_type, email, password_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tenantId, slug, business_name, business_type, cleanEmail, passHash);

  // Provision independent SQLite database
  provisionNewTenantDb(tenantId, business_name, business_type, admin_name, pinHash);

  // Create session token
  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(12).toString("hex")}`;
  masterDb.prepare(`
    INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role)
    VALUES (?, ?, 1, ?, 'admin')
  `).run(token, tenantId, admin_name);

  const tenant = masterDb.prepare("SELECT id, slug, business_name, business_type, email, plan FROM tenants WHERE id = ?").get(tenantId);
  return { tenant, token, user: { id: 1, username: "admin", name: admin_name, role: "admin" } };
}

// Authenticate tenant user
function loginTenant({ email, password }) {
  const cleanEmail = email.trim().toLowerCase();
  const tenant = masterDb.prepare("SELECT * FROM tenants WHERE email = ? AND status = 'active'").get(cleanEmail);
  if (!tenant) {
    throw new Error("Correo o contraseña incorrectos");
  }

  if (tenant.password_hash !== hashPassword(password)) {
    throw new Error("Correo o contraseña incorrectos");
  }

  const token = `pos_tok_${Date.now()}_${crypto.randomBytes(12).toString("hex")}`;
  masterDb.prepare(`
    INSERT INTO sessions (token, tenant_id, user_id, user_name, user_role)
    VALUES (?, ?, 1, 'Administrador', 'admin')
  `).run(token, tenant.id);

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
    user: { id: 1, username: "admin", name: "Administrador", role: "admin" }
  };
}

module.exports = {
  masterDb,
  initMasterDb,
  getTenantDb,
  registerTenant,
  loginTenant,
  hashPassword,
  TENANTS_DIR
};
