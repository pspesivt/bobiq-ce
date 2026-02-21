#!/usr/bin/env bash
#
# Initialize GCP infrastructure for Schrodinger
#
# Sets up: APIs, IAM roles, GCS bucket + lifecycle.
# Idempotent - safe to run multiple times.
#
# Execution order:
#   1. Load .env, validate vars
#   2. Ensure running as human user (not SA from previous run)
#   3. Set project, enable required GCP APIs
#   4. Grant SA required IAM roles
#   5. Grant default compute SA, GCS agent, Eventarc agent roles
#   6. Activate SA (if credentials file exists)
#   7. Create bucket + lifecycle
#   8. Print summary
#
# Requires: gcloud CLI authenticated as a user with Owner/Editor access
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

# Validate required vars
if [[ -z "${GCP_PROJECT:-}" ]]; then
  echo -e "${RED}Error: GCP_PROJECT not set in .env${NC}"
  exit 1
fi

if [[ -z "${GCS_BUCKET_NAME:-}" ]]; then
  echo -e "${RED}Error: GCS_BUCKET_NAME not set in .env${NC}"
  exit 1
fi

LOCATION="${GCS_LOCATION:-us-west1}"

echo "=== GCP Infrastructure Setup ==="
echo "Project:  $GCP_PROJECT"
echo "Bucket:   $GCS_BUCKET_NAME"
echo "Location: $LOCATION"
echo ""

# ──────────────────────────────────────────────
# Step 1: Ensure we're running as a human user (not SA)
# ──────────────────────────────────────────────
# gcloud persists the active account across sessions. If the old init script
# (or a previous run) activated the SA, we're still running as the SA now.
# API enablement and IAM grants require Owner/Editor — the SA can't do that.

ACTIVE_ACCOUNT=$(gcloud auth list --filter="status:ACTIVE" --format="value(account)" 2>/dev/null || true)

if [[ "$ACTIVE_ACCOUNT" == *"iam.gserviceaccount.com"* ]]; then
  echo -e "${YELLOW}Active account is a service account: $ACTIVE_ACCOUNT${NC}"
  echo "  Admin operations (API enablement, IAM grants) require a human user."

  # Find a non-SA account from gcloud auth list
  HUMAN_ACCOUNT=$(gcloud auth list --format="value(account)" 2>/dev/null | grep -v "iam.gserviceaccount.com" | head -1 || true)

  if [[ -n "$HUMAN_ACCOUNT" ]]; then
    echo "  Switching to: $HUMAN_ACCOUNT"
    gcloud config set account "$HUMAN_ACCOUNT" --quiet
  else
    echo -e "${RED}Error: No human user account found in gcloud auth list${NC}"
    echo "Run: gcloud auth login"
    echo "Then re-run this script."
    exit 1
  fi
else
  echo "Active account: $ACTIVE_ACCOUNT"
fi

# ──────────────────────────────────────────────
# Step 2: Set project (as human user)
# ──────────────────────────────────────────────
gcloud config set project "$GCP_PROJECT" --quiet

# ──────────────────────────────────────────────
# Step 3: Enable required GCP APIs (as human user)
# ──────────────────────────────────────────────
REQUIRED_APIS=(
  secretmanager.googleapis.com
  cloudfunctions.googleapis.com
  cloudscheduler.googleapis.com
  cloudbuild.googleapis.com
  run.googleapis.com
  artifactregistry.googleapis.com
  calendar-json.googleapis.com
  speech.googleapis.com
  eventarc.googleapis.com
)

echo "--- Enabling GCP APIs ---"
for api in "${REQUIRED_APIS[@]}"; do
  if gcloud services list --enabled --filter="config.name:$api" --format="value(config.name)" 2>/dev/null | grep -q "$api"; then
    echo -e "  ${GREEN}✓${NC} $api (already enabled)"
  else
    echo -n "  Enabling $api..."
    gcloud services enable "$api" --quiet
    echo -e " ${GREEN}✓${NC}"
  fi
