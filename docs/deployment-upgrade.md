# Deployment Upgrade: Multi-Tenancy

Step-by-step guide to upgrade from single-tenant to multi-tenant system.

**Order matters.** Follow these steps sequentially.

---

## Pre-Flight Checks

- [ ] All code changes committed and pushed
- [ ] `.env` has `RECALL_API_KEY`, `GCS_BUCKET_NAME`, `GEMINI_API_KEY` set
- [ ] `gcloud` authenticated: `gcloud config set account alex@myco.dev`
- [ ] Verify current recordings exist: `gcloud storage ls gs://$GCS_BUCKET_NAME/recordings/ | head -5`

---

## Step 1: Deploy Updated Cloud Functions

The new code is backward-compatible. Bots without `metadata.tenant` fall back to `'default'` (legacy `recordings/` path). Deploy first, migrate later.

```bash
bash scripts/deploy-functions.sh
```

**Verify deployment:**

```bash
gcloud functions describe handleRecallWebhook --region=us-west2 --format='value(status)'
# Should print: ACTIVE
```

---

## Step 2: Verify CLI Sends Tenant Metadata

Test that `--tenant` flag injects `metadata.tenant` into the API request:

```bash
shrod send "https://meet.google.com/test-meeting" --tenant myco --verbose --json 2>&1 | head -30
```

In the `--- Request ---` output, confirm the body contains:

```json
"metadata": {
  "tenant": "myco"
}
```

Do the same for globex:

```bash
shrod send "https://meet.google.com/test-meeting" --tenant globex --verbose --json 2>&1 | head -30
```

Confirm:
- `bot_name` is `"Beacon"`
- `metadata.tenant` is `"globex"`
- The base64 image is Beacon's (different from Atlas's)

**Note:** These will create actual bots on Recall.ai. The bots will fail to join (test URL) but that's fine — they verify the API payload is correct. Delete them from the Recall dashboard if desired.

---

## Step 3: End-to-End Test with Real Meeting

Send a bot to a real meeting to verify the full pipeline:

```bash
# myco tenant
shrod send "https://meet.google.com/YOUR-REAL-MEETING" --tenant myco

# Note the bot ID from output
```

Wait for the meeting to end and webhooks to fire. Then verify:

```bash
# Check Cloud Function logs
gcloud functions logs read handleRecallWebhook --region=us-west2 --limit=20

# Look for: "Tenant: myco" in the logs
# Look for: GCS path starting with "myco/recordings/..."

# Verify GCS
gcloud storage ls "gs://$GCS_BUCKET_NAME/myco/recordings/"
```

Repeat with `--tenant globex` when ready.

---

## Step 4: Migrate Existing Recordings

Move all existing recordings from `recordings/` to `myco/recordings/`:

```bash
source .env
bash scripts/migrate-recordings.sh
```

The script will:
1. Show a dry-run count of objects to migrate
2. Ask for confirmation before proceeding
3. Move all objects using `gcloud storage mv`

**Verify migration:**

```bash
# Old path should be empty
gcloud storage ls "gs://$GCS_BUCKET_NAME/recordings/" 2>/dev/null | wc -l
# Should be 0

# New path should have all recordings
gcloud storage ls "gs://$GCS_BUCKET_NAME/myco/recordings/" | head -10
```

---

## Step 5: Connect Tenant Calendars for Auto-Join (Calendar V2)

Calendar V2 is fully API-driven. No Recall dashboard clicks required. Our `handleCalendarOAuth` Cloud Function handles the OAuth callback, exchanges the code for a refresh token, creates a Recall V2 calendar, and saves the calendar-to-tenant mapping.

### Prerequisites (one-time setup)

These steps create the Google OAuth credentials and configure them end-to-end. Do this once per GCP project.

#### 5.1: Enable Google Calendar API

```bash
gcloud services enable calendar-json.googleapis.com --project="$GCP_PROJECT"
```

Verify:
```bash
gcloud services list --enabled --project="$GCP_PROJECT" --filter="name:calendar-json"
# Should print: calendar-json.googleapis.com
```

#### 5.2: Configure OAuth Consent Screen

Before creating OAuth credentials, Google requires a consent screen configuration.

1. Open: **GCP Console > APIs & Services > OAuth consent screen**
   `https://console.cloud.google.com/apis/credentials/consent?project=$GCP_PROJECT`

