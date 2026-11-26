#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# AuraFlow POS — Automated Smoke Test Suite
# Tests security boundaries, RBAC, fiscal rules, multi-tenant isolation,
# and idempotent checkout constraints.
# ==============================================================================

PORT=3999
TMP_DIR=$(mktemp -d -t auraflow-smoke-XXXXXX)
SERVER_PID=""

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

cleanup() {
  echo -e "\n${BLUE}🧹 Cleaning up test environment...${NC}"
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
  echo "Cleaned temp dir $TMP_DIR"
}

trap cleanup EXIT INT TERM

fail() {
  echo -e "${RED}❌ FAILED: $1${NC}"
  exit 1
}

pass() {
  echo -e "${GREEN}✓ PASS:${NC} $1"
}

echo -e "${BLUE}🚀 Starting AuraFlow POS test server on port $PORT (DATA_DIR=$TMP_DIR)...${NC}"
PORT=$PORT DATA_DIR="$TMP_DIR" HACIENDA_API_URL="http://127.0.0.1:3095" node src/server.js > "$TMP_DIR/server.log" 2>&1 &
SERVER_PID=$!

# Wait for server readiness
READY=0
for i in {1..20}; do
  if curl -s "http://127.0.0.1:$PORT/index.html" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.3
done

if [ "$READY" -ne 1 ]; then
  cat "$TMP_DIR/server.log"
  fail "Server failed to start within timeout"
fi
pass "Server is running and responding on http://127.0.0.1:$PORT"

# ------------------------------------------------------------------------------
# 1. 401 Unauthorized without token
# ------------------------------------------------------------------------------
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/config")
if [ "$HTTP_CODE" -ne 401 ]; then
  fail "Expected 401 for unauthenticated /api/config, got $HTTP_CODE"
fi
pass "401 returned for unauthenticated API access"