done
echo ""

# ──────────────────────────────────────────────
# Step 4: Grant SA required IAM roles (as human user)
# ──────────────────────────────────────────────
SA_EMAIL=""

if [[ -n "${GCS_CREDENTIALS_FILE:-}" ]]; then
  if [[ ! -f "$GCS_CREDENTIALS_FILE" ]]; then
    echo -e "${RED}Error: GCS_CREDENTIALS_FILE not found: $GCS_CREDENTIALS_FILE${NC}"
    exit 1
  fi

  # Extract SA email from credentials JSON
  SA_EMAIL=$(python3 -c "import json; print(json.load(open('$GCS_CREDENTIALS_FILE'))['client_email'])" 2>/dev/null || true)

  if [[ -z "$SA_EMAIL" ]]; then
    echo -e "${YELLOW}Warning: Could not extract SA email from $GCS_CREDENTIALS_FILE${NC}"
    echo "Skipping IAM role grants. Grant roles manually if needed."
  fi
fi

if [[ -n "$SA_EMAIL" ]]; then
  REQUIRED_ROLES=(
    roles/secretmanager.admin
    roles/cloudfunctions.developer
    roles/run.admin
    roles/cloudscheduler.admin
    roles/storage.admin
    roles/iam.serviceAccountUser
  )

  echo "--- Granting IAM roles to $SA_EMAIL ---"
  for role in "${REQUIRED_ROLES[@]}"; do
    # Check if role is already bound
    if gcloud projects get-iam-policy "$GCP_PROJECT" \
        --flatten="bindings[].members" \
        --filter="bindings.role:$role AND bindings.members:serviceAccount:$SA_EMAIL" \
        --format="value(bindings.role)" 2>/dev/null | grep -q "$role"; then
      echo -e "  ${GREEN}✓${NC} $role (already granted)"
    else
      echo -n "  Granting $role..."
      gcloud projects add-iam-policy-binding "$GCP_PROJECT" \
        --member="serviceAccount:$SA_EMAIL" \
        --role="$role" \
        --quiet >/dev/null
      echo -e " ${GREEN}✓${NC}"
    fi
  done
  echo ""
else
  echo -e "${YELLOW}--- Skipping IAM role grants (no service account credentials) ---${NC}"
  echo "  Running as current gcloud user. Grant SA roles manually if needed."
  echo ""
fi

# ──────────────────────────────────────────────
# Step 5: Grant default compute SA required roles
# ──────────────────────────────────────────────
# Gen2 Cloud Functions run on Cloud Run as the default compute SA.
# It needs permissions to build, read secrets, access GCS, and be invoked by Scheduler.
PROJECT_NUMBER=$(gcloud projects describe "$GCP_PROJECT" --format="value(projectNumber)" 2>/dev/null || true)

if [[ -n "$PROJECT_NUMBER" ]]; then
  COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

  # Roles needed by the default compute SA for Gen2 Cloud Functions:
  # - cloudbuild.builds.builder: Cloud Build builds the function container
  # - secretmanager.secretAccessor: Cloud Run reads secrets at runtime
  # - storage.objectAdmin: functions read/write/list GCS objects
  # - run.invoker: Cloud Scheduler invokes processNewRecordings via OIDC
  # - eventarc.eventReceiver: Cloud Run receives Eventarc GCS trigger events
  # - iam.serviceAccountTokenCreator: sign blobs for GCS signed URLs on Cloud Run
  COMPUTE_SA_ROLES=(
    roles/cloudbuild.builds.builder
    roles/secretmanager.secretAccessor
    roles/storage.objectAdmin
    roles/run.invoker
    roles/speech.client
    roles/eventarc.eventReceiver
    roles/iam.serviceAccountTokenCreator  # signed URL generation (signBlob)
  )

  echo "--- Granting roles to default compute SA ($COMPUTE_SA) ---"
  for role in "${COMPUTE_SA_ROLES[@]}"; do
    if gcloud projects get-iam-policy "$GCP_PROJECT" \
        --flatten="bindings[].members" \
        --filter="bindings.role:$role AND bindings.members:serviceAccount:$COMPUTE_SA" \
        --format="value(bindings.role)" 2>/dev/null | grep -q "$role"; then
      echo -e "  ${GREEN}✓${NC} $role (already granted)"
    else
      echo -n "  Granting $role..."
      gcloud projects add-iam-policy-binding "$GCP_PROJECT" \
        --member="serviceAccount:$COMPUTE_SA" \
        --role="$role" \
        --quiet >/dev/null
      echo -e " ${GREEN}✓${NC}"
    fi
  done
  echo ""
