#!/bin/bash
# One-time migration: move recordings/ -> myco/recordings/
# Uses gcloud storage mv which is atomic per-object (copy + delete)
#
# Run AFTER deploying new code (so new recordings use tenant paths).
# Safe to re-run: already-moved objects won't be at source.

set -euo pipefail

BUCKET="${GCS_BUCKET_NAME:?GCS_BUCKET_NAME required}"

echo "=== Migration: recordings/ -> myco/recordings/ ==="
echo "Bucket: gs://$BUCKET"

# Dry run first
echo ""
echo "--- DRY RUN: listing objects to migrate ---"
gcloud storage ls "gs://$BUCKET/recordings/" 2>/dev/null | head -20
TOTAL=$(gcloud storage ls "gs://$BUCKET/recordings/" --recursive 2>/dev/null | wc -l | tr -d ' ')
echo "Total objects to migrate: $TOTAL"

if [ "$TOTAL" -eq 0 ]; then
  echo "Nothing to migrate."
  exit 0
fi

echo ""
read -p "Proceed with migration? (y/N) " confirm
if [ "$confirm" != "y" ]; then
  echo "Aborted."
  exit 1
fi

# Move with parallel threads
gcloud storage mv "gs://$BUCKET/recordings/*" "gs://$BUCKET/myco/recordings/"

echo ""
echo "=== Migration complete ==="
gcloud storage ls "gs://$BUCKET/myco/recordings/" | head -10
echo "..."
