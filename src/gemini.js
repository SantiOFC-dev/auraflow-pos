const { GoogleGenAI, Type } = require("@google/genai");
const { emitirDocumentoHacienda } = require("./haciendaIntegration");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const AI_MODEL = process.env.GEMINI_POS_MODEL || "gemini-3.1-flash-lite";

// Tools declaration for Gemini
const posTools = [
  {
    functionDeclarations: [
      {
        name: "addToCart",
        description: "Agrega uno o varios productos al carrito u orden activa con sus cantidades y notas específicas.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              description: "Lista de productos a agregar",
              items: {
                type: Type.OBJECT,
                properties: {
                  searchTerm: { type: Type.STRING, description: "Nombre, descripción o código de barras del producto a buscar" },
                  quantity: { type: Type.NUMBER, description: "Cantidad a agregar (ej: 1, 2, 0.5)" },
                  notes: { type: Type.STRING, description: "Instrucciones especiales (ej: 'sin cebolla', 'salsa aparte', 'talla M')" }
                },
                required: ["searchTerm", "quantity"]
              }
            }
          },
          required: ["items"]
        }
      },
      {
        name: "updateCartQuantity",
        description: "Modifica la cantidad o elimina un ítem existente en el carrito.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            searchTerm: { type: Type.STRING, description: "Nombre o código del producto a modificar" },
            quantity: { type: Type.NUMBER, description: "Nueva cantidad (0 para eliminar)" }
          },
          required: ["searchTerm", "quantity"]
        }
      },
      {
        name: "applyOrderDiscount",
        description: "Aplica un descuento en porcentaje o monto fijo a la orden actual.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            percent: { type: Type.NUMBER, description: "Porcentaje de descuento (ej: 10 para 10%)" },
            reason: { type: Type.STRING, description: "Motivo del descuento (ej: 'cliente frecuente', 'promoción')" }
          },
          required: ["percent"]
        }
      },
      {
        name: "createNewProduct",
        description: "Crea y registra un nuevo producto en el catálogo y opcionalmente lo añade al carrito.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING, description: "Nombre del producto nuevo" },
            price: { type: Type.NUMBER, description: "Precio de venta" },
            categoryName: { type: Type.STRING, description: "Nombre de la categoría" },
            taxRate: { type: Type.NUMBER, description: "Tasa de IVA en porcentaje (13, 4, 2, 1 o 0)" },
            unit: { type: Type.STRING, description: "Unidad (un, kg, g, serv)" },
            barcode: { type: Type.STRING, description: "Código de barras opcional" },
            quantityToAdd: { type: Type.NUMBER, description: "Cantidad a agregar de inmediato al carrito" }
          },
          required: ["name", "price"]
        }
      },
      {
        name: "setTableOrCustomer",
        description: "Asigna una mesa (modo restaurante) o datos del cliente (nombre, cédula, email) a la orden.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            tableNumber: { type: Type.NUMBER, description: "Número de mesa (para restaurantes)" },
            customerName: { type: Type.STRING, description: "Nombre del cliente" },
            customerId: { type: Type.STRING, description: "Cédula física o jurídica del cliente" },
            customerEmail: { type: Type.STRING, description: "Correo electrónico para envío de factura" }
          }
        }
      },
      {
        name: "checkoutOrderNow",
        description: "Finaliza y cobra la venta actual emitiendo tiquete o factura electrónica.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            paymentMethod: { type: Type.STRING, description: "Método de pago: 'efectivo', 'tarjeta', 'sinpe'" },
            amountPaid: { type: Type.NUMBER, description: "Monto entregado por el cliente" },
            docType: { type: Type.STRING, description: "Tipo de comprobante: '04' (Tiquete Electrónico), '01' (Factura Electrónica), '00' (Ticket simple)" }
          },
          required: ["paymentMethod"]
        }
      },
      {
        name: "queryInfo",
        description: "Consulta información del inventario, ventas del turno o preguntas del negocio.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            queryType: { type: Type.STRING, description: "'stock' para consultar inventario, 'ventas' para reporte de hoy" },
            productName: { type: Type.STRING, description: "Nombre del producto a consultar si aplica" }
          },
          required: ["queryType"]
        }
      }
    ]
  }
];

