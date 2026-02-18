#!/usr/bin/env bash
# Verify deployed Cloud Functions for the Schrodinger recording pipeline.
# Usage: bash scripts/verify-functions.sh
#
# Reads .env for GCP_PROJECT, GCS_LOCATION, RECALL_WEBHOOK_SECRET.
# Optional: VERIFY_LIVE=true to run processNewRecordings live invocation.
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

http_code() {
  curl -s -o /dev/null -w "%{http_code}" "$@" 2>/dev/null || echo "000"
}

http_body() {
  curl -s "$@" 2>/dev/null || true
}

contains() {
  local haystack="$1"
  local needle="$2"
  [[ "$haystack" == *"$needle"* ]]
}

# Resolve a Cloud Function URL via gcloud
resolve_url() {
  local name="$1"
  gcloud functions describe "$name" \
    --project="$PROJECT" \
    --region="$REGION" \
    --gen2 \
    --format='value(serviceConfig.uri)' 2>/dev/null || true
}

# Get full JSON description of a Cloud Function
describe_json() {
  local name="$1"
  gcloud functions describe "$name" \
    --project="$PROJECT" \
    --region="$REGION" \
    --gen2 \
    --format=json 2>/dev/null || true
}

# ── Resolve function URLs ────────────────────────────────
echo "Resolving Cloud Function URLs in ${REGION}..."

WEBHOOK_URL=$(resolve_url handleRecallWebhook)
OAUTH_URL=$(resolve_url handleCalendarOAuth)
PROCESSOR_URL=$(resolve_url processNewRecordings)
NOTES_TRIGGER_URL=$(resolve_url generateNotesOnTranscript)

echo "  handleRecallWebhook:          ${WEBHOOK_URL:-NOT FOUND}"
echo "  handleCalendarOAuth:          ${OAUTH_URL:-NOT FOUND}"
echo "  processNewRecordings:         ${PROCESSOR_URL:-NOT FOUND}"
echo "  generateNotesOnTranscript:    ${NOTES_TRIGGER_URL:-NOT FOUND}"
echo ""

# ── 1. Configuration ─────────────────────────────────────
echo "--- Configuration ---"

WEBHOOK_JSON=$(describe_json handleRecallWebhook)
OAUTH_JSON=$(describe_json handleCalendarOAuth)
PROCESSOR_JSON=$(describe_json processNewRecordings)
NOTES_TRIGGER_JSON=$(describe_json generateNotesOnTranscript)

# Helper: extract field from JSON using python3
py_json() {
  local json="$1"
  local expr="$2"
  echo "$json" | python3 -c "import sys,json; d=json.load(sys.stdin); $expr" 2>/dev/null || true
}

# Runtime checks
WEBHOOK_RUNTIME=$(py_json "$WEBHOOK_JSON" "print(d.get('buildConfig',{}).get('runtime',''))")
OAUTH_RUNTIME=$(py_json "$OAUTH_JSON" "print(d.get('buildConfig',{}).get('runtime',''))")
PROCESSOR_RUNTIME=$(py_json "$PROCESSOR_JSON" "print(d.get('buildConfig',{}).get('runtime',''))")

check "handleRecallWebhook runtime=nodejs22" "$( [[ "$WEBHOOK_RUNTIME" == "nodejs22" ]] && echo true || echo false )"
check "handleCalendarOAuth runtime=nodejs22" "$( [[ "$OAUTH_RUNTIME" == "nodejs22" ]] && echo true || echo false )"
check "processNewRecordings runtime=nodejs22" "$( [[ "$PROCESSOR_RUNTIME" == "nodejs22" ]] && echo true || echo false )"

NOTES_TRIGGER_RUNTIME=$(py_json "$NOTES_TRIGGER_JSON" "print(d.get('buildConfig',{}).get('runtime',''))")
check "generateNotesOnTranscript runtime=nodejs22" "$( [[ "$NOTES_TRIGGER_RUNTIME" == "nodejs22" ]] && echo true || echo false )"

# Memory checks
WEBHOOK_MEM=$(py_json "$WEBHOOK_JSON" "print(d.get('serviceConfig',{}).get('availableMemory',''))")
OAUTH_MEM=$(py_json "$OAUTH_JSON" "print(d.get('serviceConfig',{}).get('availableMemory',''))")
PROCESSOR_MEM=$(py_json "$PROCESSOR_JSON" "print(d.get('serviceConfig',{}).get('availableMemory',''))")