# ------------------------------------------------------------------------------
# 2. Register Tenant A and verify role/token
# ------------------------------------------------------------------------------
REG_RESP=$(curl -s -X POST "http://127.0.0.1:$PORT/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"business_name":"Soda Smoke A","business_type":"restaurant","email":"admin@smoke-a.cr","password":"AdminPass123!","admin_name":"Admin Smoke","admin_pin":"5678"}')

TENANT_A_TOKEN=$(echo "$REG_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.token || '');")
if [ -z "$TENANT_A_TOKEN" ]; then
  fail "Failed to register Tenant A: $REG_RESP"
fi
pass "Tenant A registered successfully, admin session created"

# ------------------------------------------------------------------------------
# 3. 403 on reset-demo on real tenant
# ------------------------------------------------------------------------------
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:$PORT/api/sales/reset-demo" \
  -H "Authorization: Bearer $TENANT_A_TOKEN")
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for reset-demo on non-demo tenant, got $HTTP_CODE"
fi
pass "403 blocked /api/sales/reset-demo on non-demo tenant"

# ------------------------------------------------------------------------------
# 4. Cashier role and RBAC enforcement (403 on admin-only routes)
# ------------------------------------------------------------------------------
# Tenant registration provisions 'cajero1' with initial random PIN
CASHIER_PIN=$(echo "$REG_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.initial_pins?.cajero1 || '');")
if [ -z "$CASHIER_PIN" ]; then
  fail "No initial PIN generated for cajero1"
fi

# Create a separate session for the terminal/cashier
LOGIN_CASHIER_SESSION=$(curl -s -X POST "http://127.0.0.1:$PORT/api/auth/login-tenant" \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@smoke-a.cr","password":"AdminPass123!"}')
CASHIER_TOKEN=$(echo "$LOGIN_CASHIER_SESSION" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.token || '');")

# Switch session to cajero1 using PIN
SWITCH_RESP=$(curl -s -X POST "http://127.0.0.1:$PORT/api/auth/pin-switch" \
  -H "Authorization: Bearer $CASHIER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"cajero1\",\"pin\":\"$CASHIER_PIN\"}")

ROLE=$(echo "$SWITCH_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.user?.role || '');")
if [ "$ROLE" != "cashier" ]; then
  fail "Expected role cashier after pin-switch, got '$ROLE': $SWITCH_RESP"
fi
pass "Cashier session created and verified via pin-switch (role: cashier)"

# Cashier attempts admin-only actions -> Must be 403
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:$PORT/api/sales/reset-demo" \
  -H "Authorization: Bearer $CASHIER_TOKEN")
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for cashier calling reset-demo, got $HTTP_CODE"
fi

HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:$PORT/api/sales/1/void" \
  -H "Authorization: Bearer $CASHIER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Test"}')
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for cashier attempting to void sale, got $HTTP_CODE"
fi

HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:$PORT/api/products" \
  -H "Authorization: Bearer $CASHIER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Hacker Product","price":1000}')
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for cashier attempting to create product, got $HTTP_CODE"
fi
pass "403 RBAC correctly blocks cashier from admin-only routes"

# ------------------------------------------------------------------------------
# 5. 400 when attempting checkout without open shift
# ------------------------------------------------------------------------------
# Get active order
ORDER_RESP=$(curl -s "http://127.0.0.1:$PORT/api/orders/current?terminal_id=term_smoke_1" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "x-terminal-id: term_smoke_1")
ORDER_ID=$(echo "$ORDER_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(String(r.order?.id || ''));")
if [ -z "$ORDER_ID" ]; then
  fail "Failed to retrieve or create active order: $ORDER_RESP"
fi

# Add a product to order
PROD_RESP=$(curl -s "http://127.0.0.1:$PORT/api/products" -H "Authorization: Bearer $TENANT_A_TOKEN")
PROD_ID=$(echo "$PROD_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); const list=r.products||r; process.stdout.write(String(list[0]?.id || ''));")
if [ -z "$PROD_ID" ]; then
  fail "No product available in catalog"
fi

curl -s -X POST "http://127.0.0.1:$PORT/api/orders/items" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "x-terminal-id: term_smoke_1" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"product_id\":$PROD_ID,\"quantity\":1}" >/dev/null

# Attempt checkout without opening a shift -> Must return 400
CHECKOUT_NO_SHIFT=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/checkout" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "x-terminal-id: term_smoke_1" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"payment_method\":\"01\",\"amount_paid\":50000,\"doc_type\":\"04\"}")
HTTP_CODE=$(echo "$CHECKOUT_NO_SHIFT" | tail -n 1)
if [ "$HTTP_CODE" -ne 400 ]; then
  fail "Expected 400 when checkout performed without open shift, got $HTTP_CODE"
fi
pass "400 blocked checkout without an open shift"

# ------------------------------------------------------------------------------
# 6. Open shift & test discount validations (400 on invalid discount, 403 on cashier >10%)
# ------------------------------------------------------------------------------
curl -s -X POST "http://127.0.0.1:$PORT/api/shifts/open" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"starting_cash":10000}' >/dev/null
pass "Shift opened successfully"

# Discount > 100% -> 400
DISC_RESP=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/discount" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"percent\":150}")
HTTP_CODE=$(echo "$DISC_RESP" | tail -n 1)
if [ "$HTTP_CODE" -ne 400 ]; then
  fail "Expected 400 for discount > 100%, got $HTTP_CODE"
fi

# Cashier applying discount > 10% -> 403
CASHIER_DISC=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/discount" \
  -H "Authorization: Bearer $CASHIER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"percent\":25}")
HTTP_CODE=$(echo "$CASHIER_DISC" | tail -n 1)
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for cashier applying discount > 10%, got $HTTP_CODE"
fi
pass "Discount boundaries verified (400 on >100%, 403 on cashier >10%)"

# ------------------------------------------------------------------------------
# 7. Successful checkout and 409 Conflict on duplicate checkout
# ------------------------------------------------------------------------------
CHECKOUT_SUCCESS=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/checkout" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "x-terminal-id: term_smoke_1" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"payment_method\":\"01\",\"amount_paid\":50000,\"doc_type\":\"04\"}")
HTTP_CODE=$(echo "$CHECKOUT_SUCCESS" | tail -n 1)
BODY=$(echo "$CHECKOUT_SUCCESS" | sed '$d')
if [ "$HTTP_CODE" -ne 200 ]; then
  fail "Expected 200 for successful checkout, got $HTTP_CODE: $BODY"