fi

# ──────────────────────────────────────────────
# Step 5b: Grant GCS service agent Pub/Sub publisher for Eventarc GCS triggers
# ──────────────────────────────────────────────
echo "--- Granting GCS service agent Pub/Sub publisher (Eventarc) ---"
GCS_SA=$(gcloud storage service-agent --project="$GCP_PROJECT" 2>/dev/null || true)
if [[ -n "$GCS_SA" ]]; then
  if gcloud projects get-iam-policy "$GCP_PROJECT" \
      --flatten="bindings[].members" \
      --filter="bindings.role:roles/pubsub.publisher AND bindings.members:serviceAccount:$GCS_SA" \
      --format="value(bindings.role)" 2>/dev/null | grep -q "roles/pubsub.publisher"; then
    echo -e "  ${GREEN}✓${NC} roles/pubsub.publisher for $GCS_SA (already granted)"
  else
    echo -n "  Granting roles/pubsub.publisher to $GCS_SA..."
    gcloud projects add-iam-policy-binding "$GCP_PROJECT" \
      --member="serviceAccount:$GCS_SA" \
      --role="roles/pubsub.publisher" --quiet >/dev/null
    echo -e " ${GREEN}✓${NC}"
  fi
else
  echo -e "  ${YELLOW}Warning: Could not determine GCS service agent${NC}"
fi
echo ""

# ──────────────────────────────────────────────
# Step 5c: Grant Eventarc Service Agent its required role
# ──────────────────────────────────────────────
# The Eventarc Service Agent is auto-created when the Eventarc API is enabled,
# but it needs roles/eventarc.serviceAgent to configure GCS triggers.
if [[ -n "$PROJECT_NUMBER" ]]; then
  echo "--- Granting Eventarc Service Agent role ---"
  EVENTARC_SA="service-${PROJECT_NUMBER}@gcp-sa-eventarc.iam.gserviceaccount.com"
  if gcloud projects get-iam-policy "$GCP_PROJECT" \
      --flatten="bindings[].members" \
      --filter="bindings.role:roles/eventarc.serviceAgent AND bindings.members:serviceAccount:$EVENTARC_SA" \
      --format="value(bindings.role)" 2>/dev/null | grep -q "roles/eventarc.serviceAgent"; then
    echo -e "  ${GREEN}✓${NC} roles/eventarc.serviceAgent for $EVENTARC_SA (already granted)"
  else
    echo -n "  Granting roles/eventarc.serviceAgent to $EVENTARC_SA..."
    gcloud projects add-iam-policy-binding "$GCP_PROJECT" \
      --member="serviceAccount:$EVENTARC_SA" \
      --role="roles/eventarc.serviceAgent" --quiet >/dev/null
    echo -e " ${GREEN}✓${NC}"
  fi
  echo ""
fi

# ──────────────────────────────────────────────
# Step 6: Activate service account (if credentials exist)
# ──────────────────────────────────────────────
if [[ -n "${GCS_CREDENTIALS_FILE:-}" ]]; then
  echo "--- Activating service account ---"
  echo "  $SA_EMAIL"
  gcloud auth activate-service-account --key-file="$GCS_CREDENTIALS_FILE" --quiet
  export GOOGLE_APPLICATION_CREDENTIALS="$GCS_CREDENTIALS_FILE"
  echo -e "  ${GREEN}✓${NC} Service account activated"
  echo ""
