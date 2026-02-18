#!/usr/bin/env bash
# Verify a deployed Schrodinger MCP server.
# Usage: bash scripts/verify-mcp.sh [API_KEY]
#
# If API_KEY is omitted, runs unauthenticated checks only.
# Resolves the service URL from gcloud automatically.
set -uo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

# Load .env
if [[ -f .env ]]; then
  set -a; source .env; set +a
fi

PROJECT="${GCP_PROJECT:?GCP_PROJECT not set}"
REGION="${GCS_LOCATION:-us-west1}"
SERVICE="schrodinger-mcp"
API_KEY="${1:-}"

PASS=0
FAIL=0

check() {
  local label="$1"
  local ok="$2"
  if [[ "$ok" == "true" ]]; then
    echo -e "  ${GREEN}PASS${NC}  $label"
    ((PASS++)) || true
  else
    echo -e "  ${RED}FAIL${NC}  $label"
    ((FAIL++)) || true
  fi
}

# Get HTTP status code from a curl response (no -f flag, handle status ourselves)
http_code() {
  curl -s -o /dev/null -w "%{http_code}" "$@" 2>/dev/null || echo "000"
}

# Get HTTP body
http_body() {
  curl -s "$@" 2>/dev/null || true
}

contains() {
  local haystack="$1"
  local needle="$2"
  [[ "$haystack" == *"$needle"* ]]
}

# Resolve service URL
echo "Resolving service URL for ${SERVICE} in ${REGION}..."
URL=$(gcloud run services describe "$SERVICE" \
  --project="$PROJECT" \
  --region="$REGION" \
  --format='value(status.url)' 2>/dev/null || true)

if [[ -z "$URL" ]]; then
  echo -e "${RED}Could not resolve service URL. Is ${SERVICE} deployed?${NC}"
  exit 1
fi

echo "Service URL: ${URL}"
echo ""

# ── Test 1: Health endpoint ──────────────────────────────
echo "--- Health ---"
HEALTH_CODE=$(http_code "${URL}/health")
HEALTH_BODY=$(http_body "${URL}/health")

check "/health returns 200" "$( [[ "$HEALTH_CODE" == "200" ]] && echo true || echo false )"
check "/health body has status=ok" "$( contains "$HEALTH_BODY" '"ok"' && echo true || echo false )"

# ── Test 2: 404 for unknown paths ────────────────────────
echo ""
echo "--- Routing ---"
NOT_FOUND_CODE=$(http_code "${URL}/nonexistent")
check "Unknown path returns 404" "$( [[ "$NOT_FOUND_CODE" == "404" ]] && echo true || echo false )"

# ── Test 3: Reject unauthenticated MCP requests ─────────
echo ""
echo "--- Auth ---"
NO_AUTH_CODE=$(http_code -X POST "${URL}/mcp" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}')
check "POST /mcp without key returns 401" "$( [[ "$NO_AUTH_CODE" == "401" ]] && echo true || echo false )"

