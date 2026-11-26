"use strict";

const { GoogleGenAI, Type } = require("@google/genai");
const { recalculateOrderTotals } = require("./taxCalculator");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const AI_MODEL = process.env.GEMINI_POS_MODEL || "gemini-2.5-flash";

// Tools declaration for Gemini (FASE 3.1: checkoutOrderNow eliminado)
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
                  notes: { type: Type.STRING, description: "Instrucciones especiales (ej: 'sin cebolla', 'salsa aparte')" }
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
        description: "Aplica un descuento en porcentaje a la orden actual.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            percent: { type: Type.NUMBER, description: "Porcentaje de descuento (0 a 100)" },
            reason: { type: Type.STRING, description: "Motivo del descuento" }
          },
          required: ["percent"]
        }
      },
      {
        name: "createNewProduct",
        description: "Crea y registra un nuevo producto en el catálogo previa confirmación del cajero.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING, description: "Nombre del producto nuevo" },
            price: { type: Type.NUMBER, description: "Precio de venta en colones (debe ser mayor a 0)" },
            categoryName: { type: Type.STRING, description: "Nombre de la categoría" },
            taxRate: { type: Type.NUMBER, description: "Tasa de IVA en porcentaje (13, 4, 2, 1 o 0)" },
            unit: { type: Type.STRING, description: "Unidad (un, kg, g, serv)" },
            barcode: { type: Type.STRING, description: "Código de barras opcional" },
            confirmed: { type: Type.BOOLEAN, description: "true si el usuario ya confirmó explícitamente la creación" }
          },
          required: ["name", "price"]
        }
      },
      {
        name: "setTableOrCustomer",
        description: "Asigna una mesa (modo restaurante) o datos del cliente a la orden.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            tableNumber: { type: Type.NUMBER, description: "Número de mesa (para restaurantes)" },
            customerName: { type: Type.STRING, description: "Nombre del cliente" },
            customerId: { type: Type.STRING, description: "Cédula física o jurídica del cliente" },
            customerEmail: { type: Type.STRING, description: "Correo electrónico para facturación" }
          }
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

/**
 * FASE 3.3: Búsqueda con scoring por palabras y desambiguación si hay múltiples coincidencias
 */
