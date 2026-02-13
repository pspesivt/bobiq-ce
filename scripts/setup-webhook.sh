#!/usr/bin/env bash
# Register webhook URL with Recall.ai.
# Run after deploy-functions.sh to get the webhook URL.
# Reads: .env from project root

set -euo pipefail

# Resolve script directory and project root
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Load .env from project root
if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  source "$PROJECT_ROOT/.env"
  set +a
fi

RECALL_API_KEY="${RECALL_API_KEY:?Set RECALL_API_KEY}"
RECALL_REGION="${RECALL_REGION:-us-west-2}"
WEBHOOK_URL="${1:?Usage: setup-webhook.sh <WEBHOOK_URL>}"

BASE_URL="https://${RECALL_REGION}.recall.ai/api/v1"

echo "Registering webhook at: $WEBHOOK_URL"
echo "Recall.ai region: $RECALL_REGION"
echo ""

# List existing webhooks
echo "Existing webhooks:"
curl -s "${BASE_URL}/webhook/" \
  -H "Authorization: Token ${RECALL_API_KEY}" \
  -H "Accept: application/json" | python3 -m json.tool 2>/dev/null || echo "(none)"

echo ""

# Register new webhook
echo "Registering webhook..."
RESPONSE=$(curl -s -X POST "${BASE_URL}/webhook/" \
  -H "Authorization: Token ${RECALL_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d "{
    \"url\": \"${WEBHOOK_URL}\",
    \"events\": [\"recording.done\", \"transcript.done\"]
  }")

echo "$RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$RESPONSE"

echo ""
echo "Done. Save the webhook secret from Recall.ai dashboard as RECALL_WEBHOOK_SECRET in Secret Manager."
