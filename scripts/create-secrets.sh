#!/usr/bin/env bash
#
# Create secrets in GCP Secret Manager from .env values.
#
# Creates: RECALL_API_KEY, GEMINI_API_KEY, RECALL_WEBHOOK_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
# Secrets without a real value in .env get a placeholder so deploy doesn't fail.
#
# Idempotent - creates new versions if secret exists, creates secret if not.
#
# Requires: gcloud CLI authenticated, Secret Manager API enabled (run init-infra.sh first)
# Reads: .env from project root

set -euo pipefail

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

# Resolve script directory and project root
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Load .env from project root
if [[ -f "$PROJECT_ROOT/.env" ]]; then
  set -a
  source "$PROJECT_ROOT/.env"
  set +a
else
  echo -e "${RED}Error: .env file not found at $PROJECT_ROOT/.env${NC}"
  echo "Copy .env.example to .env and configure your values."
  exit 1
fi

if [[ -z "${GCP_PROJECT:-}" ]]; then
  echo -e "${RED}Error: GCP_PROJECT not set in .env${NC}"
  exit 1
fi

echo "=== Secret Manager Setup ==="
echo "Project: $GCP_PROJECT"
echo ""

# Secret names to create (env var name = secret name)
SECRET_NAMES=(RECALL_API_KEY GEMINI_API_KEY GEMINI_MODEL_NAME RECALL_WEBHOOK_SECRET GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GCS_BUCKET_NAME GCP_PROJECT)

CREATED=0
UPDATED=0
SKIPPED=0
PLACEHOLDER=0

for secret_name in "${SECRET_NAMES[@]}"; do
  # Look up env var value by name
  secret_value="${!secret_name:-}"

  # Determine if value is a real value or needs a placeholder
  is_placeholder=false
  if [[ -z "$secret_value" || "$secret_value" == your-* || "$secret_value" == whsec_your-* ]]; then
    # No real value — but we still need the secret to exist for deploy to work
    if gcloud secrets describe "$secret_name" --project="$GCP_PROJECT" &>/dev/null; then
      echo -e "  ${GREEN}✓${NC} $secret_name (exists, no new value in .env)"
      continue
    fi
    # Secret doesn't exist yet — create with placeholder so deploy doesn't fail
    secret_value="PLACEHOLDER-configure-and-rerun-create-secrets"
    is_placeholder=true
  fi

  # Check if secret already exists
  if gcloud secrets describe "$secret_name" --project="$GCP_PROJECT" &>/dev/null; then
    # Add new version
    printf '%s' "$secret_value" | gcloud secrets versions add "$secret_name" \
      --project="$GCP_PROJECT" \
      --data-file=- \
      --quiet
    echo -e "  ${GREEN}✓${NC} $secret_name (updated - new version added)"
    UPDATED=$((UPDATED + 1))
  else
    # Create secret with initial value
    printf '%s' "$secret_value" | gcloud secrets create "$secret_name" \
      --project="$GCP_PROJECT" \
      --data-file=- \
      --replication-policy="automatic" \
      --quiet
    if [[ "$is_placeholder" == true ]]; then
      echo -e "  ${YELLOW}✓${NC} $secret_name (created with placeholder - update .env and re-run)"
      PLACEHOLDER=$((PLACEHOLDER + 1))
    else
      echo -e "  ${GREEN}✓${NC} $secret_name (created)"
    fi
    CREATED=$((CREATED + 1))
  fi
done

echo ""
echo -e "${CYAN}=== Summary ===${NC}"
echo "  Created: $CREATED (placeholder: $PLACEHOLDER)"
echo "  Updated: $UPDATED"
echo "  Skipped: $SKIPPED"

if [[ $PLACEHOLDER -gt 0 ]]; then
  echo ""
  echo -e "${YELLOW}Some secrets have placeholder values. Update .env and re-run to set real values.${NC}"
fi

echo ""
echo -e "${GREEN}Done.${NC}"
