#!/usr/bin/env bash
# Deploy Schrodinger MCP server to Cloud Run.
# Usage: bash scripts/deploy-mcp.sh
set -euo pipefail

# Load .env
if [[ -f .env ]]; then
  set -a; source .env; set +a
fi

PROJECT="${GCP_PROJECT:?GCP_PROJECT not set}"
REGION="${GCS_LOCATION:-us-west1}"
SERVICE="schrodinger-mcp"
IMAGE="gcr.io/${PROJECT}/${SERVICE}"

echo "=== Building container ==="
gcloud builds submit \
  --project="$PROJECT" \
  --tag="$IMAGE" \
  --timeout=600

echo "=== Deploying to Cloud Run ==="
gcloud run deploy "$SERVICE" \
  --project="$PROJECT" \
  --region="$REGION" \
  --image="$IMAGE" \
  --platform=managed \
  --allow-unauthenticated \
  --timeout=3600 \
  --memory=512Mi \
  --cpu=1 \
  --min-instances=0 \
  --max-instances=5 \
  --set-env-vars="MCP_TRANSPORT=http" \
  --set-secrets="GEMINI_API_KEY=GEMINI_API_KEY:latest,GCS_BUCKET_NAME=GCS_BUCKET_NAME:latest,GCP_PROJECT=GCP_PROJECT:latest"

echo ""
echo "=== Deployed ==="
URL=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" --format='value(status.url)')
echo "Service URL: ${URL}"
echo "MCP endpoint: ${URL}/mcp"
echo ""
echo "Tenant config:"
echo '{'
echo '  "mcpServers": {'
echo '    "schrodinger": {'
echo '      "type": "streamable-http",'
echo "      \"url\": \"${URL}/mcp\","
echo '      "headers": {'
echo '        "Authorization": "Bearer sk_TENANT_APIKEY_HERE"'
echo '      }'
echo '    }'
echo '  }'
echo '}'
