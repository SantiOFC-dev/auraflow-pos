const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "pos.db"));
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

function hashPin(pin) {
  return crypto.createHash("sha256").update(String(pin)).digest("hex");
}

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'cashier', -- admin, cashier, waiter
      pin_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS business_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      business_type TEXT NOT NULL DEFAULT 'supermarket', -- supermarket, restaurant, retail, services
      business_name TEXT NOT NULL DEFAULT 'Supermercado y Deli AuraFlow',
      commercial_name TEXT DEFAULT 'AuraFlow SuperMarket',
      id_type TEXT NOT NULL DEFAULT '02', -- 01 Fisica, 02 Juridica, 03 DIMEX
      id_number TEXT NOT NULL DEFAULT '3101889900',
      activity_code TEXT NOT NULL DEFAULT '521101', -- CIIU4
      email TEXT NOT NULL DEFAULT 'pos@auraflowtech.lat',
      phone TEXT DEFAULT '+506 2200-8800',
      address TEXT NOT NULL DEFAULT 'San José, Costa Rica',
      currency TEXT NOT NULL DEFAULT 'CRC', -- CRC (₡), USD ($)
      tax_rate_default REAL NOT NULL DEFAULT 13.0,
      service_charge_percent REAL NOT NULL DEFAULT 10.0,
      scanner_beep INTEGER NOT NULL DEFAULT 1,
      receipt_header TEXT DEFAULT '*** GRACIAS POR SU COMPRA ***',
      receipt_footer TEXT DEFAULT 'Autorizado por DGT Hacienda CR\nSoftware AuraFlow POS v2.0',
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
      tax_rate REAL NOT NULL DEFAULT 13.0, -- 13, 4, 2, 1, 0
      unit TEXT NOT NULL DEFAULT 'un', -- un, kg, g, lt, serv
      stock REAL NOT NULL DEFAULT 100,
      min_stock REAL DEFAULT 5,
      track_stock INTEGER NOT NULL DEFAULT 1,
      business_type TEXT DEFAULT 'all', -- all, supermarket, restaurant, retail, services
      image_url TEXT,
      modifiers_json TEXT DEFAULT '[]', -- variaciones o notas (ej: sin cebolla, salsa aparte, talla L)
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (category_id) REFERENCES categories (id)
    );

    CREATE TABLE IF NOT EXISTS tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number INTEGER UNIQUE NOT NULL,
      name TEXT NOT NULL,
      zone TEXT NOT NULL DEFAULT 'Salón Principal', -- Salón, Terraza, Barra, VIP
      capacity INTEGER NOT NULL DEFAULT 4,
      status TEXT NOT NULL DEFAULT 'libre', -- libre, ocupada, cuenta_pedida, reservada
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
      status TEXT NOT NULL DEFAULT 'abierta', -- abierta, cerrada
      FOREIGN KEY (user_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shift_id INTEGER,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      order_type TEXT NOT NULL DEFAULT 'pos', -- pos, mesa, para_llevar, delivery, servicio
      table_id INTEGER,
      customer_name TEXT DEFAULT 'Cliente Contado',
      customer_id TEXT,
      customer_id_type TEXT DEFAULT '01',
      customer_email TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'pending', -- pending, paid, cancelled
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
      kitchen_status TEXT NOT NULL DEFAULT 'pendiente', -- pendiente, cocinando, listo, entregado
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
      doc_type TEXT NOT NULL DEFAULT '04', -- 04 Tiquete Electrónico, 01 Factura Electrónica, 00 Ticket Interno
      hacienda_status TEXT NOT NULL DEFAULT 'local', -- local, enviado, aceptado, rechazado
      customer_name TEXT NOT NULL DEFAULT 'Cliente Contado',
      customer_id TEXT,
      customer_email TEXT,
      payment_method TEXT NOT NULL DEFAULT '01', -- 01 Efectivo, 02 Tarjeta, 04 SINPE Móvil, 99 Mixto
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

  // Initial config
  const cfg = db.prepare("SELECT id FROM business_config WHERE id = 1").get();
  if (!cfg) {
    db.exec(`
      INSERT INTO business_config (id, business_type, business_name, commercial_name)
      VALUES (1, 'supermarket', 'Supermercado AuraFlow Market', 'AuraFlow SuperMarket');
    `);
  }

  // Initial users
  const adminUser = db.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  if (!adminUser) {
    db.prepare(`
      INSERT INTO users (username, name, role, pin_hash)
      VALUES ('admin', 'Administrador Principal', 'admin', ?),
             ('cajero1', 'Carlos Morales (Cajero)', 'cashier', ?),
             ('mesero1', 'Sofía Vega (Mesera)', 'waiter', ?)
    `).run(hashPin("1234"), hashPin("1111"), hashPin("2222"));
  }

  // Seed demo catalog if empty
  const prodCount = db.prepare("SELECT COUNT(*) as c FROM products").get().c;
  if (prodCount === 0) {
    seedInitialCatalog();
  }

  // Seed tables if empty
  const tableCount = db.prepare("SELECT COUNT(*) as c FROM tables").get().c;
  if (tableCount === 0) {
    seedInitialTables();
  }
}