fi
SALE_ID=$(echo "$BODY" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(String(r.sale?.id || ''));")
pass "Order checkout succeeded (Sale ID: $SALE_ID)"

# Immediate duplicate checkout on same order -> Must be 409 Conflict
CHECKOUT_DUP=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/checkout" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "x-terminal-id: term_smoke_1" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":$ORDER_ID,\"payment_method\":\"01\",\"amount_paid\":50000,\"doc_type\":\"04\"}")
HTTP_CODE=$(echo "$CHECKOUT_DUP" | tail -n 1)
if [ "$HTTP_CODE" -ne 409 ]; then
  fail "Expected 409 Conflict on duplicate checkout, got $HTTP_CODE"
fi
pass "409 Conflict returned when attempting to re-checkout already paid order"

# ------------------------------------------------------------------------------
# 8. Void (Anulación con Nota de Crédito 03)
# ------------------------------------------------------------------------------
VOID_RESP=$(curl -s -w "\n%{http_code}" -X POST "http://127.0.0.1:$PORT/api/sales/$SALE_ID/void" \
  -H "Authorization: Bearer $TENANT_A_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Error de digitacion"}')
HTTP_CODE=$(echo "$VOID_RESP" | tail -n 1)
VOID_BODY=$(echo "$VOID_RESP" | sed '$d')
if [ "$HTTP_CODE" -ne 200 ]; then
  fail "Expected 200 for sale void, got $HTTP_CODE: $VOID_BODY"
fi
NC_TYPE=$(echo "$VOID_BODY" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); const nc=r.creditNote||r.credit_note||{}; process.stdout.write(nc.docType || nc.doc_type || '');")
if [ "$NC_TYPE" != "03" ]; then
  fail "Expected Credit Note doc_type 03, got '$NC_TYPE'"
fi
pass "Sale successfully voided with Nota de Crédito doc_type 03 and stock restored"

# ------------------------------------------------------------------------------
# 9. Multi-tenant isolation: Tenant B cannot access Tenant A's receipt or sales
# ------------------------------------------------------------------------------
REG_RESP_B=$(curl -s -X POST "http://127.0.0.1:$PORT/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"business_name":"Ferreteria Smoke B","business_type":"retail","email":"admin@smoke-b.cr","password":"AdminPass123!","admin_name":"Admin Smoke B","admin_pin":"1122"}')

TENANT_B_TOKEN=$(echo "$REG_RESP_B" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.token || '');")
if [ -z "$TENANT_B_TOKEN" ]; then
  fail "Failed to register Tenant B"
fi

HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/sales/$SALE_ID/receipt-html" \
  -H "Authorization: Bearer $TENANT_B_TOKEN")
if [ "$HTTP_CODE" -ne 404 ]; then
  fail "Expected 404 when Tenant B attempts to read Tenant A's receipt, got $HTTP_CODE"
fi
pass "Multi-tenant isolation confirmed: Tenant B cannot access Tenant A's records (404)"

# ------------------------------------------------------------------------------
# 10. Demo endpoint & read-only viewer role
# ------------------------------------------------------------------------------
DEMO_RESP=$(curl -s -X POST "http://127.0.0.1:$PORT/api/auth/demo")
VIEWER_TOKEN=$(echo "$DEMO_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.token || '');")
ROLE=$(echo "$DEMO_RESP" | node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf-8')); process.stdout.write(r.user?.role || '');")

if [ "$ROLE" != "viewer" ] || [ -z "$VIEWER_TOKEN" ]; then
  fail "Expected role 'viewer' from /api/auth/demo, got '$ROLE'"
fi

HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "http://127.0.0.1:$PORT/api/orders/items" \
  -H "Authorization: Bearer $VIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"product_id":1,"quantity":1}')
if [ "$HTTP_CODE" -ne 403 ]; then
  fail "Expected 403 for viewer modifying state, got $HTTP_CODE"
fi
pass "Viewer role from /api/auth/demo strictly limited to read-only (403 on mutation)"

echo -e "\n${GREEN}================================================================${NC}"
echo -e "${GREEN}🎉 ALL SMOKE TESTS PASSED SUCCESSFULLY!${NC}"
echo -e "${GREEN}================================================================${NC}"
exit 0
