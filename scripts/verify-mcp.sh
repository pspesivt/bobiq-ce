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

# Helper: send MCP JSON-RPC request, return body
mcp_post() {
  local session="$1"
  local data="$2"
  local headers=(-X POST "${URL}/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer ${API_KEY}")
  if [[ -n "$session" ]]; then
    headers+=(-H "Mcp-Session-Id: ${session}")
  fi
  curl -s "${headers[@]}" -d "$data" 2>/dev/null || true
}

# Helper: send MCP initialize, set SESSION_ID and INIT_BODY
mcp_initialize() {
  local client_name="${1:-verify-mcp}"
  local tmpheaders
  tmpheaders=$(mktemp)
  INIT_BODY=$(curl -s -D "$tmpheaders" \
    -X POST "${URL}/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer ${API_KEY}" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{},\"clientInfo\":{\"name\":\"${client_name}\",\"version\":\"1.0.0\"}}}" 2>/dev/null || true)
  INIT_HEADERS=$(cat "$tmpheaders" 2>/dev/null || true)
  rm -f "$tmpheaders"
  INIT_STATUS=$(echo "$INIT_HEADERS" | head -1 | tr -d '\r')
  SESSION_ID=$(echo "$INIT_HEADERS" | tr -d '\r' | grep -i '^mcp-session-id:' | head -1 | sed 's/^[^:]*: *//')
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

# ── 1. Health endpoint ──────────────────────────────────
echo "--- Health ---"
HEALTH_CODE=$(http_code "${URL}/health")
HEALTH_BODY=$(http_body "${URL}/health")

check "/health returns 200" "$( [[ "$HEALTH_CODE" == "200" ]] && echo true || echo false )"
check "/health body has status=ok" "$( contains "$HEALTH_BODY" '"ok"' && echo true || echo false )"
check "/health body has mode=http" "$( contains "$HEALTH_BODY" '"http"' && echo true || echo false )"
check "/health body has sessions count" "$( contains "$HEALTH_BODY" '"sessions"' && echo true || echo false )"

# ── 2. Routing ──────────────────────────────────────────
echo ""
echo "--- Routing ---"
NOT_FOUND_CODE=$(http_code "${URL}/nonexistent")
check "Unknown path returns 404" "$( [[ "$NOT_FOUND_CODE" == "404" ]] && echo true || echo false )"

# /health with POST should still work (it's a GET handler, but Node http server handles all methods)
HEALTH_POST_CODE=$(http_code -X POST "${URL}/health")
check "POST /health returns 200" "$( [[ "$HEALTH_POST_CODE" == "200" ]] && echo true || echo false )"

# ── 3. Auth (unauthenticated) ───────────────────────────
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

# Auth also required for GET, DELETE
GET_NO_AUTH=$(http_code "${URL}/mcp" -H "Accept: text/event-stream")
check "GET /mcp without key returns 401" "$( [[ "$GET_NO_AUTH" == "401" ]] && echo true || echo false )"

DELETE_NO_AUTH=$(http_code -X DELETE "${URL}/mcp")
check "DELETE /mcp without key returns 401" "$( [[ "$DELETE_NO_AUTH" == "401" ]] && echo true || echo false )"

# ── 3b. URL Token Auth ────────────────────────────────────
if [[ -n "$API_KEY" ]]; then
  echo ""
  echo "--- URL Token Auth ---"

  # ?token= with valid key returns 200 on initialize
  URL_TOKEN_INIT_CODE=$(http_code -X POST "${URL}/mcp?token=${API_KEY}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify-url-token","version":"1.0.0"}}}')
  check "POST /mcp?token=VALID returns 200" "$( [[ "$URL_TOKEN_INIT_CODE" == "200" ]] && echo true || echo false )"

  # ?token= with bad key returns 401
  URL_BAD_TOKEN_CODE=$(http_code -X POST "${URL}/mcp?token=sk_fake_bogus_key" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify-url-token","version":"1.0.0"}}}')
  check "POST /mcp?token=BOGUS returns 401" "$( [[ "$URL_BAD_TOKEN_CODE" == "401" ]] && echo true || echo false )"

  # Full MCP handshake via ?token= + tool call
  tmpheaders_url=$(mktemp)
  URL_TOKEN_INIT_BODY=$(curl -s -D "$tmpheaders_url" \
    -X POST "${URL}/mcp?token=${API_KEY}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"verify-url-token-session","version":"1.0.0"}}}' 2>/dev/null || true)
  URL_TOKEN_HEADERS=$(cat "$tmpheaders_url" 2>/dev/null || true)
  rm -f "$tmpheaders_url"
  URL_TOKEN_SESSION=$(echo "$URL_TOKEN_HEADERS" | tr -d '\r' | grep -i '^mcp-session-id:' | head -1 | sed 's/^[^:]*: *//')

  check "URL token initialize returns session ID" "$( [[ -n "$URL_TOKEN_SESSION" ]] && echo true || echo false )"
  check "URL token initialize returns server info" "$( contains "$URL_TOKEN_INIT_BODY" "schrodinger" && echo true || echo false )"

  if [[ -n "$URL_TOKEN_SESSION" ]]; then
    # Tool call via URL-token session (use ?token= for ongoing requests too)
    URL_TOKEN_PROTOCOLS=$(curl -s -X POST "${URL}/mcp?token=${API_KEY}" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -H "Mcp-Session-Id: ${URL_TOKEN_SESSION}" \
      -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_protocols","arguments":{}}}' 2>/dev/null || true)
    check "URL token session: list_protocols returns content" "$( contains "$URL_TOKEN_PROTOCOLS" "content" && echo true || echo false )"
    check "URL token session: list_protocols has distilled" "$( contains "$URL_TOKEN_PROTOCOLS" "distilled" && echo true || echo false )"

    # Clean up URL token session
    curl -s -X DELETE "${URL}/mcp?token=${API_KEY}" \
      -H "Mcp-Session-Id: ${URL_TOKEN_SESSION}" >/dev/null 2>&1 || true
  fi
fi

# ── 4. HTTP method enforcement ──────────────────────────
echo ""
echo "--- HTTP Methods ---"
PUT_CODE=$(http_code -X PUT "${URL}/mcp" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${API_KEY:-sk_fake}" \
  -d '{}')
check "PUT /mcp returns 405" "$( [[ "$PUT_CODE" == "405" ]] && echo true || echo false )"

PATCH_CODE=$(http_code -X PATCH "${URL}/mcp" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${API_KEY:-sk_fake}" \
  -d '{}')
check "PATCH /mcp returns 405" "$( [[ "$PATCH_CODE" == "405" ]] && echo true || echo false )"

# ── 5. Malformed JSON handling ──────────────────────────
if [[ -n "$API_KEY" ]]; then
  echo ""
  echo "--- Error Handling ---"

  # Malformed JSON -> 400 with parse error
  MALFORMED_BODY=$(http_body -X POST "${URL}/mcp" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer ${API_KEY}" \
    -d '{not valid json}')
  MALFORMED_CODE=$(http_code -X POST "${URL}/mcp" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer ${API_KEY}" \
    -d '{not valid json}')
  check "Malformed JSON returns 400" "$( [[ "$MALFORMED_CODE" == "400" ]] && echo true || echo false )"
  check "Malformed JSON body has parse error" "$( contains "$MALFORMED_BODY" "Parse error" && echo true || echo false )"

  # GET /mcp without session -> 400
  GET_NO_SESSION=$(http_code "${URL}/mcp" \
    -H "Accept: text/event-stream" \
    -H "Authorization: Bearer ${API_KEY}")
  check "GET /mcp without session returns 400" "$( [[ "$GET_NO_SESSION" == "400" ]] && echo true || echo false )"

  # DELETE /mcp without session -> 400
  DELETE_NO_SESSION=$(http_code -X DELETE "${URL}/mcp" \
    -H "Authorization: Bearer ${API_KEY}")
  check "DELETE /mcp without session returns 400" "$( [[ "$DELETE_NO_SESSION" == "400" ]] && echo true || echo false )"

  # GET /mcp with fake session -> 404 (stale session, client should re-init)
  GET_FAKE_SESSION=$(http_code "${URL}/mcp" \
    -H "Accept: text/event-stream" \
    -H "Authorization: Bearer ${API_KEY}" \
    -H "Mcp-Session-Id: fake-session-id-that-does-not-exist")
  check "GET /mcp with unknown session returns 404" "$( [[ "$GET_FAKE_SESSION" == "404" ]] && echo true || echo false )"

  # DELETE /mcp with fake session -> 400
  DELETE_FAKE_SESSION=$(http_code -X DELETE "${URL}/mcp" \
    -H "Authorization: Bearer ${API_KEY}" \
    -H "Mcp-Session-Id: fake-session-id-that-does-not-exist")
  check "DELETE /mcp with unknown session returns 400" "$( [[ "$DELETE_FAKE_SESSION" == "400" ]] && echo true || echo false )"
fi

# ── 6. Authenticated MCP handshake ─────────────────────
if [[ -n "$API_KEY" ]]; then
  echo ""
  echo "--- MCP Handshake ---"

  mcp_initialize "verify-mcp-main"

  check "MCP initialize returns 200" "$( contains "$INIT_STATUS" "200" && echo true || echo false )"
  check "Response includes mcp-session-id header" "$( [[ -n "$SESSION_ID" ]] && echo true || echo false )"
  check "Response contains server name" "$( contains "$INIT_BODY" "schrodinger" && echo true || echo false )"
  check "Response contains protocolVersion" "$( contains "$INIT_BODY" "protocolVersion" && echo true || echo false )"
  check "Response contains capabilities" "$( contains "$INIT_BODY" "capabilities" && echo true || echo false )"

  MAIN_SESSION="$SESSION_ID"

  if [[ -n "$MAIN_SESSION" ]]; then
    # ── 7. Tool Listing ───────────────────────────────────
    echo ""
    echo "--- Tool Listing ---"

    TOOLS_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')

    check "tools/list returns response" "$( [[ -n "$TOOLS_BODY" ]] && echo true || echo false )"

    # All 13 tools must be present
    check "Has list_recordings tool" "$( contains "$TOOLS_BODY" "list_recordings" && echo true || echo false )"
    check "Has get_transcript tool" "$( contains "$TOOLS_BODY" "get_transcript" && echo true || echo false )"
    check "Has get_metadata tool" "$( contains "$TOOLS_BODY" "get_metadata" && echo true || echo false )"
    check "Has get_download_url tool" "$( contains "$TOOLS_BODY" "get_download_url" && echo true || echo false )"
    check "Has create_upload_url tool" "$( contains "$TOOLS_BODY" "create_upload_url" && echo true || echo false )"
    check "Has process_upload tool" "$( contains "$TOOLS_BODY" "process_upload" && echo true || echo false )"
    check "Has generate_notes tool" "$( contains "$TOOLS_BODY" "generate_notes" && echo true || echo false )"
    check "Has list_knowledge_base tool" "$( contains "$TOOLS_BODY" "list_knowledge_base" && echo true || echo false )"
    check "Has add_knowledge_base_doc tool" "$( contains "$TOOLS_BODY" "add_knowledge_base_doc" && echo true || echo false )"
    check "Has remove_knowledge_base_doc tool" "$( contains "$TOOLS_BODY" "remove_knowledge_base_doc" && echo true || echo false )"
    check "Has import_recording tool" "$( contains "$TOOLS_BODY" "import_recording" && echo true || echo false )"
    check "Has list_protocols tool" "$( contains "$TOOLS_BODY" "list_protocols" && echo true || echo false )"
    check "Has ask tool" "$( contains "$TOOLS_BODY" '"ask"' && echo true || echo false )"
    check "Has list_conversations tool" "$( contains "$TOOLS_BODY" "list_conversations" && echo true || echo false )"
    check "Has get_conversation tool" "$( contains "$TOOLS_BODY" "get_conversation" && echo true || echo false )"
    check "Has update_bot_image tool" "$( contains "$TOOLS_BODY" "update_bot_image" && echo true || echo false )"
    check "Has get_knowledge_base_doc tool" "$( contains "$TOOLS_BODY" "get_knowledge_base_doc" && echo true || echo false )"
    check "Has ingest_knowledge_base tool" "$( contains "$TOOLS_BODY" "ingest_knowledge_base" && echo true || echo false )"

    # Count tools (each tool has a "name" field in the tools array)
    TOOL_COUNT=$(echo "$TOOLS_BODY" | python3 -c "
import sys, json
try:
    raw = sys.stdin.read()
    for line in raw.splitlines():
        if line.startswith('data: '):
            raw = line[6:]
            break
    data = json.loads(raw)
    tools = data.get('result', {}).get('tools', [])
    print(len(tools))
except:
    print(0)
" 2>/dev/null || echo "0")
    check "Total tool count is 18" "$( [[ "$TOOL_COUNT" == "18" ]] && echo true || echo false )"

    # ── 8. Live Tool Calls ────────────────────────────────
    echo ""
    echo "--- Live Tool Calls ---"

    # list_recordings
    LIST_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":5}}}')
    check "list_recordings executes" "$( [[ -n "$LIST_BODY" ]] && echo true || echo false )"
    check "list_recordings returns content" "$( contains "$LIST_BODY" "content" && echo true || echo false )"

    # list_knowledge_base (read-only, safe to call)
    KB_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_knowledge_base","arguments":{}}}')
    check "list_knowledge_base executes" "$( [[ -n "$KB_BODY" ]] && echo true || echo false )"
    check "list_knowledge_base returns content" "$( contains "$KB_BODY" "content" && echo true || echo false )"

    # list_recordings with date filter
    LIST_DATE_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"list_recordings","arguments":{"date":"2026","limit":3}}}')
    check "list_recordings with date filter returns content" "$( contains "$LIST_DATE_BODY" "content" && echo true || echo false )"

    # list_protocols
    PROTOCOLS_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"list_protocols","arguments":{}}}')
    check "list_protocols executes" "$( [[ -n "$PROTOCOLS_BODY" ]] && echo true || echo false )"
    check "list_protocols returns content" "$( contains "$PROTOCOLS_BODY" "content" && echo true || echo false )"
    check "list_protocols has distilled" "$( contains "$PROTOCOLS_BODY" "distilled" && echo true || echo false )"
    check "list_protocols has detailed-notes" "$( contains "$PROTOCOLS_BODY" "detailed-notes" && echo true || echo false )"
    check "list_protocols has executive-summary" "$( contains "$PROTOCOLS_BODY" "executive-summary" && echo true || echo false )"

    # ── 9. Tool Call Error Handling ───────────────────────
    echo ""
    echo "--- Tool Error Handling ---"

    # Invalid recording path format
    BAD_PATH_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_transcript","arguments":{"recording_path":"not-a-valid-path"}}}')
    check "get_transcript with bad path returns error" "$( contains "$BAD_PATH_BODY" "error" || contains "$BAD_PATH_BODY" "Invalid" && echo true || echo false )"

    # Non-existent recording (valid format, no data)
    MISSING_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"get_transcript","arguments":{"recording_path":"1999/01/01/000000-nonexistent"}}}')
    check "get_transcript for missing recording returns graceful response" "$( contains "$MISSING_BODY" "content" && echo true || echo false )"

    # Unknown tool name
    UNKNOWN_TOOL_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"nonexistent_tool","arguments":{}}}')
    check "Unknown tool name returns error" "$( contains "$UNKNOWN_TOOL_BODY" "error" && echo true || echo false )"

    # Unsupported file type in get_download_url
    BAD_FILE_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"get_download_url","arguments":{"recording_path":"1999/01/01/000000-nonexistent","filename":"video.mp4"}}}')
    check "get_download_url for missing file returns graceful response" "$( contains "$BAD_FILE_BODY" "content" && echo true || echo false )"

    # generate_notes with non-existent recording (should return error about missing transcript)
    NOTES_MISSING_BODY=$(mcp_post "$MAIN_SESSION" \
      '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"generate_notes","arguments":{"recording_path":"1999/01/01/000000-nonexistent","protocol":"distilled"}}}')
    check "generate_notes for missing recording returns transcript error" "$(
      contains "$NOTES_MISSING_BODY" "transcript" || contains "$NOTES_MISSING_BODY" "error" && echo true || echo false
    )"

    # ── 10. Session Cleanup ───────────────────────────────
    echo ""
    echo "--- Session Cleanup ---"

    # DELETE the main session
    DELETE_CODE=$(http_code -X DELETE "${URL}/mcp" \
      -H "Authorization: Bearer ${API_KEY}" \
      -H "Mcp-Session-Id: ${MAIN_SESSION}")
    check "DELETE session returns 200" "$( [[ "$DELETE_CODE" == "200" ]] && echo true || echo false )"

    # Attempt to use deleted session -> auto-recovery should kick in
    DEAD_SESSION_BODY=$(mcp_post "${MAIN_SESSION}" \
      '{"jsonrpc":"2.0","id":99,"method":"tools/list","params":{}}')
    # Auto-recovery: server creates a new session with the same ID and processes
    # the request transparently. The client never sees the session was lost.
    check "Deleted session auto-recovers and lists tools" "$(
      contains "$DEAD_SESSION_BODY" "list_recordings" && echo true || echo false
    )"

    # Clean up the auto-recovered session
    curl -s -X DELETE "${URL}/mcp" \
      -H "Authorization: Bearer ${API_KEY}" \
      -H "Mcp-Session-Id: ${MAIN_SESSION}" >/dev/null 2>&1 || true

    # ── 11. Multi-Session (regression test) ───────────────
    echo ""
    echo "--- Multi-Session (regression test) ---"

    # Session A
    mcp_initialize "verify-mcp-A"
    SESSION_A="$SESSION_ID"
    check "Session A initialize returns 200" "$( contains "$INIT_STATUS" "200" && echo true || echo false )"
    check "Session A gets session ID" "$( [[ -n "$SESSION_A" ]] && echo true || echo false )"

    # Session B
    mcp_initialize "verify-mcp-B"
    SESSION_B="$SESSION_ID"
    check "Session B initialize returns 200" "$( contains "$INIT_STATUS" "200" && echo true || echo false )"
    check "Session B gets unique session ID" "$( [[ -n "$SESSION_B" ]] && [[ "$SESSION_B" != "$SESSION_A" ]] && echo true || echo false )"

    if [[ -n "$SESSION_A" ]] && [[ -n "$SESSION_B" ]]; then
      # Both sessions can list tools independently
      TOOLS_A=$(mcp_post "$SESSION_A" \
        '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
      check "Session A tools/list works" "$( contains "$TOOLS_A" "list_recordings" && echo true || echo false )"

      TOOLS_B=$(mcp_post "$SESSION_B" \
        '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
      check "Session B tools/list works" "$( contains "$TOOLS_B" "list_recordings" && echo true || echo false )"

      # Both sessions can execute tools independently
      LIST_A=$(mcp_post "$SESSION_A" \
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":3}}}')
      check "Session A list_recordings executes" "$( contains "$LIST_A" "content" && echo true || echo false )"

      LIST_B=$(mcp_post "$SESSION_B" \
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":3}}}')
      check "Session B list_recordings executes" "$( contains "$LIST_B" "content" && echo true || echo false )"

      # Kill session A, verify session B still works
      curl -s -X DELETE "${URL}/mcp" \
        -H "Authorization: Bearer ${API_KEY}" \
        -H "Mcp-Session-Id: ${SESSION_A}" >/dev/null 2>&1 || true

      LIST_B_AFTER=$(mcp_post "$SESSION_B" \
        '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_recordings","arguments":{"limit":2}}}')
      check "Session B survives after Session A deleted" "$( contains "$LIST_B_AFTER" "content" && echo true || echo false )"

      # Clean up session B
      curl -s -X DELETE "${URL}/mcp" \
        -H "Authorization: Bearer ${API_KEY}" \
        -H "Mcp-Session-Id: ${SESSION_B}" >/dev/null 2>&1 || true
    fi

    # ── 12. Health after sessions ─────────────────────────
    echo ""
    echo "--- Health (post-test) ---"
    HEALTH_AFTER=$(http_body "${URL}/health")
    check "/health still returns 200 after test sessions" "$( contains "$HEALTH_AFTER" '"ok"' && echo true || echo false )"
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
