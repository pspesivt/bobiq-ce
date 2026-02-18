#!/usr/bin/env bash
# Deploy Cloud Functions for automated recording pipeline.
# Requires: gcloud CLI authenticated, secrets in Secret Manager.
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

PROJECT="${GCP_PROJECT:?Set GCP_PROJECT}"
REGION="${GCS_LOCATION:-us-west1}"
BUCKET="${GCS_BUCKET_NAME:?Set GCS_BUCKET_NAME}"
RECALL_REGION="${RECALL_REGION:-us-west-2}"

echo "Deploying to project: $PROJECT, region: $REGION"

# Deploy webhook handler (public - Recall.ai needs to reach it)
gcloud functions deploy handleRecallWebhook \
  --project="$PROJECT" \
  --gen2 \
  --source="$PROJECT_ROOT" \
  --entry-point=handleRecallWebhook \
  --runtime=nodejs22 \
  --trigger-http \
  --allow-unauthenticated \
  --memory=1GiB \
  --timeout=540s \
  --region="$REGION" \
  --set-env-vars="GCS_BUCKET_NAME=$BUCKET,RECALL_REGION=$RECALL_REGION" \
  --set-secrets="RECALL_API_KEY=RECALL_API_KEY:latest,GEMINI_API_KEY=GEMINI_API_KEY:latest,RECALL_WEBHOOK_SECRET=RECALL_WEBHOOK_SECRET:latest"

echo ""
echo "Webhook function deployed."

# Deploy Calendar OAuth callback (public - Google OAuth redirects to it)
gcloud functions deploy handleCalendarOAuth \
  --project="$PROJECT" \
  --gen2 \
  --source="$PROJECT_ROOT" \
  --entry-point=handleCalendarOAuth \
  --runtime=nodejs22 \
  --trigger-http \
  --allow-unauthenticated \
  --memory=256MiB \
  --timeout=30s \
  --region="$REGION" \
  --set-env-vars="GCS_BUCKET_NAME=$BUCKET,RECALL_REGION=$RECALL_REGION" \
  --set-secrets="RECALL_API_KEY=RECALL_API_KEY:latest,GOOGLE_CLIENT_ID=GOOGLE_CLIENT_ID:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest"

echo ""
echo "Calendar OAuth callback deployed."

# Deploy scheduled processor (authenticated - only Cloud Scheduler calls it)
gcloud functions deploy processNewRecordings \
  --project="$PROJECT" \
  --gen2 \
  --source="$PROJECT_ROOT" \
  --entry-point=processNewRecordings \
  --runtime=nodejs22 \
  --trigger-http \
  --no-allow-unauthenticated \
  --memory=1GiB \
  --timeout=540s \
  --region="$REGION" \
  --set-env-vars="GCS_BUCKET_NAME=$BUCKET,RECALL_REGION=$RECALL_REGION" \
  --set-secrets="RECALL_API_KEY=RECALL_API_KEY:latest,GEMINI_API_KEY=GEMINI_API_KEY:latest"

echo ""
echo "Scheduled processor deployed."

# Deploy GCS-triggered notes generator
gcloud functions deploy generateNotesOnTranscript \
  --project="$PROJECT" \
  --gen2 \
  --source="$PROJECT_ROOT" \
  --entry-point=generateNotesOnTranscript \
  --runtime=nodejs22 \
  --trigger-event-filters="type=google.cloud.storage.object.v1.finalized" \
  --trigger-event-filters="bucket=$BUCKET" \
  --memory=1GiB \
  --timeout=540s \
  --region="$REGION" \
  --set-env-vars="GCS_BUCKET_NAME=$BUCKET" \
  --set-secrets="GEMINI_API_KEY=GEMINI_API_KEY:latest"

echo ""
echo "Notes generator deployed (GCS trigger)."

# Get the scheduled processor URL for Cloud Scheduler
FUNCTION_URL=$(gcloud functions describe processNewRecordings \
  --project="$PROJECT" \
  --region="$REGION" \
  --gen2 \
  --format='value(serviceConfig.uri)')

# Get default compute service account
SA_EMAIL=$(gcloud iam service-accounts list \
  --project="$PROJECT" \
  --filter="displayName:Default compute service account" \
  --format='value(email)' | head -1)

if [ -z "$SA_EMAIL" ]; then
  SA_EMAIL="${PROJECT}@appspot.gserviceaccount.com"
fi

echo ""
echo "Creating Cloud Scheduler job (every 4 hours)..."

# Delete existing job if it exists (idempotent)
gcloud scheduler jobs delete recording-sync \
  --project="$PROJECT" \
  --location="$REGION" \
  --quiet 2>/dev/null || true

gcloud scheduler jobs create http recording-sync \
  --project="$PROJECT" \
  --location="$REGION" \
  --schedule="0 */4 * * *" \
  --uri="$FUNCTION_URL" \
  --http-method=POST \
  --oidc-service-account-email="$SA_EMAIL" \
  --oidc-token-audience="$FUNCTION_URL"

echo ""
echo "Done. Webhook URL:"
gcloud functions describe handleRecallWebhook \
  --project="$PROJECT" \
  --region="$REGION" \
  --gen2 \
  --format='value(serviceConfig.uri)'
