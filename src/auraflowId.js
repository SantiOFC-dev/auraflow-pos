"use strict";

const IDENTITY_URL = process.env.AURAFLOW_IDENTITY_URL || "http://127.0.0.1:8000/api/sso/me";

function getCookieToken(req) {
  for (const item of String(req.headers.cookie || "").split(";")) {
    const [name, ...parts] = item.trim().split("=");
    if (name === "af_token") {
      try { return decodeURIComponent(parts.join("=")); } catch { return parts.join("="); }
    }
  }
  return "";
}

function requestToken(req, cookieOnly = false) {
  if (!cookieOnly) {
    const auth = String(req.headers.authorization || "");
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  }
  return getCookieToken(req);
}

async function verifyAuraFlowIdentity(req, cookieOnly = false) {
  const token = requestToken(req, cookieOnly);
  if (!token) return { ok: false, status: 401 };
  try {
    const response = await fetch(IDENTITY_URL, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) return { ok: false, status: response.status === 403 ? 403 : 401 };
    const identity = await response.json();
    if (!identity?.id || !identity?.email || !["ACTIVE", "TRIAL"].includes(identity.status)) return { ok: false, status: 403 };
    return { ok: true, token, identity };
  } catch {
    return { ok: false, status: 503 };
  }
}

module.exports = { requestToken, getCookieToken, verifyAuraFlowIdentity };
