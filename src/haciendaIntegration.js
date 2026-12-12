"use strict";

// FASE 2.1: Zona horaria America/Costa_Rica
process.env.TZ = process.env.TZ || "America/Costa_Rica";

const qrcode = require("qrcode");
const { getTaxRateCode, isValidCabys, round2 } = require("./taxCalculator");

/**
 * Obtiene la fecha actual en la zona horaria oficial de Costa Rica
 */
function getCostaRicaDateParts() {
  const formatter = new Intl.DateTimeFormat("es-CR", {
    timeZone: "America/Costa_Rica",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });

  const parts = formatter.formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;

  return {
    day: map.day,
    month: map.month,
    yearFull: map.year,
    yearShort: String(map.year).slice(-2)
  };
}

/**
 * Genera la clave numérica de 50 dígitos oficial de Hacienda Costa Rica (v4.4)
 * Estructura:
 * - País: 506 (3)
 * - Día (2), Mes (2), Año (2)
 * - Cédula del emisor: 12 dígitos rellenados con ceros a la izquierda (12)
 * - Consecutivo: Sucursal (3) + Terminal (5) + TipoDoc (2) + Secuencia (10) = 20 dígitos
 * - Situación: 1 Normal, 2 Contingencia, 3 Sin Internet (1)
 * - Código de seguridad: 8 dígitos (8)
 * Total = 50 dígitos exactos
 */
function generateClaveCR({
  country = "506",
  day,
  month,
  year,
  idNumber,
  consecutive,
  docType = "04",
  branch = "001",
  terminal = "00001",
  situation = "1"
}) {
  const cr = getCostaRicaDateParts();
  const d = String(day || cr.day).padStart(2, "0");
  const m = String(month || cr.month).padStart(2, "0");
  const y = String(year || cr.yearShort).padStart(2, "0").slice(-2);

  const cleanId = String(idNumber || "3101889900").replace(/\D/g, "").padStart(12, "0");
  const consecSeqStr = String(consecutive || 1).padStart(10, "0");
  const fullConsecutive = `${branch.padStart(3, "0")}${terminal.padStart(5, "0")}${docType}${consecSeqStr}`;
  const situacion = String(situation || "1");
  const randomSecurityCode = String(Math.floor(10000000 + Math.random() * 90000000));
  const clave = `${country}${d}${m}${y}${cleanId}${fullConsecutive}${situacion}${randomSecurityCode}`;

  return { clave, fullConsecutive };
}

/**
 * Emite documento ante auraflow-facturador o modo local simulado
 */
