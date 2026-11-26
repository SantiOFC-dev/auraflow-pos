"use strict";
const crypto = require("crypto");
const { promisify } = require("util");

const scryptAsync = promisify(crypto.scrypt);

// ----------------------------------------------------
// Hash de contraseñas y PINs: scrypt con sal aleatoria por usuario
// Formato almacenado: "scrypt$N$saltHex$hashHex"
// ----------------------------------------------------
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function scryptOptions(N) {
  return { N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM };
}

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(String(secret), salt, SCRYPT_KEYLEN, scryptOptions(SCRYPT_N));
  return `scrypt$${SCRYPT_N}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function hashSecretSync(secret) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(secret), salt, SCRYPT_KEYLEN, scryptOptions(SCRYPT_N));
  return `scrypt$${SCRYPT_N}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function legacySha256(secret) {
  return crypto.createHash("sha256").update(String(secret)).digest("hex");
}

function safeEqualHex(aHex, bHex) {
  const a = Buffer.from(String(aHex), "hex");
  const b = Buffer.from(String(bHex), "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verifica un secreto contra el hash almacenado.
 * Devuelve { ok, needsRehash }. needsRehash = true cuando el hash es el sha256 antiguo
 * (o parámetros scrypt viejos) y debe reemplazarse tras un login exitoso.
 */
async function verifySecret(secret, stored) {
  if (!stored || secret === undefined || secret === null) return { ok: false, needsRehash: false };
  const s = String(stored);
  if (s.startsWith("scrypt$")) {
    const parts = s.split("$");
    if (parts.length !== 4) return { ok: false, needsRehash: false };
    const N = Number(parts[1]);
    if (!Number.isInteger(N) || N < 1024 || N > 1048576) return { ok: false, needsRehash: false };
    const salt = Buffer.from(parts[2], "hex");
    const expected = Buffer.from(parts[3], "hex");
    const actual = await scryptAsync(String(secret), salt, expected.length, scryptOptions(N));
    const ok = expected.length > 0 && crypto.timingSafeEqual(actual, expected);
    return { ok, needsRehash: ok && N !== SCRYPT_N };
  }
  // Hash sha256 heredado (64 hex)
  if (/^[a-f0-9]{64}$/i.test(s)) {
    const ok = safeEqualHex(legacySha256(secret), s);
    return { ok, needsRehash: ok };
  }
  return { ok: false, needsRehash: false };
}

// ----------------------------------------------------
// Validaciones de PIN
// ----------------------------------------------------
const TRIVIAL_PINS = new Set(["1234", "12345", "123456", "4321", "654321", "0123", "012345"]);

function validatePin(pin, { label = "PIN" } = {}) {
  const p = String(pin ?? "");
  if (!/^\d{4,6}$/.test(p)) return `${label} debe tener de 4 a 6 dígitos numéricos`;
  if (TRIVIAL_PINS.has(p)) return `${label} demasiado predecible (no se permite 1234 ni secuencias)`;
  if (/^(\d)\1+$/.test(p)) return `${label} no puede ser un mismo dígito repetido`;
  return null;
}

function randomPin(len = 6) {
  let pin;
  do {
    pin = "";
    for (let i = 0; i < len; i++) pin += String(crypto.randomInt(0, 10));
  } while (validatePin(pin));
  return pin;
}

// ----------------------------------------------------
// Tokens de sesión: se entrega el token en claro al cliente y se guarda solo su sha256
// ----------------------------------------------------
function newSessionToken() {
  return `pos_${crypto.randomBytes(32).toString("base64url")}`;
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

// ----------------------------------------------------
// Rate limiter en memoria (ventana fija)
// ----------------------------------------------------
class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
    const t = setInterval(() => this.cleanup(), Math.min(windowMs, 60_000));
    t.unref?.();
  }
  entry(key) {
    const now = Date.now();
    let e = this.hits.get(key);
    if (!e || e.resetAt <= now) {
      e = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, e);
    }
    return e;
  }
  check(key) {
    const e = this.entry(key);
    const blocked = e.count >= this.max;
    return { blocked, retryAfterSec: Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000)) };
  }
  hit(key) {
    const e = this.entry(key);
    e.count += 1;
    return e.count;
  }
  reset(key) {
    this.hits.delete(key);
  }
  cleanup() {
    const now = Date.now();
    for (const [k, e] of this.hits) if (e.resetAt <= now) this.hits.delete(k);
  }
}

// ----------------------------------------------------
// HTML escaping
// ----------------------------------------------------
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;

module.exports = {
  hashSecret,
  hashSecretSync,
  verifySecret,
  legacySha256,
  validatePin,
  randomPin,
  newSessionToken,
  tokenDigest,
  RateLimiter,
  escapeHtml,
  HttpError,
  EMAIL_RE
};