// Helper to calculate order totals on the tenant's database
function recalculateOrderTotals(orderId, serviceChargePercent = 0, db) {
  const items = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);
  let subtotal = 0;
  let tax = 0;
  let discount = 0;

  for (const it of items) {
    subtotal += it.unit_price * it.quantity;
    tax += it.tax_amount || 0;
    discount += it.discount_amount || 0;
  }

  const order = db.prepare("SELECT discount FROM orders WHERE id = ?").get(orderId);
  const totalDiscount = Math.max(discount, order ? (subtotal * (order.discount / 100)) : 0);
  const taxableBase = Math.max(0, subtotal - totalDiscount);
  const effectiveTax = (taxableBase > 0 && subtotal > 0) ? (tax * (taxableBase / subtotal)) : 0;
  const serviceCharge = (serviceChargePercent > 0) ? (taxableBase * (serviceChargePercent / 100)) : 0;
  const total = taxableBase + effectiveTax + serviceCharge;

  db.prepare(`
    UPDATE orders
    SET subtotal = ?, tax = ?, service_charge = ?, total = ?, updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(subtotal, effectiveTax, serviceCharge, total, orderId);

  return { subtotal, discount: totalDiscount, tax: effectiveTax, serviceCharge, total };
}

// Find best matching product in tenant database
function findProduct(term, db) {
  const clean = term.trim().toLowerCase();
  let p = db.prepare("SELECT * FROM products WHERE barcode = ? AND active = 1").get(term);
  if (p) return p;

  const candidates = db.prepare("SELECT * FROM products WHERE active = 1 AND LOWER(name) LIKE ?").all(`%${clean}%`);
  if (candidates.length > 0) return candidates[0];

  const allProds = db.prepare("SELECT * FROM products WHERE active = 1").all();
  const words = clean.split(/\s+/).filter(w => w.length > 2);
  let best = null;
  let bestScore = 0;

  for (const prod of allProds) {
    const prodName = prod.name.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (prodName.includes(w)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      best = prod;
    }
  }

  return bestScore > 0 ? best : null;
}

// Tool execution logic on tenant database
async function executeTool(name, args, { orderId, user, config, db }) {
  if (name === "addToCart") {
    const added = [];
    const notFound = [];

    for (const it of args.items) {
      const prod = findProduct(it.searchTerm, db);
      if (!prod) {
        notFound.push(it.searchTerm);
        continue;
      }

      const qty = Number(it.quantity) || 1;
      const unitPrice = prod.price;
      const taxRate = prod.tax_rate !== undefined ? prod.tax_rate : 13;
      const taxAmount = (unitPrice * qty * taxRate) / 100;
      const lineTotal = (unitPrice * qty) + taxAmount;

      const existing = db.prepare("SELECT * FROM order_items WHERE order_id = ? AND product_id = ? AND (notes IS NULL OR notes = ?)").get(
        orderId, prod.id, it.notes || null
      );

      if (existing) {
        const newQty = existing.quantity + qty;
        const newTax = (unitPrice * newQty * taxRate) / 100;
        const newTotal = (unitPrice * newQty) + newTax;
        db.prepare("UPDATE order_items SET quantity = ?, tax_amount = ?, total = ? WHERE id = ?").run(
          newQty, newTax, newTotal, existing.id
        );
      } else {
        db.prepare(`
          INSERT INTO order_items (order_id, product_id, product_name, barcode, unit_price, quantity, tax_rate, tax_amount, total, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          orderId, prod.id, prod.name, prod.barcode, unitPrice, qty, taxRate, taxAmount, lineTotal, it.notes || ""
        );
      }

      added.push({ name: prod.name, quantity: qty, price: prod.price, unit: prod.unit });
    }

    const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
    const totals = recalculateOrderTotals(orderId, sc, db);

    return {
      status: "success",
      added,
      notFound,
      totals,
      message: `Se agregaron ${added.length} producto(s) a la orden. Total actual: ₡${totals.total.toLocaleString("es-CR")}`
    };
  }

  if (name === "updateCartQuantity") {
    const prod = findProduct(args.searchTerm, db);
    if (!prod) return { status: "error", message: `No se encontró '${args.searchTerm}' en el catálogo.` };

    const item = db.prepare("SELECT * FROM order_items WHERE order_id = ? AND product_id = ?").get(orderId, prod.id);
    if (!item) return { status: "error", message: `'${prod.name}' no está en la orden actual.` };

    if (args.quantity <= 0) {
      db.prepare("DELETE FROM order_items WHERE id = ?").run(item.id);
    } else {
      const qty = Number(args.quantity);
      const taxAmount = (item.unit_price * qty * item.tax_rate) / 100;
      const lineTotal = (item.unit_price * qty) + taxAmount;
      db.prepare("UPDATE order_items SET quantity = ?, tax_amount = ?, total = ? WHERE id = ?").run(
        qty, taxAmount, lineTotal, item.id
      );
    }

    const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
    const totals = recalculateOrderTotals(orderId, sc, db);

    return {
      status: "success",
      product: prod.name,
      newQuantity: args.quantity,
      totals,
      message: args.quantity <= 0 ? `Eliminado ${prod.name} del carrito` : `Actualizado ${prod.name} a ${args.quantity} unidades`
    };
  }

  if (name === "applyOrderDiscount") {
    const pct = Number(args.percent) || 0;
    db.prepare("UPDATE orders SET discount = ? WHERE id = ?").run(pct, orderId);
    const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
    const totals = recalculateOrderTotals(orderId, sc, db);
    return {
      status: "success",
      discountPercent: pct,
      totals,
      message: `Se aplicó ${pct}% de descuento a la orden. Nuevo total: ₡${totals.total.toLocaleString("es-CR")}`
    };
  }

  if (name === "createNewProduct") {
    const barcode = args.barcode || `AUTO-${Date.now().toString().slice(-6)}`;
    const taxRate = args.taxRate !== undefined ? args.taxRate : 13;
    const unit = args.unit || "un";

    let catId = null;
    if (args.categoryName) {
      const cat = db.prepare("SELECT id FROM categories WHERE LOWER(name) LIKE ?").get(`%${args.categoryName.toLowerCase()}%`);
      if (cat) catId = cat.id;
    }

    const ins = db.prepare(`
      INSERT INTO products (barcode, sku, name, category_id, price, tax_rate, unit, stock, business_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?)
    `).run(barcode, barcode, args.name, catId, args.price, taxRate, unit, config.business_type || "all");

    const newProdId = Number(ins.lastInsertRowid);

    if (args.quantityToAdd && args.quantityToAdd > 0) {
      const qty = Number(args.quantityToAdd);
      const taxAmount = (args.price * qty * taxRate) / 100;
      const lineTotal = (args.price * qty) + taxAmount;
      db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, barcode, unit_price, quantity, tax_rate, tax_amount, total)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(orderId, newProdId, args.name, barcode, args.price, qty, taxRate, taxAmount, lineTotal);

      const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
      recalculateOrderTotals(orderId, sc, db);
    }

    return {
      status: "success",
      productId: newProdId,
      name: args.name,
      price: args.price,
      barcode,
      message: `Producto '${args.name}' creado con éxito a ₡${args.price} y registrado en el catálogo.`
    };
  }

  if (name === "setTableOrCustomer") {
    const updates = [];
    const params = [];

    if (args.tableNumber) {
      const table = db.prepare("SELECT id, name FROM tables WHERE number = ?").get(args.tableNumber);
      if (table) {
        updates.push("table_id = ?");
        params.push(table.id);
        updates.push("order_type = 'mesa'");
        db.prepare("UPDATE tables SET status = 'ocupada', current_order_id = ? WHERE id = ?").run(orderId, table.id);
      }
    }

    if (args.customerName) {
      updates.push("customer_name = ?");
      params.push(args.customerName);
    }
    if (args.customerId) {
      updates.push("customer_id = ?");
      params.push(args.customerId);
    }
    if (args.customerEmail) {
      updates.push("customer_email = ?");
      params.push(args.customerEmail);
    }

    if (updates.length > 0) {
      params.push(orderId);
      db.prepare(`UPDATE orders SET ${updates.join(", ")}, updated_at = datetime('now', 'localtime') WHERE id = ?`).run(...params);
    }

    return {
      status: "success",
      message: `Orden actualizada con mesa/cliente: ${args.customerName || `Mesa ${args.tableNumber}`}`
    };
  }

  if (name === "checkoutOrderNow") {
    const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
    const items = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);

    if (items.length === 0) {
      return { status: "error", message: "La orden está vacía, no se puede cobrar." };
    }

    const payMethodMap = { efectivo: "01", tarjeta: "02", sinpe: "04" };
    const methodCode = payMethodMap[args.paymentMethod.toLowerCase()] || "01";
    const amountPaid = Number(args.amountPaid) || order.total;
    const change = Math.max(0, amountPaid - order.total);
    const docType = args.docType || "04";

    const consecutiveSeq = db.prepare("SELECT COUNT(*) + 1 as c FROM sales").get().c;

    const invoiceResult = await emitirDocumentoHacienda({
      haciendaApiUrl: config.hacienda_api_url || "http://localhost:3095",
      docType,
      customer: {
        name: order.customer_name,
        id_number: order.customer_id,
        email: order.customer_email
      },
      paymentMethod: methodCode,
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

    const saleIns = db.prepare(`
      INSERT INTO sales (order_id, shift_id, user_id, consecutive, clave, doc_type, hacienda_status,
                         customer_name, customer_id, customer_email, payment_method, amount_paid, change_amount,
                         subtotal, discount, tax, service_charge, total, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      order.shift_id,
      user.id,
      invoiceResult.consecutive,
      invoiceResult.clave,
      docType,
      invoiceResult.status,
      order.customer_name,
      order.customer_id,
      order.customer_email,
      methodCode,
      amountPaid,
      change,
      order.subtotal,
      order.discount,
      order.tax,
      order.service_charge,
      order.total,
      JSON.stringify(invoiceResult)
    );

    db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(orderId);

    if (order.table_id) {
      db.prepare("UPDATE tables SET status = 'libre', current_order_id = NULL WHERE id = ?").run(order.table_id);
    }

    return {
      status: "success",
      saleId: Number(saleIns.lastInsertRowid),
      consecutive: invoiceResult.consecutive,
      clave: invoiceResult.clave,
      total: order.total,
      amountPaid,
      change,
      qrCodeDataUrl: invoiceResult.qrCodeDataUrl,
      message: `¡Venta completada con éxito! Comprobante: ${invoiceResult.consecutive}. Cambio: ₡${change.toLocaleString("es-CR")}`
    };
  }

  if (name === "queryInfo") {
    if (args.queryType === "stock") {
      let query = "SELECT name, stock, unit, price FROM products WHERE active = 1";
      const params = [];
      if (args.productName) {
        query += " AND LOWER(name) LIKE ?";
        params.push(`%${args.productName.toLowerCase()}%`);
      }
      query += " ORDER BY stock ASC LIMIT 10";
      const prods = db.prepare(query).all(...params);
      return {
        status: "success",
        products: prods,
        message: prods.map(p => `${p.name}: ${p.stock} ${p.unit} a ₡${p.price}`).join(" | ")
      };
    } else {
      const todaySales = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total
        FROM sales
        WHERE DATE(created_at) = DATE('now', 'localtime')
      `).get();
      return {
        status: "success",
        count: todaySales.count,
        totalSales: todaySales.total,
        message: `Hoy se han realizado ${todaySales.count} ventas por un total de ₡${todaySales.total.toLocaleString("es-CR")}`
      };
    }
  }

  return { status: "error", message: `Herramienta desconocida: ${name}` };
}