async function emitirDocumentoHacienda({
  haciendaApiUrl = process.env.HACIENDA_API_URL || "http://localhost:3095",
  docType = "04", // 04 Tiquete, 01 Factura, 03 Nota de Crédito, 00 Ticket Interno
  customer = {},
  paymentMethod = "01",
  items = [],
  totals = {},
  businessConfig = {},
  consecutiveSeq = 1,
  branch = "001",
  terminal = "00001",
  reference = null // para Notas de Crédito (03)
}) {
  // Ticket Interno (00) - No tiene efectos fiscales
  if (docType === "00") {
    const consec = `TIK-${String(consecutiveSeq).padStart(8, "0")}`;
    const qrData = `TICKET INTERNO: ${consec} | TOTAL: ₡${totals.total} | ${businessConfig.business_name || 'Comercio'}`;
    const qrCodeDataUrl = await qrcode.toDataURL(qrData, { margin: 1, width: 160 });
    return {
      success: true,
      docType: "00",
      docTypeName: "Ticket de Caja Interno (No Fiscal)",
      consecutive: consec,
      clave: null,
      status: "local",
      qrCodeDataUrl,
      haciendaOnline: false,
      isFiscal: false
    };
  }

  // Validar CABYS para comprobantes electrónicos oficiales (01, 04, 03)
  if (docType === "01" || docType === "04") {
    for (const it of items) {
      const cabys = it.cabys_code || it.cabys;
      if (!isValidCabys(cabys)) {
        throw new Error(
          `El producto "${it.product_name}" no tiene un código CABYS válido de 13 dígitos numéricos requerido por Hacienda v4.4.`
        );
      }
    }
  }

  // Verificar si auraflow-facturador está disponible
  let facturadorAvailable = false;
  try {
    const healthRes = await fetch(`${haciendaApiUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (healthRes.ok) {
      facturadorAvailable = true;
    }
  } catch (err) {
    facturadorAvailable = false;
  }

  if (facturadorAvailable) {
    try {
      // Líneas de detalle con CABYS y descuento por línea
      const lines = items.map((it, idx) => ({
        line_number: idx + 1,
        code: it.barcode || it.sku || `PRD-${it.product_id}`,
        cabys: String(it.cabys_code || it.cabys || "8314100000000").replace(/\D/g, "").padEnd(13, "0").slice(0, 13),
        description: it.product_name,
        quantity: Number(it.quantity) || 1,
        unit: it.unit === "serv" ? "Sp" : it.unit === "kg" ? "Kg" : "Unid",
        unit_price: round2(it.unit_price),
        tax_rate_code: getTaxRateCode(it.tax_rate),
        tax_rate: Number(it.tax_rate) || 0,
        discount: round2(it.discount_amount || 0)
      }));

      // FASE 2.4: Agregar el 10% de servicio como línea de servicio sin IVA (o línea de otros cargos)
      if (totals.serviceCharge && Number(totals.serviceCharge) > 0) {
        lines.push({
          line_number: lines.length + 1,
          code: "SRV-LEY-10",
          cabys: "8314100000000",
          description: "10% Servicio de Restaurante (Ley)",
          quantity: 1,
          unit: "Sp",
          unit_price: round2(totals.serviceCharge),
          tax_rate_code: "01", // 0% con derecho a crédito / exento
          tax_rate: 0,
          discount: 0
        });
      }

      const payload = {
        doc_type: docType,
        payment_method: paymentMethod,
        currency: businessConfig.currency || "CRC",
        exchange_rate: 1.0,
        client_name: customer.name || "Cliente Contado",
        client_id_type: customer.id_type || "01",
        client_id_number: customer.id_number ? String(customer.id_number).replace(/\D/g, "") : "",
        client_email: customer.email || "",
        notes: "Emitido desde AuraFlow POS",
        lines
      };

      // Si es Nota de Crédito (03), adjuntar referencia al comprobante original
      if (docType === "03" && reference) {
        payload.ref_doc_type = reference.doc_type || "04";
        payload.ref_clave = reference.clave || "";
        payload.ref_date = reference.date || new Date().toISOString();
        payload.ref_code = reference.code || "01"; // 01: Anula documento de referencia
        payload.ref_reason = reference.reason || "Anulación solicitada por el comercio";
      }

      const headers = { "Content-Type": "application/json" };
      if (process.env.FACTURADOR_SERVICE_TOKEN) {
        headers["X-Service-Token"] = process.env.FACTURADOR_SERVICE_TOKEN;
      }

      const invRes = await fetch(`${haciendaApiUrl}/api/invoices`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000)
      });

      if (invRes.ok) {
        const invData = await invRes.json();
        const clave = invData.clave || invData.invoice?.clave;
        const consecutive = invData.consecutive || invData.invoice?.consecutive;
        const qrData = `https://atv.hacienda.go.cr/consultas/facturas?clave=${clave}`;
        const qrCodeDataUrl = await qrcode.toDataURL(qrData, { margin: 1, width: 160 });

        return {
          success: true,
          docType,
          docTypeName: docType === "01" ? "Factura Electrónica" : docType === "03" ? "Nota de Crédito Electrónica" : "Tiquete Electrónico",
          consecutive: consecutive || `${docType === "03" ? "NC" : "FE"}-${consecutiveSeq}`,
          clave,
          status: invData.status || "enviado",
          qrCodeDataUrl,
          haciendaOnline: true,
          invoiceId: invData.id || invData.invoice?.id,
          isFiscal: true
        };
      } else {
        // FASE 2.4: Si el facturador respondió NO-OK, NO guardar "enviado". Guardar "pendiente_reintento" o "error"
        const errBody = await invRes.text().catch(() => "");
        console.warn(`Facturador respondió status ${invRes.status}: ${errBody}`);
        const { clave, fullConsecutive } = generateClaveCR({
          idNumber: businessConfig.id_number || "3101889900",
          consecutive: consecutiveSeq,
          docType,
          branch,
          terminal
        });

        return {
          success: false,
          docType,
          docTypeName: docType === "01" ? "Factura Electrónica (Pendiente Reintento)" : "Tiquete Electrónico (Pendiente Reintento)",
          consecutive: fullConsecutive,
          clave,
          status: "pendiente_reintento",
          errorDetail: `Facturador HTTP ${invRes.status}: ${errBody.slice(0, 200)}`,
          qrCodeDataUrl: "",
          haciendaOnline: true,
          isFiscal: true
        };
      }
    } catch (err) {
      console.warn("Error de red conectando a facturador:", err.message);
      // FASE 2.4: En caso de error de conexión con el facturador activo, marcar pendiente_reintento
      const { clave, fullConsecutive } = generateClaveCR({
        idNumber: businessConfig.id_number || "3101889900",
        consecutive: consecutiveSeq,
        docType,
        branch,
        terminal
      });

      return {
        success: false,
        docType,
        docTypeName: docType === "01" ? "Factura Electrónica (Pendiente Reintento)" : "Tiquete Electrónico (Pendiente Reintento)",
        consecutive: fullConsecutive,
        clave,
        status: "pendiente_reintento",
        errorDetail: err.message,
        qrCodeDataUrl: "",
        haciendaOnline: false,
        isFiscal: true
      };
    }
  }

  // FASE 2.4: Modo local simulado (cuando facturador no está disponible)
  // No puede parecer oficial: status "local_simulado", sin QR a atv.hacienda.go.cr
  const { clave, fullConsecutive } = generateClaveCR({
    idNumber: businessConfig.id_number || "3101889900",
    consecutive: consecutiveSeq,
    docType,
    branch,
    terminal
  });

  // QR local que indica claramente que es simulación local
  const localQrText = `LOCAL SIMULADO | ${fullConsecutive} | TOTAL: ₡${totals.total} | NO VALIDO COMO COMPROBANTE ELECTRONICO`;
  const qrCodeDataUrl = await qrcode.toDataURL(localQrText, { margin: 1, width: 140 });

  return {
    success: true,
    docType,
    docTypeName: docType === "01" ? "Factura (Modo Local Simulado)" : docType === "03" ? "Nota de Crédito (Local Simulado)" : "Tiquete (Modo Local Simulado)",
    consecutive: fullConsecutive,
    clave,
    status: "local_simulado",
    qrCodeDataUrl,
    haciendaOnline: false,
    isFiscal: false
  };
}

module.exports = {
  emitirDocumentoHacienda,
  generateClaveCR,
  getCostaRicaDateParts
};
