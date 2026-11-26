"use strict";

/**
 * Módulo de impuestos y redondeo oficial según normativa de Hacienda Costa Rica (v4.4)
 *
 * Catálogo de Códigos de Tarifa IVA (Hacienda v4.4):
 * 01: Tarifa 0% (Con derecho a crédito pleno - Art 32 num 1)
 * 02: Tarifa reducida 1% (Canasta básica, insumos agropecuarios)
 * 03: Tarifa reducida 2% (Medicamentos, educación privada, seguros)
 * 04: Tarifa reducida 4% (Servicios de salud privados, boletos aéreos)
 * 08: Tarifa general 13% (Bienes y servicios generales)
 * 10: Tarifa Exenta
 */
const HACIENDA_TAX_CODES = {
  0: "01",   // 0% con derecho a crédito
  1: "02",   // 1% reducida
  2: "03",   // 2% reducida
  4: "04",   // 4% reducida
  13: "08"   // 13% general
};

function getTaxRateCode(taxRate) {
  const rate = Math.round(Number(taxRate || 0));
  return HACIENDA_TAX_CODES[rate] || (rate >= 13 ? "08" : rate >= 4 ? "04" : rate >= 2 ? "03" : rate >= 1 ? "02" : "01");
}

function round2(val) {
  const n = Number(val) || 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Valida código CABYS: debe ser cadena numérica de 13 dígitos.
 */
function isValidCabys(code) {
  if (!code) return false;
  const s = String(code).trim();
  return /^\d{13}$/.test(s);
}

/**
 * Calcula montos de una línea de orden o factura:
 * Subtotal bruto = unitPrice * quantity
 * Descuento = discountAmount (redondeado a 2 decimales)
 * Base imponible = Math.max(0, Subtotal bruto - Descuento)
 * Monto impuesto = round2(Base imponible * (taxRate / 100))
 * Total línea = Base imponible + Monto impuesto
 */
function calculateLineAmounts({ unitPrice, quantity, taxRate = 13, discountAmount = 0 }) {
  const up = Number(unitPrice) || 0;
  const qty = Number(quantity) || 1;
  const gross = round2(up * qty);
  const disc = round2(Math.min(gross, Math.max(0, Number(discountAmount) || 0)));
  const base = round2(gross - disc);
  const rate = Number(taxRate) || 0;
  const tax = round2((base * rate) / 100);
  const total = round2(base + tax);

  return {
    unitPrice: up,
    quantity: qty,
    gross,
    discount: disc,
    subtotal: base,
    taxRate: rate,
    taxRateCode: getTaxRateCode(rate),
    taxAmount: tax,
    total
  };
}

/**
 * Recalcula totales de una orden en la base de datos de manera uniforme.
 */
function recalculateOrderTotals(orderId, serviceChargePercent = 0, db) {
  const items = db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC").all(orderId);
  const order = db.prepare("SELECT discount FROM orders WHERE id = ?").get(orderId);
  const discountPct = Number(order ? order.discount : 0);

  let grossTotal = 0;
  for (const it of items) {
    grossTotal += round2(Number(it.unit_price) * Number(it.quantity));
  }

  let subtotal = 0;
  let taxTotal = 0;
  let lineDiscountsTotal = 0;

  const updateItemStmt = db.prepare(`
    UPDATE order_items
    SET discount_amount = ?, tax_amount = ?, total = ?
    WHERE id = ?
  `);

  for (const it of items) {
    const itGross = round2(Number(it.unit_price) * Number(it.quantity));
    // Distribución proporcional del porcentaje de descuento de la orden si no tiene descuento específico
    let lineDisc = 0;
    if (grossTotal > 0 && discountPct > 0) {
      lineDisc = round2((itGross * discountPct) / 100);
    } else {
      lineDisc = round2(Number(it.discount_amount || 0));
    }

    const calc = calculateLineAmounts({
      unitPrice: it.unit_price,
      quantity: it.quantity,
      taxRate: it.tax_rate,
      discountAmount: lineDisc
    });

    updateItemStmt.run(calc.discount, calc.taxAmount, calc.total, it.id);

    subtotal += calc.subtotal;
    taxTotal += calc.taxAmount;
    lineDiscountsTotal += calc.discount;
  }

  const finalSubtotal = round2(subtotal);
  const finalDiscount = round2(lineDiscountsTotal);
  const finalTax = round2(taxTotal);
  const serviceCharge = (serviceChargePercent > 0) ? round2((finalSubtotal * serviceChargePercent) / 100) : 0;
  const total = round2(finalSubtotal + finalTax + serviceCharge);

  db.prepare(`
    UPDATE orders
    SET subtotal = ?, discount = ?, discount_amount = ?, tax = ?, service_charge = ?, total = ?, updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(finalSubtotal, discountPct, finalDiscount, finalTax, serviceCharge, total, orderId);

  return {
    subtotal: finalSubtotal,
    discount: discountPct,
    discountAmount: finalDiscount,
    tax: finalTax,
    serviceCharge,
    total
  };
}

module.exports = {
  HACIENDA_TAX_CODES,
  getTaxRateCode,
  round2,
  isValidCabys,
  calculateLineAmounts,
  recalculateOrderTotals
};