2. Select **External** user type (Internal only works for Workspace orgs), click **Create**

3. Fill in required fields:
   - **App name**: `Schrodinger Meeting Recorder` (or your project name)
   - **User support email**: your email
   - **Developer contact email**: your email
   - Leave everything else blank

4. **Scopes** page — click **Add or Remove Scopes**, add these two:
   - `https://www.googleapis.com/auth/calendar.events.readonly`
   - `https://www.googleapis.com/auth/userinfo.email`

5. **Test users** page — add the email addresses of every tenant user who will connect their calendar. Required while the app is in "Testing" status. Google blocks unlisted users.

6. Click **Back to Dashboard**. Status should show **Testing**.

> **Publishing the app** (optional): If you don't want to manually add every test user, submit the app for Google verification. This requires a privacy policy URL and takes 2-6 weeks. For <10 tenants, keeping it in Testing mode and adding test users manually is simpler.

#### 5.3: Create OAuth 2.0 Client ID

1. Open: **GCP Console > APIs & Services > Credentials**
   `https://console.cloud.google.com/apis/credentials?project=$GCP_PROJECT`

2. Click **+ Create Credentials > OAuth client ID**

3. Configure:
   - **Application type**: Web application
   - **Name**: `schrodinger-calendar-v2` (or any descriptive name)
   - **Authorized redirect URIs**: leave blank for now (we'll add the function URL after deploying)

4. Click **Create**. Google shows the client ID and client secret. Copy both.

Alternatively, download the JSON credentials file — it contains both values:
```bash
# The downloaded file looks like: client_secret_REDACTED_GCP_PROJECT_NUMBER-*.apps.googleusercontent.com.json
# Extract values:
python3 -c "
import json, sys
c = json.load(open(sys.argv[1]))['web']
print(f\"GOOGLE_CLIENT_ID={c['client_id']}\")
print(f\"GOOGLE_CLIENT_SECRET={c['client_secret']}\")
" client_secret_*.json
```

#### 5.4: Save Credentials to .env and Secret Manager

Add both values to `.env`:
```bash
# .env
GOOGLE_CLIENT_ID=REDACTED_GCP_PROJECT_NUMBER-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-xxxxxxxxxxxxxxxxxxxxxxxx
```

Push to Secret Manager:
```bash
bash scripts/create-secrets.sh
```

Verify secrets exist:
```bash
gcloud secrets versions access latest --secret=GOOGLE_CLIENT_ID --project="$GCP_PROJECT" | head -c 20
# Should print first 20 chars of your client ID
```

#### 5.5: Deploy Cloud Functions

```bash
bash scripts/deploy-functions.sh
```

This deploys `handleCalendarOAuth` (which needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` at runtime) alongside the existing webhook and scheduled processor.

#### 5.6: Add Function URL as Authorized Redirect URI

Get the deployed function URL:
```bash
gcloud functions describe handleCalendarOAuth \
  --project="$GCP_PROJECT" --region="${GCS_LOCATION:-us-west1}" --gen2 \
  --format='value(serviceConfig.uri)'
```

Copy that URL (e.g. `https://REGION-PROJECT.cloudfunctions.net/handleCalendarOAuth`), then:

1. Open: **GCP Console > APIs & Services > Credentials**
2. Click on your OAuth client (`schrodinger-calendar-v2`)
3. Under **Authorized redirect URIs**, click **+ Add URI**
4. Paste the function URL exactly (no trailing slash needed — Cloud Functions URLs don't have one)
5. Click **Save**

> The redirect URI in the OAuth request must match an authorized URI character-for-character. If it doesn't match, Google returns `redirect_uri_mismatch`. This is the most common setup mistake.

#### 5.7: Add `calendar.sync_events` to Recall Webhook

In the Recall.ai dashboard, update your webhook subscription to include the `calendar.sync_events` event type. This is the same webhook URL used for `recording.done` and `transcript.done`.

1. Open: Recall.ai dashboard > Webhooks
2. Edit the existing webhook subscription
3. Add `calendar.sync_events` to the event types list
4. Save

### Connect a Tenant Calendar

For each tenant, run `add-tenant.sh` — it generates the OAuth URL automatically:

```bash
bash scripts/add-tenant.sh myco "Atlas" assets/img/atlas-2026-q80.b64.txt
```

The script outputs an OAuth URL. Send it to the tenant user. They click it, sign in with Google, grant calendar access, and get redirected to the success URL.

Behind the scenes:
1. Google redirects to `handleCalendarOAuth?code=...&state={"tenant":"myco",...}`
2. Function exchanges code for refresh_token via Google token endpoint
3. Function creates Recall V2 calendar via `POST /api/v2/calendars/`
4. Function saves `calendar_id -> tenant` mapping in `gs://{bucket}/config/calendars.json`
5. User is redirected to success URL

### Verify Calendar Connected

```bash
# Check calendar mapping in GCS
gcloud storage cat "gs://$GCS_BUCKET_NAME/config/calendars.json" | python3 -m json.tool
```

Should show:
```json
{
  "cal_abc123": { "tenant": "myco", "email": "alex@myco.dev", "created_at": "2026-02-13" }
}
```

### Verify Auto-Join End-to-End

1. Create a Google Calendar event with a Google Meet link
2. Wait for `calendar.sync_events` webhook (~1-2 minutes)
3. Check Cloud Function logs:
   ```bash
   gcloud functions logs read handleRecallWebhook --region=us-west1 --limit=20
   # Look for: "Calendar sync for tenant: myco"
   # Look for: "Bot scheduled for event ..."
   ```
4. Verify the bot joins with correct name, image, and tenant metadata
5. After meeting ends, verify recordings land at `{tenant}/recordings/...`

### Troubleshooting

**"Access blocked" during Google OAuth:** The OAuth consent screen is in testing mode. Add the tenant user's email to GCP Console > APIs & Services > OAuth consent screen > Test users.

**No refresh_token:** User may have previously authorized without revoking. They need to revoke access at https://myaccount.google.com/permissions and re-authorize.

**Calendar connected but no bots scheduled:** Check that `calendar.sync_events` is in the Recall webhook subscription. Check function logs for errors in `handleSyncEvents`.

**Bot joins but wrong tenant:** Check `config/calendars.json` mapping. The calendar_id must map to the correct tenant slug.

**Function URL not authorized:** Add the `handleCalendarOAuth` function URL as an authorized redirect URI in GCP Console > Credentials > OAuth client.

---

## Step 6: Verify Webhook Routing

After a calendar-scheduled bot completes a meeting:

```bash
# Check function logs for tenant resolution
gcloud functions logs read handleRecallWebhook --region=us-west2 --limit=30

# Verify recordings land in correct tenant prefix
gcloud storage ls "gs://$GCS_BUCKET_NAME/myco/recordings/" | tail -3
gcloud storage ls "gs://$GCS_BUCKET_NAME/globex/recordings/" | tail -3
```

---

## Step 7: Verify Scheduled Backup Processor

The scheduled processor (`processNewRecordings`) also resolves tenants now. Trigger it manually:

```bash
gcloud scheduler jobs run recording-sync --location=us-west2
```

Check logs:

```bash
gcloud functions logs read processNewRecordings --region=us-west2 --limit=20
```

---

## Rollback Plan

If something breaks:

1. **Cloud Functions**: Redeploy previous version from git:
   ```bash
   git stash && bash scripts/deploy-functions.sh && git stash pop
   ```

2. **GCS migration**: Reverse with:
   ```bash
   gcloud storage mv "gs://$GCS_BUCKET_NAME/myco/recordings/*" "gs://$GCS_BUCKET_NAME/recordings/"
   ```

3. **Bots already tagged**: Bots with `metadata.tenant` still work — the old code just ignores the field. No data loss.

---

## Post-Upgrade Checklist

- [ ] Cloud Functions deployed and ACTIVE
- [ ] CLI `--tenant myco` sends correct metadata (verified with `--verbose`)
- [ ] CLI `--tenant globex` sends correct metadata and Beacon's image
- [ ] Existing recordings migrated to `myco/recordings/`
- [ ] Old `recordings/` path is empty
- [ ] myco calendar connected and auto-join works with tenant metadata
- [ ] globex calendar connected and auto-join works with tenant metadata
- [ ] Webhook logs show tenant resolution for new recordings
- [ ] Scheduled processor resolves tenants correctly
- [ ] `transcript.txt` files generated at correct tenant-prefixed paths