else
  echo -e "${YELLOW}Using active gcloud auth (no GCS_CREDENTIALS_FILE)${NC}"

  if ! gcloud auth list --filter="status:ACTIVE" --format="value(account)" &>/dev/null; then
    echo -e "${RED}Error: No active gcloud authentication${NC}"
    echo "Run: gcloud auth login"
    echo "Or set GCS_CREDENTIALS_FILE in .env"
    exit 1
  fi
  echo ""
fi

# ──────────────────────────────────────────────
# Step 7: Create GCS bucket + lifecycle
# ──────────────────────────────────────────────
echo "--- GCS Bucket ---"
if gcloud storage ls "gs://$GCS_BUCKET_NAME" &>/dev/null; then
  echo -e "  ${GREEN}✓${NC} Bucket gs://$GCS_BUCKET_NAME (already exists)"
else
  echo -n "  Creating bucket gs://$GCS_BUCKET_NAME..."
  gcloud storage buckets create "gs://$GCS_BUCKET_NAME" --project="$GCP_PROJECT" --location="$LOCATION" --uniform-bucket-level-access
  echo -e " ${GREEN}✓${NC}"
fi

# Apply lifecycle policy (730-day auto-delete)
LIFECYCLE_CONFIG=$(cat <<EOF
{
  "rule": [
    {
      "action": {"type": "Delete"},
      "condition": {"age": 730}
    }
  ]
}
EOF
)

echo -n "  Setting lifecycle policy (730-day retention)..."
echo "$LIFECYCLE_CONFIG" | gcloud storage buckets update "gs://$GCS_BUCKET_NAME" --lifecycle-file=/dev/stdin
echo -e " ${GREEN}✓${NC}"
echo ""

# ──────────────────────────────────────────────
# Step 8: Seed tenants.json to GCS (if not present)
# ──────────────────────────────────────────────
echo "--- Seed config/tenants.json ---"
if gcloud storage cat "gs://$GCS_BUCKET_NAME/config/tenants.json" &>/dev/null; then
  echo -e "  ${GREEN}✓${NC} config/tenants.json already exists in GCS"
else
  SEED_FILE="$PROJECT_ROOT/assets/tenants.example.json"
  if [[ -f "$SEED_FILE" ]]; then
    echo -n "  Uploading seed tenants.json..."
    gcloud storage cp "$SEED_FILE" "gs://$GCS_BUCKET_NAME/config/tenants.json" --quiet
    echo -e " ${GREEN}✓${NC}"
  else
    echo -e "  ${YELLOW}Warning: No seed file at $SEED_FILE — create config/tenants.json manually${NC}"
  fi
fi
echo ""

# ──────────────────────────────────────────────
# Summary
# ──────────────────────────────────────────────
echo -e "${CYAN}=== Setup Summary ===${NC}"
echo ""
echo "  APIs enabled:"
for api in "${REQUIRED_APIS[@]}"; do
  echo "    - $api"
done
echo ""
if [[ -n "$SA_EMAIL" ]]; then
  echo "  Service account: $SA_EMAIL"
  echo "  IAM roles granted:"
  for role in "${REQUIRED_ROLES[@]}"; do
    echo "    - $role"
  done
  echo ""
fi
echo "  Bucket: gs://$GCS_BUCKET_NAME ($LOCATION)"
echo "  Lifecycle: 730-day auto-delete"
echo ""
echo -e "${GREEN}Infrastructure setup complete.${NC}"
echo ""
echo "Next steps:"
echo "  1. Create secrets:  bash scripts/create-secrets.sh"
echo "  2. Deploy functions: bash scripts/deploy-functions.sh"