check "handleRecallWebhook memory=1Gi" "$( [[ "$WEBHOOK_MEM" == "1Gi" ]] && echo true || echo false )"
check "handleCalendarOAuth memory=256Mi" "$( [[ "$OAUTH_MEM" == "256Mi" ]] && echo true || echo false )"
check "processNewRecordings memory=1Gi" "$( [[ "$PROCESSOR_MEM" == "1Gi" ]] && echo true || echo false )"

NOTES_TRIGGER_MEM=$(py_json "$NOTES_TRIGGER_JSON" "print(d.get('serviceConfig',{}).get('availableMemory',''))")
check "generateNotesOnTranscript memory=1Gi" "$( [[ "$NOTES_TRIGGER_MEM" == "1Gi" ]] && echo true || echo false )"

# Secrets checks - extract secret names from secretEnvironmentVariables
extract_secrets() {
  local json="$1"
  py_json "$json" "
svs = d.get('serviceConfig',{}).get('secretEnvironmentVariables',[])
print(' '.join(sorted(s.get('key','') for s in svs)))
"
}

WEBHOOK_SECRETS=$(extract_secrets "$WEBHOOK_JSON")
OAUTH_SECRETS=$(extract_secrets "$OAUTH_JSON")
PROCESSOR_SECRETS=$(extract_secrets "$PROCESSOR_JSON")

check "handleRecallWebhook has required secrets" "$(
  contains "$WEBHOOK_SECRETS" "GEMINI_API_KEY" &&
  contains "$WEBHOOK_SECRETS" "RECALL_API_KEY" &&
  contains "$WEBHOOK_SECRETS" "RECALL_WEBHOOK_SECRET" &&
  echo true || echo false
)"

check "handleCalendarOAuth has required secrets" "$(
  contains "$OAUTH_SECRETS" "GOOGLE_CLIENT_ID" &&
  contains "$OAUTH_SECRETS" "GOOGLE_CLIENT_SECRET" &&
  contains "$OAUTH_SECRETS" "RECALL_API_KEY" &&
  echo true || echo false
)"

check "processNewRecordings has required secrets" "$(
  contains "$PROCESSOR_SECRETS" "GEMINI_API_KEY" &&
  contains "$PROCESSOR_SECRETS" "RECALL_API_KEY" &&
  echo true || echo false
)"

NOTES_TRIGGER_SECRETS=$(extract_secrets "$NOTES_TRIGGER_JSON")
check "generateNotesOnTranscript has required secrets" "$(
  contains "$NOTES_TRIGGER_SECRETS" "GEMINI_API_KEY" &&
  echo true || echo false
)"

# ── 2. handleRecallWebhook ───────────────────────────────
echo ""
echo "--- handleRecallWebhook ---"

check "Is deployed" "$( [[ -n "$WEBHOOK_URL" ]] && echo true || echo false )"

