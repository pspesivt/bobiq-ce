# Automated Recording Pipeline Setup

Webhook-driven pipeline that automatically processes Recall.ai recordings:
`recording.done → download artifacts → transcript.done → format with Gemini → upload to GCS`

Cloud Scheduler runs every 4 hours as a backup to catch anything missed.

## Prerequisites

- gcloud CLI installed and authenticated (as a user with Owner/Editor access)
- Recall.ai account with API key
- `.env` configured (copy from `.env.example`)

## 1. Initialize Infrastructure

Enables required GCP APIs, grants IAM roles to the service account, creates GCS bucket:

```bash
bash scripts/init-infra.sh
```

## 2. Create Secrets

Set `RECALL_API_KEY` and `GEMINI_API_KEY` in `.env`, then:

```bash
bash scripts/create-secrets.sh
```

`RECALL_WEBHOOK_SECRET` gets a placeholder value initially — updated in step 4 after webhook registration.

## 3. Deploy Cloud Functions

```bash
gcloud config set account alex@myco.dev
bash scripts/deploy-functions.sh
```

Deploys four functions:
- `handleRecallWebhook` - public HTTP endpoint for Recall.ai webhooks
- `handleCalendarOAuth` - public HTTP endpoint for Google OAuth callback
- `processNewRecordings` - authenticated HTTP endpoint for Cloud Scheduler
- `generateNotesOnTranscript` - GCS Eventarc trigger for automatic notes generation

Also creates a Cloud Scheduler job that runs every 4 hours.

## 4. Register Webhook with Recall.ai

Webhook registration is done through the Recall.ai dashboard (no API endpoint for this):

1. Go to [Recall.ai dashboard](https://us-west-2.recall.ai) → **Webhooks** tab
2. Click **Add Endpoint**
3. Paste the webhook URL from the deploy output (the `a.run.app` URL, not the `cloudfunctions.net` one)
4. Subscribe to events: `bot.status_change`, `recording.done`, `transcript.done`
5. Copy the **signing secret** from the dashboard

Then add the secret to `.env` and update:

```bash
# Add to .env: RECALL_WEBHOOK_SECRET=whsec_...
bash scripts/create-secrets.sh
bash scripts/deploy-functions.sh
```

## 5. Verify

1. Send a test bot to a meeting:
   ```bash
   shrod send https://meet.google.com/your-meeting
   ```

2. Check function logs:
   ```bash
   gcloud functions logs read handleRecallWebhook --region=us-west2 --limit=50
   ```

3. Verify GCS has the transcript (tenant-prefixed):
   ```bash
   gsutil ls gs://your-bucket/myco/recordings/
   ```

4. Trigger scheduled sync manually:
   ```bash
   gcloud scheduler jobs run recording-sync --location=us-west2
   ```

## Architecture

```
Recall.ai webhook (recording.done)
  → handleRecallWebhook: trigger transcription

Recall.ai webhook (transcript.done)
  → handleRecallWebhook: fetch bot details → extract tenant from metadata
  → download artifacts to {tenant}/recordings/...
  → format with Gemini → transcript.txt written to GCS → delete from Recall
  → GCS object.finalize triggers generateNotesOnTranscript
    → distilled notes (always) + tenant-configured protocols + RAG indexing
    (topics extracted during transcript formatting, not distilled generation)

Cloud Scheduler (every 4 hours)
  → processNewRecordings: catch missed recordings, resolve tenant per bot, process up to 20
  → transcript.txt written to GCS → same GCS trigger fires → notes generated

MCP upload (process_upload tool)
  → STT v2 transcription → format transcript → transcript.txt written to GCS
  → same GCS trigger fires → notes generated
```

Tenant routing is automatic — bots tagged with `metadata.tenant` at creation time route recordings to the correct GCS prefix. See [multi-tenancy.md](multi-tenancy.md).

State is tracked by GCS file presence: if `transcript.txt` exists in the recording folder, it's done.

## Troubleshooting

**Function not receiving webhooks**: Check Recall.ai webhook dashboard for delivery status. Verify the function URL is accessible.

**Signature verification failing**: Confirm RECALL_WEBHOOK_SECRET in Secret Manager matches the secret from Recall.ai dashboard.

**Transcription not triggering**: Check if the recording's transcript status is already "done". Look at function logs for errors.

**Scheduled sync timing out**: The function has a 540s timeout. If you have more than 20 unprocessed recordings, it will process 20 per run and catch up over multiple runs.

## Automated Notes Generation

When any pipeline writes `transcript.txt` to GCS, a separate Cloud Function (`generateNotesOnTranscript`) fires automatically via Eventarc GCS `object.finalize` trigger.

**What it generates:**
- `distilled` notes (always, hardcoded) — foundation notes + RAG embedding (topics extracted during transcript formatting)
- Additional protocols from tenant config (`auto_notes` in `tenants.json`)

**Tenant configuration** (GCS `config/tenants.json`, loaded at runtime with 5min cache):
```json
{
  "myco": {
    "bot_name": "Atlas",
    "auto_notes": ["detailed-notes", "executive-summary"]
  }
}
```

Set `auto_notes: []` to only generate distilled. Distilled cannot be disabled (it's the RAG foundation).

**Check function logs:**
```bash
gcloud functions logs read generateNotesOnTranscript --region=us-west1 --limit=50
```

**Troubleshooting:**

- **Notes not appearing**: Check that the Eventarc trigger exists (`gcloud eventarc triggers list --location=us-west1`). Verify `GEMINI_API_KEY` secret is accessible.
- **Eventarc trigger not firing**: Ensure `eventarc.googleapis.com` API is enabled and GCS service agent has `roles/pubsub.publisher` (run `bash scripts/init-infra.sh`).
- **Notes generated for wrong tenant**: The function parses the tenant from the GCS object path (first segment). Verify recordings land in the correct `{tenant}/recordings/` prefix.