function seedInitialCatalog() {
  const categories = [
    // Supermercado
    { name: "Abarrotes y Granos", icon: "shopping-bag", color: "#f59e0b", type: "supermarket" },
    { name: "Lácteos y Quesos", icon: "coffee", color: "#3b82f6", type: "supermarket" },
    { name: "Bebidas y Refrescos", icon: "cup-soda", color: "#10b981", type: "supermarket" },
    { name: "Frutas y Verduras (Peso)", icon: "apple", color: "#84cc16", type: "supermarket" },
    { name: "Carnicería y Embutidos", icon: "drumstick", color: "#ef4444", type: "supermarket" },
    { name: "Cuidado Personal y Limpieza", icon: "sparkles", color: "#06b6d4", type: "supermarket" },
    // Restaurante
    { name: "Entradas y Aperitivos", icon: "utensils", color: "#f97316", type: "restaurant" },
    { name: "Platos Fuertes", icon: "flame", color: "#dc2626", type: "restaurant" },
    { name: "Hamburguesas y Sandwiches", icon: "sandwich", color: "#d97706", type: "restaurant" },
    { name: "Pizzas Artesanales", icon: "pizza", color: "#b45309", type: "restaurant" },
    { name: "Bebidas y Cervezas", icon: "beer", color: "#0284c7", type: "restaurant" },
    { name: "Cafetería y Postres", icon: "cake", color: "#ec4899", type: "restaurant" },
    // Retail
    { name: "Ropa Masculina", icon: "shirt", color: "#6366f1", type: "retail" },
    { name: "Ropa Femenina", icon: "sparkles", color: "#a855f7", type: "retail" },
    { name: "Calzado y Zapatos", icon: "footprints", color: "#14b8a6", type: "retail" },
    // Servicios / Taller
    { name: "Mano de Obra y Revisión", icon: "wrench", color: "#64748b", type: "services" },
    { name: "Mantenimiento Preventivo", icon: "settings", color: "#475569", type: "services" },
    { name: "Repuestos y Accesorios", icon: "tool", color: "#334155", type: "services" },
  ];

  for (const cat of categories) {
    db.prepare("INSERT INTO categories (name, icon, color, business_type) VALUES (?, ?, ?, ?)").run(
      cat.name, cat.icon, cat.color, cat.type
    );
  }

  const catMap = {};
  for (const row of db.prepare("SELECT id, name FROM categories").all()) {
    catMap[row.name] = row.id;
  }

  const products = [
    // Supermercado
    { barcode: "74410012001", sku: "ARR-001", name: "Arroz Tío Pelón 1.8kg", cat: "Abarrotes y Granos", price: 1850, cost: 1400, tax: 1, unit: "un", stock: 120, type: "supermarket" },
    { barcode: "74410012002", sku: "FRI-002", name: "Frijoles Negros Don Pedro 800g", cat: "Abarrotes y Granos", price: 1350, cost: 1000, tax: 1, unit: "un", stock: 85, type: "supermarket" },
    { barcode: "74410012003", sku: "ACE-003", name: "Aceite Clover 1 Litro", cat: "Abarrotes y Granos", price: 1950, cost: 1550, tax: 1, unit: "un", stock: 60, type: "supermarket" },
    { barcode: "74410012004", sku: "LEC-004", name: "Leche Dos Pinos Semidescremada 1L", cat: "Lácteos y Quesos", price: 1050, cost: 850, tax: 1, unit: "un", stock: 150, type: "supermarket" },
    { barcode: "74410012005", sku: "QUE-005", name: "Queso Turrialba Dos Pinos 500g", cat: "Lácteos y Quesos", price: 2600, cost: 2000, tax: 1, unit: "un", stock: 40, type: "supermarket" },
    { barcode: "74410012006", sku: "QUE-006", name: "Queso Palmito Artesanal (x Kg)", cat: "Lácteos y Quesos", price: 5500, cost: 4200, tax: 1, unit: "kg", stock: 25.5, type: "supermarket" },
    { barcode: "74410012007", sku: "BEB-007", name: "Coca Cola Sabor Original 2.5L", cat: "Bebidas y Refrescos", price: 2100, cost: 1650, tax: 13, unit: "un", stock: 90, type: "supermarket" },
    { barcode: "74410012008", sku: "BEB-008", name: "Coca Cola Zero 600ml", cat: "Bebidas y Refrescos", price: 950, cost: 680, tax: 13, unit: "un", stock: 120, type: "supermarket" },
    { barcode: "74410012009", sku: "BEB-009", name: "Té Frío Melocotón Tropical 500ml", cat: "Bebidas y Refrescos", price: 800, cost: 580, tax: 13, unit: "un", stock: 100, type: "supermarket" },
    { barcode: "74410012010", sku: "FRU-010", name: "Tomate Manzano Fresco (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1200, cost: 800, tax: 1, unit: "kg", stock: 50.0, type: "supermarket" },
    { barcode: "74410012011", sku: "FRU-011", name: "Papas Blancas Lavadas (x Kg)", cat: "Frutas y Verduras (Peso)", price: 1100, cost: 750, tax: 1, unit: "kg", stock: 75.0, type: "supermarket" },
    { barcode: "74410012012", sku: "FRU-012", name: "Plátano Maduro Unidad", cat: "Frutas y Verduras (Peso)", price: 250, cost: 150, tax: 1, unit: "un", stock: 180, type: "supermarket" },
    { barcode: "74410012013", sku: "CAR-013", name: "Bistec de Res Especial (x Kg)", cat: "Carnicería y Embutidos", price: 6800, cost: 5200, tax: 1, unit: "kg", stock: 32.5, type: "supermarket" },
    { barcode: "74410012014", sku: "CAR-014", name: "Pechuga de Pollo Deshuesada (x Kg)", cat: "Carnicería y Embutidos", price: 4200, cost: 3200, tax: 1, unit: "kg", stock: 45.0, type: "supermarket" },

    // Restaurante / Bar / Cafetería
    { barcode: "RES-101", sku: "ENT-101", name: "Ceviche Mixto con Patacones", cat: "Entradas y Aperitivos", price: 4800, cost: 2200, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-102", sku: "ENT-102", name: "Chifrijo Auténtico Especial", cat: "Entradas y Aperitivos", price: 4500, cost: 1900, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-103", sku: "HAM-103", name: "Hamburguesa Doble Queso y Bacon", cat: "Hamburguesas y Sandwiches", price: 5500, cost: 2400, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-104", sku: "HAM-104", name: "Hamburguesa Criolla con Huevo", cat: "Hamburguesas y Sandwiches", price: 5200, cost: 2300, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-105", sku: "PIZ-105", name: "Pizza Margarita Artesanal Mediana", cat: "Pizzas Artesanales", price: 6900, cost: 2600, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-106", sku: "PIZ-106", name: "Pizza Jamón, Hongos y Albahaca", cat: "Pizzas Artesanales", price: 7800, cost: 3100, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-107", sku: "PLA-107", name: "Casado Tradicional con Carne en Salsa", cat: "Platos Fuertes", price: 4200, cost: 1800, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-108", sku: "PLA-108", name: "Filete de Salmón con Vegetales Salteados", cat: "Platos Fuertes", price: 8900, cost: 4200, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-109", sku: "BEB-109", name: "Cerveza Imperial Silver 350ml", cat: "Bebidas y Cervezas", price: 1800, cost: 950, tax: 13, unit: "un", stock: 240, type: "restaurant" },
    { barcode: "RES-110", sku: "BEB-110", name: "Cerveza Pilsen 350ml", cat: "Bebidas y Cervezas", price: 1800, cost: 950, tax: 13, unit: "un", stock: 200, type: "restaurant" },
    { barcode: "RES-111", sku: "BEB-111", name: "Café Americano Tarrazú", cat: "Cafetería y Postres", price: 1500, cost: 350, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-112", sku: "BEB-112", name: "Cappuccino Italiano Vainilla", cat: "Cafetería y Postres", price: 2100, cost: 650, tax: 13, unit: "un", stock: 999, type: "restaurant" },
    { barcode: "RES-113", sku: "POS-113", name: "Cheesecake de Frutos Rojos", cat: "Cafetería y Postres", price: 2800, cost: 1100, tax: 13, unit: "un", stock: 35, type: "restaurant" },

    // Retail / Tienda
    { barcode: "RET-201", sku: "CAM-201", name: "Camisa Polo Algodón Pima (Talla M/L)", cat: "Ropa Masculina", price: 18500, cost: 9500, tax: 13, unit: "un", stock: 45, type: "retail" },
    { barcode: "RET-202", sku: "JEAN-202", name: "Pantalón Jean Slim Fit Azul", cat: "Ropa Masculina", price: 24900, cost: 13000, tax: 13, unit: "un", stock: 30, type: "retail" },
    { barcode: "RET-203", sku: "VES-203", name: "Vestido Floral de Verano", cat: "Ropa Femenina", price: 22000, cost: 11000, tax: 13, unit: "un", stock: 20, type: "retail" },
    { barcode: "RET-204", sku: "ZAP-204", name: "Tenis Deportivos Urban Comfort", cat: "Calzado y Zapatos", price: 34500, cost: 19000, tax: 13, unit: "un", stock: 18, type: "retail" },

    // Servicios / Taller
    { barcode: "SRV-301", sku: "MAN-301", name: "Diagnóstico y Escaneo Computarizado", cat: "Mano de Obra y Revisión", price: 15000, cost: 3000, tax: 13, unit: "serv", stock: 999, type: "services" },
    { barcode: "SRV-302", sku: "MAN-302", name: "Cambio de Aceite y Filtro (Mano de obra)", cat: "Mano de Obra y Revisión", price: 12000, cost: 2500, tax: 13, unit: "serv", stock: 999, type: "services" },
    { barcode: "SRV-303", sku: "REP-303", name: "Aceite Sintético 5W-30 Galón", cat: "Repuestos y Accesorios", price: 28000, cost: 19500, tax: 13, unit: "un", stock: 24, type: "services" },
    { barcode: "SRV-304", sku: "REP-304", name: "Pastillas de Freno Cerámicas (Juego)", cat: "Repuestos y Accesorios", price: 32000, cost: 21000, tax: 13, unit: "un", stock: 15, type: "services" },
  ];

  const stmt = db.prepare(`
    INSERT INTO products (barcode, sku, name, category_id, price, cost, tax_rate, unit, stock, business_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of products) {
    const catId = catMap[p.cat] || null;
    stmt.run(p.barcode, p.sku, p.name, catId, p.price, p.cost, p.tax, p.unit, p.stock, p.type);
  }
}

function seedInitialTables() {
  const tables = [
    { number: 1, name: "Mesa 1", zone: "Salón Principal", capacity: 4 },
    { number: 2, name: "Mesa 2", zone: "Salón Principal", capacity: 4 },
    { number: 3, name: "Mesa 3 (Ventana)", zone: "Salón Principal", capacity: 2 },
    { number: 4, name: "Mesa 4 (Familiar)", zone: "Salón Principal", capacity: 6 },
    { number: 5, name: "Mesa 5", zone: "Terraza", capacity: 4 },
    { number: 6, name: "Mesa 6 (Jardín)", zone: "Terraza", capacity: 4 },
    { number: 7, name: "Barra 1", zone: "Barra", capacity: 1 },
    { number: 8, name: "Barra 2", zone: "Barra", capacity: 1 },
    { number: 9, name: "Mesa VIP", zone: "VIP", capacity: 8 },
  ];

  const stmt = db.prepare("INSERT INTO tables (number, name, zone, capacity) VALUES (?, ?, ?, ?)");
  for (const t of tables) {
    stmt.run(t.number, t.name, t.zone, t.capacity);
  }
}

module.exports = {
  db,
  initDb,
  hashPin
};