if [[ -n "$WEBHOOK_URL" ]]; then
  # GET should return 405
  WEBHOOK_GET_CODE=$(http_code "${WEBHOOK_URL}")
  check "GET returns 405" "$( [[ "$WEBHOOK_GET_CODE" == "405" ]] && echo true || echo false )"

  # POST without Svix headers returns 401
  WEBHOOK_NO_SVIX=$(http_code -X POST "${WEBHOOK_URL}" \
    -H "Content-Type: application/json" \
    -d '{"event":"test","data":{}}')
  check "POST without Svix headers returns 401" "$( [[ "$WEBHOOK_NO_SVIX" == "401" ]] && echo true || echo false )"

  # POST with invalid Svix signature returns 401
  WEBHOOK_BAD_SIG=$(http_code -X POST "${WEBHOOK_URL}" \
    -H "Content-Type: application/json" \
    -H "svix-id: msg_fake123" \
    -H "svix-timestamp: $(date +%s)" \
    -H "svix-signature: v1,invalidbase64signature==" \
    -d '{"event":"test","data":{}}')
  check "POST with invalid Svix signature returns 401" "$( [[ "$WEBHOOK_BAD_SIG" == "401" ]] && echo true || echo false )"

  # Optional: valid Svix HMAC with unknown event type -> 200
  WEBHOOK_SECRET="${RECALL_WEBHOOK_SECRET:-}"
  if [[ -n "$WEBHOOK_SECRET" ]]; then
    MSG_ID="msg_verify_$(date +%s)"
    TS=$(date +%s)
    BODY='{"event":"test.verify","data":{"recording":{"id":"00000000-0000-0000-0000-000000000000"}}}'

    # Compute Svix HMAC: base64-decode the secret (strip whsec_ prefix), HMAC-SHA256 the signing content
    SECRET_HEX=$(echo -n "${WEBHOOK_SECRET#whsec_}" | base64 -d | xxd -p | tr -d '\n')
    SIG="v1,$(echo -n "${MSG_ID}.${TS}.${BODY}" | openssl dgst -sha256 -mac HMAC -macopt hexkey:"$SECRET_HEX" -binary | base64)"

    WEBHOOK_VALID_CODE=$(http_code -X POST "${WEBHOOK_URL}" \
      -H "Content-Type: application/json" \
      -H "svix-id: ${MSG_ID}" \
      -H "svix-timestamp: ${TS}" \
      -H "svix-signature: ${SIG}" \
      -d "$BODY")
    check "POST with valid HMAC + unknown event returns 200" "$( [[ "$WEBHOOK_VALID_CODE" == "200" ]] && echo true || echo false )"
  else
    echo -e "  ${YELLOW}SKIP${NC}  Valid HMAC test (RECALL_WEBHOOK_SECRET not set)"
  fi
fi

# ── 3. handleCalendarOAuth ────────────────────────────────
echo ""
echo "--- handleCalendarOAuth ---"

check "Is deployed" "$( [[ -n "$OAUTH_URL" ]] && echo true || echo false )"

if [[ -n "$OAUTH_URL" ]]; then
  # POST should return 405
  OAUTH_POST_CODE=$(http_code -X POST "${OAUTH_URL}")
  check "POST returns 405" "$( [[ "$OAUTH_POST_CODE" == "405" ]] && echo true || echo false )"

  # GET without code -> redirect with error=missing_code
  OAUTH_NO_CODE=$(curl -s -o /dev/null -w "%{redirect_url}" "${OAUTH_URL}" 2>/dev/null || true)
  check "GET without code redirects with error=missing_code" "$( contains "$OAUTH_NO_CODE" "error=missing_code" && echo true || echo false )"

  # GET with code but no state -> redirect with error=missing_tenant
  OAUTH_NO_STATE=$(curl -s -o /dev/null -w "%{redirect_url}" "${OAUTH_URL}?code=fake_auth_code" 2>/dev/null || true)
  check "GET with code but no state redirects with error=missing_tenant" "$( contains "$OAUTH_NO_STATE" "error=missing_tenant" && echo true || echo false )"
fi

# ── 4. processNewRecordings ──────────────────────────────
echo ""
echo "--- processNewRecordings ---"

check "Is deployed" "$( [[ -n "$PROCESSOR_URL" ]] && echo true || echo false )"

if [[ -n "$PROCESSOR_URL" ]]; then
  # Unauthenticated POST should return 403 (IAM enforcement)
  PROCESSOR_UNAUTH=$(http_code -X POST "${PROCESSOR_URL}" \
    -H "Content-Type: application/json")
  check "Unauthenticated POST returns 403" "$( [[ "$PROCESSOR_UNAUTH" == "403" ]] && echo true || echo false )"

  # Optional: live invocation with OIDC token
  if [[ "${VERIFY_LIVE:-}" == "true" ]]; then
    echo -e "  ${YELLOW}NOTE${NC}  Live invocation enabled (VERIFY_LIVE=true) - will process up to 20 recordings"

    IDENTITY_TOKEN=$(gcloud auth print-identity-token \
      --audiences="$PROCESSOR_URL" 2>/dev/null || true)

    if [[ -n "$IDENTITY_TOKEN" ]]; then
      LIVE_BODY=$(curl -s -X POST "${PROCESSOR_URL}" \
        -H "Content-Type: application/json" \
        -H "Authorization: Bearer ${IDENTITY_TOKEN}" 2>/dev/null || true)
      LIVE_CODE=$(http_code -X POST "${PROCESSOR_URL}" \
        -H "Content-Type: application/json" \
        -H "Authorization: Bearer ${IDENTITY_TOKEN}")

      check "Authenticated POST returns 200" "$( [[ "$LIVE_CODE" == "200" ]] && echo true || echo false )"
      check "Response has 'processed' key" "$( contains "$LIVE_BODY" '"processed"' && echo true || echo false )"
      check "Response has 'skipped' key" "$( contains "$LIVE_BODY" '"skipped"' && echo true || echo false )"
      check "Response has 'failed' key" "$( contains "$LIVE_BODY" '"failed"' && echo true || echo false )"
      check "Response has 'total' key" "$( contains "$LIVE_BODY" '"total"' && echo true || echo false )"
    else
      echo -e "  ${YELLOW}SKIP${NC}  Could not obtain identity token"
    fi
  else
    echo -e "  ${YELLOW}SKIP${NC}  Live invocation (set VERIFY_LIVE=true to enable - processes real recordings)"
  fi