BAD_KEY_CODE=$(http_code -X POST "${URL}/mcp" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk_fake_bad_key" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}')
check "POST /mcp with bad key returns 401" "$( [[ "$BAD_KEY_CODE" == "401" ]] && echo true || echo false )"

# ── Test 4: Authenticated MCP handshake ──────────────────
if [[ -n "$API_KEY" ]]; then
  echo ""
  echo "--- MCP Handshake ---"

  # Capture headers + body together
  TMPHEADERS=$(mktemp)
  INIT_BODY=$(curl -s -D "$TMPHEADERS" \
    -X POST "${URL}/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer ${API_KEY}" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify-mcp","version":"1.0.0"}}}' 2>/dev/null || true)
  INIT_HEADERS=$(cat "$TMPHEADERS" 2>/dev/null || true)
  rm -f "$TMPHEADERS"

  # Check HTTP status from first header line
  INIT_STATUS=$(echo "$INIT_HEADERS" | head -1 | tr -d '\r')
  check "MCP initialize returns 200" "$( contains "$INIT_STATUS" "200" && echo true || echo false )"

  # Check for session ID header
  SESSION_ID=$(echo "$INIT_HEADERS" | tr -d '\r' | grep -i '^mcp-session-id:' | head -1 | sed 's/^[^:]*: *//')
  check "Response includes mcp-session-id header" "$( [[ -n "$SESSION_ID" ]] && echo true || echo false )"

  # Check response contains server info
  check "Response contains server name" "$( contains "$INIT_BODY" "schrodinger" && echo true || echo false )"

  if [[ -n "$SESSION_ID" ]]; then
    echo ""
    echo "--- Tool Listing ---"

    TOOLS_BODY=$(curl -s \
      -X POST "${URL}/mcp" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -H "Authorization: Bearer ${API_KEY}" \
      -H "Mcp-Session-Id: ${SESSION_ID}" \
      -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' 2>/dev/null || true)

    check "tools/list returns response" "$( [[ -n "$TOOLS_BODY" ]] && echo true || echo false )"
    check "Has list_recordings tool" "$( contains "$TOOLS_BODY" "list_recordings" && echo true || echo false )"
    check "Has get_transcript tool" "$( contains "$TOOLS_BODY" "get_transcript" && echo true || echo false )"
    check "Has get_metadata tool" "$( contains "$TOOLS_BODY" "get_metadata" && echo true || echo false )"
    check "Has get_download_url tool" "$( contains "$TOOLS_BODY" "get_download_url" && echo true || echo false )"
    check "Has create_upload_url tool" "$( contains "$TOOLS_BODY" "create_upload_url" && echo true || echo false )"
    check "Has process_upload tool" "$( contains "$TOOLS_BODY" "process_upload" && echo true || echo false )"

    echo ""
    echo "--- Live Tool Call ---"

    LIST_BODY=$(curl -s \
      -X POST "${URL}/mcp" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -H "Authorization: Bearer ${API_KEY}" \
      -H "Mcp-Session-Id: ${SESSION_ID}" \
      -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":5}}}' 2>/dev/null || true)

    check "list_recordings executes" "$( [[ -n "$LIST_BODY" ]] && echo true || echo false )"
    check "list_recordings returns content" "$( contains "$LIST_BODY" "content" && echo true || echo false )"

    # Clean up session 1
    curl -s -X DELETE "${URL}/mcp" \
      -H "Authorization: Bearer ${API_KEY}" \
      -H "Mcp-Session-Id: ${SESSION_ID}" >/dev/null 2>&1 || true

    # ── Test: Second session on same instance (was the bug) ──
    echo ""
    echo "--- Multi-Session (regression test) ---"

    TMPHEADERS2=$(mktemp)
    INIT2_BODY=$(curl -s -D "$TMPHEADERS2" \
      -X POST "${URL}/mcp" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -H "Authorization: Bearer ${API_KEY}" \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify-mcp-s2","version":"1.0.0"}}}' 2>/dev/null || true)
    INIT2_HEADERS=$(cat "$TMPHEADERS2" 2>/dev/null || true)
    rm -f "$TMPHEADERS2"

    INIT2_STATUS=$(echo "$INIT2_HEADERS" | head -1 | tr -d '\r')
    SESSION2_ID=$(echo "$INIT2_HEADERS" | tr -d '\r' | grep -i '^mcp-session-id:' | head -1 | sed 's/^[^:]*: *//')

    check "2nd session initialize returns 200" "$( contains "$INIT2_STATUS" "200" && echo true || echo false )"
    check "2nd session gets unique session ID" "$( [[ -n "$SESSION2_ID" ]] && [[ "$SESSION2_ID" != "$SESSION_ID" ]] && echo true || echo false )"

    # Verify 2nd session can list tools
    if [[ -n "$SESSION2_ID" ]]; then
      TOOLS2_BODY=$(curl -s \
        -X POST "${URL}/mcp" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -H "Authorization: Bearer ${API_KEY}" \
        -H "Mcp-Session-Id: ${SESSION2_ID}" \
        -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' 2>/dev/null || true)

      check "2nd session tools/list works" "$( contains "$TOOLS2_BODY" "list_recordings" && echo true || echo false )"

      # Verify 2nd session can execute a tool
      LIST2_BODY=$(curl -s \
        -X POST "${URL}/mcp" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -H "Authorization: Bearer ${API_KEY}" \
        -H "Mcp-Session-Id: ${SESSION2_ID}" \
        -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":3}}}' 2>/dev/null || true)

      check "2nd session list_recordings executes" "$( contains "$LIST2_BODY" "content" && echo true || echo false )"

      # Clean up session 2
      curl -s -X DELETE "${URL}/mcp" \
        -H "Authorization: Bearer ${API_KEY}" \
        -H "Mcp-Session-Id: ${SESSION2_ID}" >/dev/null 2>&1 || true
    fi
  fi
else
  echo ""
  echo -e "${YELLOW}Skipping authenticated tests (no API_KEY provided).${NC}"
  echo "Run with: bash scripts/verify-mcp.sh sk_myco_YOUR_KEY"
fi

# ── Summary ──────────────────────────────────────────────
echo ""
echo "==============================="
echo -e "  ${GREEN}PASS: ${PASS}${NC}   ${RED}FAIL: ${FAIL}${NC}"
echo "==============================="

if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