// Process conversational prompt from Cashier on tenant DB
async function processAiCashierPrompt({ prompt, orderId, user, config, db }) {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  const items = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);
  const sampleProducts = db.prepare("SELECT id, name, price, stock, unit, barcode FROM products WHERE active = 1 LIMIT 30").all();

  const systemInstruction = `
Eres 'Aura POS AI', el copiloto inteligente de punto de venta (POS) adaptable.
Comercio actual: ${config.business_name} (${config.business_type}).
Moneda: ${config.currency || "CRC"} (₡).

Tu misión es asistir al cajero de inmediato:
1. Si el usuario te pide agregar productos o cantidades (ej: "pon 3 cocacolas y 2 hamburguesas", "agrega 1kg de tomate"), ejecuta la herramienta addToCart con las cantidades y términos exactos.
2. Si el usuario pide un descuento, usa applyOrderDiscount.
3. Si el usuario menciona un producto que no existe y pide crearlo o registrarlo, usa createNewProduct.
4. Si pide cobrar o cerrar la cuenta ("cóbralo con 10000 en efectivo" o "paga con SINPE"), usa checkoutOrderNow.
5. Si pregunta por stock o ventas, usa queryInfo.
6. Si pide asignar mesa o cliente, usa setTableOrCustomer.

Responde SIEMPRE en español, de forma muy concisa, cordial y profesional para un entorno de caja rápido.
Estado actual del carrito: ${items.length} ítems. Total: ₡${order ? order.total : 0}.
Muestra de catálogo: ${sampleProducts.slice(0, 10).map(p => p.name).join(", ")}.
`;

  try {
    const response = await ai.models.generateContent({
      model: AI_MODEL,
      contents: prompt,
      config: {
        systemInstruction,
        tools: posTools,
        temperature: 0.2
      }
    });

    const executionResults = [];
    const functionCalls = response.functionCalls || [];

    for (const fc of functionCalls) {
      const toolRes = await executeTool(fc.name, fc.args, { orderId, user, config, db });
      executionResults.push({ tool: fc.name, args: fc.args, result: toolRes });
    }

    const updatedOrder = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
    const updatedItems = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId);

    let replyText = response.text || "";
    if (executionResults.length > 0 && !replyText) {
      replyText = executionResults.map(r => r.result.message).join("\n");
    }

    return {
      reply: replyText || "Operación procesada correctamente.",
      toolCalls: executionResults,
      order: updatedOrder,
      items: updatedItems
    };
  } catch (error) {
    console.error("Gemini POS AI Error:", error);
    return fallbackCommandParser(prompt, { orderId, user, config, db });
  }
}