function findProduct(term, db) {
  if (!term) return null;
  const clean = term.trim().toLowerCase();

  // 1. Coincidencia exacta por código de barras
  let p = db.prepare("SELECT * FROM products WHERE barcode = ? AND active = 1").get(term.trim());
  if (p) return p;

  // 2. Coincidencia exacta por nombre
  p = db.prepare("SELECT * FROM products WHERE LOWER(name) = ? AND active = 1").get(clean);
  if (p) return p;

  // 3. Coincidencias directas por substring
  const candidates = db.prepare("SELECT * FROM products WHERE active = 1 AND LOWER(name) LIKE ?").all(`%${clean}%`);
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length > 1) {
    return {
      multipleMatches: true,
      options: candidates.slice(0, 5).map(c => ({ id: c.id, name: c.name, price: c.price, barcode: c.barcode }))
    };
  }

  // 4. Scoring por palabras
  const allProds = db.prepare("SELECT * FROM products WHERE active = 1").all();
  const words = clean.split(/\s+/).filter(w => w.length > 2);
  if (words.length === 0) return null;

  const scored = [];
  for (const prod of allProds) {
    const prodName = prod.name.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (prodName.includes(w)) {
        score += (prodName === w ? 5 : 2);
      }
    }
    if (score > 0) {
      scored.push({ prod, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[0].score === scored[1].score) {
    return {
      multipleMatches: true,
      options: scored.slice(0, 5).map(s => ({ id: s.prod.id, name: s.prod.name, price: s.prod.price, barcode: s.prod.barcode }))
    };
  }

  return scored[0].prod;
}

// Tool execution logic on tenant database
async function executeTool(name, args, { orderId, user, config, db }) {
  if (name === "addToCart") {
    const added = [];
    const notFound = [];
    const clarificationNeeded = [];

    for (const it of args.items) {
      const prodResult = findProduct(it.searchTerm, db);
      if (!prodResult) {
        notFound.push(it.searchTerm);
        continue;
      }

      // FASE 3.3: Si hay más de una coincidencia, pedir aclaración
      if (prodResult.multipleMatches) {
        clarificationNeeded.push({
          term: it.searchTerm,
          options: prodResult.options
        });
        continue;
      }

      const prod = prodResult;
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

    let msg = "";
    if (added.length > 0) {
      msg += `Se agregaron ${added.length} producto(s) a la orden. Total actual: ₡${totals.total.toLocaleString("es-CR")}. `;
    }
    if (clarificationNeeded.length > 0) {
      msg += clarificationNeeded.map(c => `Encontré varias opciones para '${c.term}': ${c.options.map(o => o.name).join(", ")}. ¿Cuál de ellos deseas agregar?`).join(" ");
    }
    if (notFound.length > 0) {
      msg += ` No encontré: ${notFound.join(", ")}.`;
    }

    return {
      status: "success",
      added,
      notFound,
      clarificationNeeded,
      totals,
      message: msg.trim()
    };
  }

  if (name === "updateCartQuantity") {
    const prodResult = findProduct(args.searchTerm, db);
    if (!prodResult) return { status: "error", message: `No se encontró '${args.searchTerm}' en el catálogo.` };
    if (prodResult.multipleMatches) {
      return {
        status: "clarification_needed",
        message: `Hay varios productos similares: ${prodResult.options.map(o => o.name).join(", ")}. Por favor especifica cuál deseas modificar.`
      };
    }

    const prod = prodResult;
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

  // FASE 3.2: Límites por rol en descuentos (cajero máx 10%, admin 100%)
  if (name === "applyOrderDiscount") {
    const pct = Number(args.percent) || 0;
    if (pct < 0 || pct > 100) {
      return { status: "error", message: "El porcentaje de descuento debe estar entre 0 y 100." };
    }

    if (user && user.role === "cashier" && pct > 10) {
      return {
        status: "error",
        message: "El descuento máximo permitido para cajeros es del 10%. Solicite autorización del administrador."
      };
    }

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

  // FASE 3.6: createNewProduct valida precio > 0 y requiere confirmación visual
  if (name === "createNewProduct") {
    const price = Number(args.price);
    if (!price || price <= 0) {
      return { status: "error", message: "El precio del producto debe ser mayor a 0." };
    }

    if (!args.confirmed) {
      return {
        status: "requires_confirmation",
        action: "create_product",
        productData: {
          name: args.name,
          price: price,
          taxRate: args.taxRate || 13,
          categoryName: args.categoryName || "General",
          unit: args.unit || "un"
        },
        message: `¿Deseas confirmar la creación del producto '${args.name}' a ₡${price.toLocaleString("es-CR")} en el catálogo?`
      };
    }

    const barcode = args.barcode || `AUTO-${Date.now().toString().slice(-6)}`;
    const taxRate = args.taxRate !== undefined ? args.taxRate : 13;
    const unit = args.unit || "un";

    let catId = null;
    if (args.categoryName) {
      const cat = db.prepare("SELECT id FROM categories WHERE LOWER(name) LIKE ?").get(`%${args.categoryName.toLowerCase()}%`);
      if (cat) catId = cat.id;
    }

    const ins = db.prepare(`
      INSERT INTO products (barcode, sku, name, category_id, price, tax_rate, unit, stock, business_type, cabys_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?, '2111101009900')
    `).run(barcode, barcode, args.name, catId, price, taxRate, unit, config.business_type || "all");

    const newProdId = Number(ins.lastInsertRowid);

    return {
      status: "success",
      productId: newProdId,
      name: args.name,
      price: price,
      barcode,
      message: `Producto '${args.name}' creado con éxito a ₡${price} y registrado en el catálogo.`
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
      message: `Orden actualizada con: ${args.customerName || `Mesa ${args.tableNumber}`}`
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
        WHERE DATE(created_at) = DATE('now', 'localtime') AND is_voided = 0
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

  // FASE 3.1: Instrucción explícita de no cobrar directamente, remitir al botón COBRAR
  const systemInstruction = `
Eres 'Aura POS AI', el copiloto inteligente de punto de venta (POS) adaptable.
Comercio actual: ${config.business_name} (${config.business_type}).
Moneda: ${config.currency || "CRC"} (₡).

Tu misión es asistir al cajero de inmediato:
1. Si el usuario te pide agregar productos o cantidades (ej: "pon 3 cocacolas y 2 hamburguesas", "agrega 1kg de tomate"), ejecuta la herramienta addToCart con las cantidades y términos exactos.
2. Si el usuario pide un descuento, usa applyOrderDiscount (cajeros tienen máximo 10% permitido).
3. Si el usuario menciona un producto que no existe y pide crearlo o registrarlo, usa createNewProduct con precio mayor a 0 y solicita confirmación.
4. IMPORTANTE: Si el usuario te pide cobrar o pagar la cuenta (ej: "cóbralo", "cóbralo con 10000", "paga con sinpe"), NUNCA intentes finalizar la venta por tu cuenta. Responde indicando amablemente al cajero que use el botón azul 'COBRAR' en la interfaz de pantalla para registrar el pago de forma segura y fiscal.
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
      try {
        const toolRes = await executeTool(fc.name, fc.args, { orderId, user, config, db });
        executionResults.push({ tool: fc.name, args: fc.args, result: toolRes });
      } catch (toolError) {
        // FASE 3.4: Si una herramienta lanza excepción, no ejecutar fallbackCommandParser; registrar error directo
        executionResults.push({
          tool: fc.name,
          args: fc.args,
          result: { status: "error", message: `Error ejecutando ${fc.name}: ${toolError.message}` }
        });
      }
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
    // FASE 3.4: Si falló la llamada a Gemini, ejecutar fallback regex solo si no hubo ejecución parcial
    return fallbackCommandParser(prompt, { orderId, user, config, db });
  }
}

// Fallback regex parser if AI offline
function fallbackCommandParser(prompt, { orderId, user, config, db }) {
  const lower = prompt.toLowerCase();

  // FASE 3.1: Detección de intención de cobro en fallback
  if (lower.includes("cobra") || lower.includes("pagar") || lower.includes("paga")) {
    return {
      reply: "Para procesar el pago y emitir el comprobante, por favor presiona el botón 'COBRAR' en la barra inferior del POS.",
      order: db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId),
      items: db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(orderId)
    };
  }

  const match = lower.match(/(?:agrega|agregar|pon|poner|dame)\s+(\d+)?\s*(.+)/);
  if (match) {
    const qty = parseInt(match[1]) || 1;
    const term = match[2].trim();
    const prodResult = findProduct(term, db);
    if (prodResult && !prodResult.multipleMatches) {
      const prod = prodResult;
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
    reply: "Comando recibido. Puedes pedirme agregar productos con cantidad, crear productos nuevos o consultar stock. Para pagar, usa el botón COBRAR.",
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
