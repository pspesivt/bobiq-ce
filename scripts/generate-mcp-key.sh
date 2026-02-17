#!/usr/bin/env bash
# Generate an MCP API key for a tenant and store it in GCS.
# Usage: bash scripts/generate-mcp-key.sh <tenant_id> <label>
# Example: bash scripts/generate-mcp-key.sh myco "Alex"
set -euo pipefail

TENANT="${1:?Usage: $0 <tenant_id> <label>}"
LABEL="${2:?Usage: $0 <tenant_id> <label>}"

# Load .env
if [[ -f .env ]]; then
  set -a; source .env; set +a
fi

BUCKET="${GCS_BUCKET_NAME:?GCS_BUCKET_NAME not set}"
CONFIG_PATH="config/mcp-api-keys.json"

# Generate key: sk_{tenant}_{random}
KEY="sk_${TENANT}_$(openssl rand -hex 64)"

# Download existing keys (or start fresh)
TMPFILE=$(mktemp)
if gsutil -q cp "gs://${BUCKET}/${CONFIG_PATH}" "$TMPFILE" 2>/dev/null; then
  echo "Loaded existing API keys"
else
  echo "{}" > "$TMPFILE"
  echo "Starting fresh API key store"
fi

# Add new key using node (available since this is a node project)
node -e "
  const fs = require('fs');
  const data = JSON.parse(fs.readFileSync('$TMPFILE', 'utf8'));
  data['$KEY'] = { tenant: '$TENANT', label: '$LABEL' };
  fs.writeFileSync('$TMPFILE', JSON.stringify(data, null, 2));
"

# Upload back to GCS
gsutil cp "$TMPFILE" "gs://${BUCKET}/${CONFIG_PATH}"
rm -f "$TMPFILE"

echo ""
echo "=== API Key Generated ==="
echo "Key:    ${KEY}"
echo "Tenant: ${TENANT}"
echo "Label:  ${LABEL}"
echo "Stored: gs://${BUCKET}/${CONFIG_PATH}"
echo ""
echo "Tenant config snippet:"
echo "  \"Authorization\": \"Bearer ${KEY}\""