fi

# ── 5. generateNotesOnTranscript ────────────────────────
echo ""
echo "--- generateNotesOnTranscript ---"

check "Is deployed" "$( [[ -n "$NOTES_TRIGGER_URL" ]] && echo true || echo false )"

# Check for Eventarc GCS trigger
EVENTARC_TRIGGERS=$(gcloud eventarc triggers list \
  --project="$PROJECT" \
  --location="$REGION" \
  --format=json 2>/dev/null || echo "[]")

HAS_GCS_TRIGGER=$(py_json "$EVENTARC_TRIGGERS" "
triggers = json.loads(sys.stdin.read()) if isinstance(d, str) else d
found = any(
  'google.cloud.storage.object.v1.finalized' in str(t.get('eventFilters', []))
  and 'generateNotesOnTranscript' in t.get('destination', {}).get('cloudFunction', t.get('name', ''))
  for t in (triggers if isinstance(triggers, list) else [])
)
print('true' if found else 'false')
" 2>/dev/null || echo "false")

# Simpler fallback: just check if any trigger mentions our function
if [[ "$HAS_GCS_TRIGGER" != "true" ]]; then
  HAS_GCS_TRIGGER=$(echo "$EVENTARC_TRIGGERS" | python3 -c "
import sys, json
triggers = json.load(sys.stdin)
found = any(
  any('google.cloud.storage.object.v1.finalized' in str(ef.get('value','')) for ef in t.get('eventFilters',[]))
  for t in triggers
  if 'generatenotesontranscript' in t.get('name','').lower() or 'generateNotesOnTranscript' in str(t.get('destination',{}))
)
print('true' if found else 'false')
" 2>/dev/null || echo "false")
fi

check "Has Eventarc trigger for object.finalized" "$HAS_GCS_TRIGGER"

# ── 6. Cloud Scheduler ───────────────────────────────────
echo ""
echo "--- Cloud Scheduler ---"

SCHEDULER_JSON=$(gcloud scheduler jobs describe recording-sync \
  --project="$PROJECT" \
  --location="$REGION" \
  --format=json 2>/dev/null || true)

check "recording-sync job exists" "$( [[ -n "$SCHEDULER_JSON" ]] && echo true || echo false )"

if [[ -n "$SCHEDULER_JSON" ]]; then
  SCHED_URI=$(py_json "$SCHEDULER_JSON" "print(d.get('httpTarget',{}).get('uri',''))")
  SCHED_AUTH=$(py_json "$SCHEDULER_JSON" "print('oidcToken' if 'oidcToken' in d.get('httpTarget',{}) else '')")
  SCHED_METHOD=$(py_json "$SCHEDULER_JSON" "print(d.get('httpTarget',{}).get('httpMethod',''))")

  check "Target URI matches processNewRecordings URL" "$(
    [[ -n "$PROCESSOR_URL" ]] && [[ "${SCHED_URI%/}" == "${PROCESSOR_URL%/}" ]] && echo true || echo false
  )"
  check "Uses OIDC authentication" "$( [[ "$SCHED_AUTH" == "oidcToken" ]] && echo true || echo false )"
  check "HTTP method is POST" "$( [[ "$SCHED_METHOD" == "POST" ]] && echo true || echo false )"
fi

# ── Summary ──────────────────────────────────────────────
echo ""
echo "==============================="
echo -e "  ${GREEN}PASS: ${PASS}${NC}   ${RED}FAIL: ${FAIL}${NC}"
echo "==============================="

if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
