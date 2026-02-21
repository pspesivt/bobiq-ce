#!/bin/bash
#
# Add a new tenant to the system. Idempotent -- safe to re-run.
#
# Automates:
#   1. Create/update bot-setup config with tenant image
#   2. Register/update tenant in tenants.json
#   3. Verify config loads correctly
#   4. Generate Google OAuth URL for Calendar V2 auto-join
#
# Usage:
#   bash scripts/add-tenant.sh <slug> <bot-name> <image.b64.txt>
#
# Example:
#   bash scripts/add-tenant.sh acme "Acme Bot" assets/img/acme-q85.b64.txt
#
# Calendar V2: OAuth redirects to our handleCalendarOAuth Cloud Function,
# which exchanges the code, creates a Recall V2 calendar, and saves
# the calendar-to-tenant mapping automatically. No manual dashboard steps.
#
# Requires: GCS_BUCKET_NAME, GCP_PROJECT, GCS_LOCATION in .env (or environment)

set -euo pipefail

# ---------------------------------------------------------------------------
# Load .env
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -f "$PROJECT_ROOT/.env" ]; then
  set -a
  source "$PROJECT_ROOT/.env"
  set +a
fi

# ---------------------------------------------------------------------------
# Args
# ---------------------------------------------------------------------------
if [ $# -lt 3 ]; then
  echo "Usage: bash scripts/add-tenant.sh <slug> <bot-name> <image-b64-file>"
  echo ""
  echo "  slug             Tenant identifier (lowercase, no spaces). e.g. acme"
  echo "  bot-name         Bot display name in meetings. e.g. \"Acme Bot\""
  echo "  image-b64-file   Path to base64-encoded JPEG for bot avatar."
  echo "                   e.g. assets/img/acme-q85.b64.txt"
  echo ""
  echo "Available images:"
  ls "$PROJECT_ROOT"/assets/img/*.b64.txt 2>/dev/null | while read f; do
    echo "  $f"
  done
  exit 1
fi

SLUG="$1"
BOT_NAME="$2"
IMAGE_FILE="$3"

RECALL_REGION="${RECALL_REGION:-us-west-2}"

ASSETS_DIR="$PROJECT_ROOT/assets"
BOT_SETUP_FILE="$ASSETS_DIR/bot-setup.${SLUG}.json"
DEFAULT_SETUP="$ASSETS_DIR/bot-setup.json"

GCS_BUCKET_NAME="${GCS_BUCKET_NAME:?Set GCS_BUCKET_NAME}"
GCS_TENANTS_PATH="gs://$GCS_BUCKET_NAME/config/tenants.json"

GCP_PROJECT="${GCP_PROJECT:?Set GCP_PROJECT}"
GCS_LOCATION="${GCS_LOCATION:-us-west1}"

# ---------------------------------------------------------------------------
# Validate
# ---------------------------------------------------------------------------
if [[ ! "$SLUG" =~ ^[a-z0-9_-]+$ ]]; then
  echo "Error: slug must be lowercase alphanumeric (plus - and _). Got: '$SLUG'"
  exit 1
fi

if [ ! -f "$IMAGE_FILE" ]; then
  # Try relative to project root
  if [ -f "$PROJECT_ROOT/$IMAGE_FILE" ]; then
    IMAGE_FILE="$PROJECT_ROOT/$IMAGE_FILE"
  else
    echo "Error: Image file not found: $IMAGE_FILE"
    exit 1
  fi
fi

if [ ! -f "$DEFAULT_SETUP" ]; then
  echo "Error: Default bot setup not found: $DEFAULT_SETUP"
  exit 1
fi

RERUN=false
if [ -f "$BOT_SETUP_FILE" ]; then
  RERUN=true
fi

echo "=== Add Tenant: $SLUG $([ "$RERUN" = true ] && echo "(re-run)" || echo "(new)") ==="
echo "  Bot name:  $BOT_NAME"
echo "  Image:     $IMAGE_FILE"
echo "  Region:    $RECALL_REGION"
echo ""

# ---------------------------------------------------------------------------
# Step 1: Create bot-setup.{slug}.json
# ---------------------------------------------------------------------------
echo "--- Step 1: Create/update bot config ---"

python3 -c "
import json, sys, os

existed = os.path.exists('$BOT_SETUP_FILE')

with open('$DEFAULT_SETUP') as f:
    config = json.load(f)

with open('$IMAGE_FILE') as f:
    b64 = f.read().strip()

# Set tenant metadata
new_config = {'metadata': {'tenant': '$SLUG'}}
new_config.update(config)
new_config['automatic_video_output']['in_call_recording']['b64_data'] = b64

with open('$BOT_SETUP_FILE', 'w') as f:
    json.dump(new_config, f, indent=2, ensure_ascii=False)
    f.write('\n')

verb = 'Updated' if existed else 'Created'
print(f'{verb} {\"$BOT_SETUP_FILE\"}')
print(f'  metadata.tenant = \"$SLUG\"')
print(f'  b64_data length = {len(b64)}')
"

echo ""

# ---------------------------------------------------------------------------
# Step 1b: Upload bot config to GCS
# ---------------------------------------------------------------------------
echo "--- Step 1b: Upload bot config to GCS ---"
GCS_BOT_CONFIG_PATH="gs://$GCS_BUCKET_NAME/$SLUG/config/bot-setup.json"
gcloud storage cp "$BOT_SETUP_FILE" "$GCS_BOT_CONFIG_PATH" --quiet
echo "  Uploaded to $GCS_BOT_CONFIG_PATH"

echo ""

# ---------------------------------------------------------------------------
# Step 2: Register in tenants.json (GCS)
# ---------------------------------------------------------------------------
echo "--- Step 2: Register in GCS tenants.json ---"

# Download current tenants.json from GCS
gcloud storage cp "$GCS_TENANTS_PATH" /tmp/tenants.json --quiet

python3 -c "
import json

with open('/tmp/tenants.json') as f:
    tenants = json.load(f)

if '$SLUG' in tenants:
    print('Warning: tenant \"$SLUG\" already in tenants.json, updating bot_name')

tenants['$SLUG'] = {'bot_name': '$BOT_NAME', 'auto_notes': ['detailed-notes', 'executive-summary']}

with open('/tmp/tenants.json', 'w') as f:
    json.dump(tenants, f, indent=2, ensure_ascii=False)
    f.write('\n')

print(f'Registered \"$SLUG\" -> \"$BOT_NAME\" in tenants.json')
print(f'Current tenants: {list(tenants.keys())}')
"

# Upload back to GCS
gcloud storage cp /tmp/tenants.json "$GCS_TENANTS_PATH" --quiet
echo "  Uploaded to $GCS_TENANTS_PATH"

echo ""

# ---------------------------------------------------------------------------
# Step 3: Verify config loads (from GCS)
# ---------------------------------------------------------------------------
echo "--- Step 3: Verify config loads ---"

node -e "
(async () => {
  const { getTenantConfig } = require('./src/utils/config');
  const tc = await getTenantConfig('$SLUG');
  console.log('  tenantId:', tc.tenantId);
  console.log('  bot_name:', tc.bot_name);
  console.log('  botSetup has metadata:', !!tc.botSetup.metadata);
  console.log('  botSetup.metadata.tenant:', tc.botSetup.metadata?.tenant);
  console.log('  botSetup has image:', !!tc.botSetup.automatic_video_output?.in_call_recording?.b64_data);
  if (tc.tenantId !== '$SLUG') { console.error('FAIL: tenantId mismatch'); process.exit(1); }
  if (tc.bot_name !== '$BOT_NAME') { console.error('FAIL: bot_name mismatch'); process.exit(1); }
  console.log('  OK');
})().catch(e => { console.error(e.message); process.exit(1); });
"

echo ""

# ---------------------------------------------------------------------------
# Step 4: Calendar V2 auto-join — generate OAuth URL
# ---------------------------------------------------------------------------
echo "--- Step 4: Calendar V2 auto-join ---"
echo ""

# Get the handleCalendarOAuth function URL
OAUTH_CALLBACK_URL=$(gcloud functions describe handleCalendarOAuth \
  --project="$GCP_PROJECT" --region="$GCS_LOCATION" --gen2 \
  --format='value(serviceConfig.uri)' 2>/dev/null || echo "")

if [ -z "$OAUTH_CALLBACK_URL" ]; then
  echo "  WARNING: handleCalendarOAuth function not deployed yet."
  echo "  Deploy first:  bash scripts/deploy-functions.sh"
  echo ""
  echo "  After deploying, re-run this script to generate the OAuth URL."
  echo ""
else
  # Get Google Client ID from Secret Manager
  GOOGLE_CLIENT_ID=$(gcloud secrets versions access latest \
    --secret=GOOGLE_CLIENT_ID \
    --project="$GCP_PROJECT" 2>/dev/null || echo "")

  if [ -z "$GOOGLE_CLIENT_ID" ]; then
    echo "  WARNING: GOOGLE_CLIENT_ID secret not found in Secret Manager."
    echo "  Run:  bash scripts/create-secrets.sh"
    echo ""
  else
    OAUTH_URL=$(python3 -c "
import urllib.parse, json
state = json.dumps({
    'tenant': '$SLUG',
    'success_url': 'https://myco.dev/',
    'error_url': 'https://myco.dev/404/'
})
params = urllib.parse.urlencode({
    'scope': 'https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/userinfo.email',
    'access_type': 'offline',
    'prompt': 'consent',
    'include_granted_scopes': 'true',
    'response_type': 'code',
    'state': state,
    'redirect_uri': '$OAUTH_CALLBACK_URL',
    'client_id': '$GOOGLE_CLIENT_ID'
})
print(f'https://accounts.google.com/o/oauth2/v2/auth?{params}')
")

    echo "  Send this URL to the tenant user to connect their Google Calendar:"
    echo ""
    echo "  $OAUTH_URL"
    echo ""
    echo "  After they authorize, the OAuth callback function automatically:"
    echo "    - Exchanges the code for a refresh token"
    echo "    - Creates a Recall V2 calendar"
    echo "    - Saves the calendar-to-tenant mapping"
    echo ""
  fi
fi

# Step 5: Verify calendar (after user completes OAuth)
echo "--- Step 5: Verify calendar (after user completes OAuth) ---"
echo ""
echo "  After the user clicks the OAuth URL and authorizes:"
echo "    gcloud storage cat \"gs://\$GCS_BUCKET_NAME/config/calendars.json\" | python3 -m json.tool"
echo ""

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo "==========================================="
echo " Tenant '$SLUG' setup summary"
echo "==========================================="
echo ""
echo "  Files $([ "$RERUN" = true ] && echo "updated" || echo "created"):"
echo "    $BOT_SETUP_FILE"
echo "    $GCS_TENANTS_PATH"
echo ""
echo "  Next steps:"
echo "    1. Test CLI:                  shrod send <url> --tenant $SLUG --verbose"
echo "    2. Send OAuth URL to tenant user (printed above)"
echo "    3. Verify calendar mapping:   gcloud storage cat gs://\$GCS_BUCKET_NAME/config/calendars.json"
echo "    4. Verify GCS path:           gcloud storage ls gs://\$GCS_BUCKET_NAME/$SLUG/recordings/"
echo ""
echo "  No Cloud Function redeployment needed — tenant config is loaded from GCS at runtime."
echo ""