// Fallback regex parser if AI offline
function fallbackCommandParser(prompt, { orderId, user, config, db }) {
  const lower = prompt.toLowerCase();
  const match = lower.match(/(?:agrega|agregar|pon|poner|dame)\s+(\d+)?\s*(.+)/);
  if (match) {
    const qty = parseInt(match[1]) || 1;
    const term = match[2].trim();
    const prod = findProduct(term, db);
    if (prod) {
      const taxRate = prod.tax_rate !== undefined ? prod.tax_rate : 13;
      const taxAmount = (prod.price * qty * taxRate) / 100;
      const total = (prod.price * qty) + taxAmount;
      db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, barcode, unit_price, quantity, tax_rate, tax_amount, total)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(orderId, prod.id, prod.name, prod.barcode, prod.price, qty, taxRate, taxAmount, total);

      const sc = config.business_type === "restaurant" ? (config.service_charge_percent || 0) : 0;
      recalculateOrderTotals(orderId, sc, db);

      return {
        reply: `Agregado: ${qty}x ${prod.name} (₡${prod.price} c/u)`,
        order: db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId),
        items: db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId)
      };
    }
  }

  return {
    reply: "Comando recibido. Puedes pedirme agregar productos con cantidad, crear productos nuevos o consultar stock.",
    order: db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId),
    items: db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId)
  };
}

module.exports = {
  processAiCashierPrompt,
  recalculateOrderTotals,
  findProduct,
  AI_MODEL
};
