# Multi-Tenancy

Single Recall.ai workspace, multiple tenants. Routing via `metadata.tenant` on bot objects.

## Architecture

- **One API key** shared across all tenants (Recall.ai workspace-level)
- **Tenant tag**: `metadata.tenant` field on every bot object
- **GCS isolation**: `{tenant}/recordings/YYYY/MM/DD/HHmmss-{id}/`
- **Per-tenant bot config**: `assets/bot-setup.{tenant}.json` (name, image, settings)

No new infrastructure. No new env vars. No new Cloud Functions.

## Current Tenants

| Slug | User | Bot Name | Config File |
|------|------|----------|-------------|
| `myco` | Alex | Atlas | `assets/bot-setup.myco.json` |
| `globex` | Jordan | Beacon | `assets/bot-setup.globex.json` |
| `default` | n/a | Atlas | `assets/bot-setup.json` (fallback) |

## How Tenant Identification Works

The entire system hinges on one field: `metadata.tenant` on the Recall.ai bot object.

### Step 1 — Tagging (bot creation)

When a bot is created via CLI or Calendar V2, `metadata.tenant` is set:

```json
POST https://us-west-2.recall.ai/api/v1/bot/
{
  "meeting_url": "https://meet.google.com/abc-defg-hij",
  "bot_name": "Beacon",
  "metadata": {
    "tenant": "globex"
  },
  "recording_config": { ... },
  "automatic_video_output": { ... }
}
```

Recall.ai persists `metadata` on the bot object. Returned on any `GET /api/v1/bot/{id}/`.

### Step 2 — Routing (webhook processing)

When Recall.ai fires a webhook (e.g. `transcript.done`):

1. Webhook payload → `recording_id`
2. `GET /api/v1/recording/{id}/` → `recording.bot.id`
3. `GET /api/v1/bot/{bot_id}/` → `bot.metadata.tenant`
4. Tenant determines GCS path: `{tenant}/recordings/YYYY/MM/DD/...`

```
Webhook (recording_id)
  → fetch recording → bot.id
  → fetch bot details → metadata.tenant = "globex"
  → GCS path = "globex/recordings/2025/01/22/143000-{id}/"
```

### Step 3 — Retrieval

Each recording's `metadata.json` in GCS contains `bot.metadata.tenant`:

```json
{
  "bot": {
    "id": "uuid",
    "bot_name": "Beacon",
    "metadata": { "tenant": "globex" }
  },
  "download_info": {
    "gcs_path": "globex/recordings/2025/01/22/143000-abc123/"
  }
}
```

### Missing `metadata.tenant`

- `resolveTenantFromMetadata()` returns `'default'`
- Recordings go to `recordings/` (no prefix) — legacy path
- Handles pre-migration bots and misconfigured bots gracefully

## CLI Usage

```bash
# Send bot as myco tenant (default)
shrod send "https://zoom.us/j/123"

# Send bot as globex tenant
shrod send "https://zoom.us/j/123" --tenant globex

# Override bot name (ignores tenant default)
shrod send "https://zoom.us/j/123" --tenant globex --bot-name "Custom Name"
```

The `--tenant` flag controls:
- Which bot config loads (`assets/bot-setup.{tenant}.json`)
- Bot name (from GCS `config/tenants.json`)
- `metadata.tenant` value injected into API request
- GCS path prefix for recordings

## Calendar V2 Auto-Join

Each tenant connects their Google Calendar via OAuth. Our `handleCalendarOAuth` Cloud Function handles the callback, creates a Recall V2 calendar, and saves a `calendar_id -> tenant` mapping in GCS (`config/calendars.json`).

When Recall syncs calendar events, it fires a `calendar.sync_events` webhook. Our webhook handler:
1. Looks up the tenant from the calendar-to-tenant mapping
2. Fetches changed events from `GET /api/v2/calendar-events/`
3. For events with a meeting URL and no bot: schedules a bot with tenant config
4. For cancelled events: removes the bot

Bot scheduling includes `metadata.tenant` so recordings route correctly:

```json
POST /api/v2/calendar-events/{event_id}/bot/
{
  "deduplication_key": "{meeting_url}|{start_time}",
  "bot_config": {
    "bot_name": "Beacon",
    "metadata": { "tenant": "globex" },
    "recording_config": { ... },
    "automatic_video_output": { ... }
  }
}
```

### Calendar Mapping

Stored in `gs://{bucket}/config/calendars.json`:

```json
{
  "cal_abc123": { "tenant": "myco", "email": "alex@myco.dev", "created_at": "2026-02-13" },
  "cal_def456": { "tenant": "globex", "email": "jordan@globex.io", "created_at": "2026-02-13" }
}
```

### Connecting a New Tenant Calendar

```bash
# add-tenant.sh generates the OAuth URL automatically
bash scripts/add-tenant.sh acme "Acme Bot" assets/img/acme-q85.b64.txt
# Send the printed OAuth URL to the tenant user
```

No Recall dashboard interaction needed. No manual PATCH of bot_config. The OAuth callback and sync webhook handle everything.

## Adding a New Tenant

1. **Prepare bot image** (JPEG, recommended 640x640, q85):
   ```bash
   base64 -i assets/img/newbot.jpg > assets/img/newbot.b64.txt
   ```

2. **Create bot config** — copy template, replace `b64_data`:
   ```bash
   cp assets/bot-setup.json assets/bot-setup.newtenant.json
   # Edit: replace b64_data with contents of newbot.b64.txt
   ```

3. **Register tenant** in GCS `config/tenants.json` (handled by `add-tenant.sh`):
   ```json
   "newtenant": { "bot_name": "NewBot Name", "auto_notes": ["detailed-notes", "executive-summary"] }
   ```

4. **Test**:
   ```bash
   shrod send "https://meet.google.com/test" --tenant newtenant --verbose
   ```

5. **Verify** recordings land at `newtenant/recordings/...` in GCS.

No code changes or deploys required. Tenant config is loaded from GCS at runtime (5min TTL cache).

## GCS Layout

```
gs://bucket/
├── myco/
│   ├── config/
│   │   ├── embeddings-index.json              # Hybrid RAG embeddings index
│   │   ├── knowledge-base/*.md                # Knowledge base documents
│   │   └── mcp-api-keys.json                  # API keys for HTTP mode
│   └── recordings/2025/01/22/143000-abc123/   # Alex / Atlas
│       ├── transcript.txt, transcript.json, metadata.json, ...
│       ├── notes-distilled.md                 # Generated meeting notes
│       ├── notes-detailed-notes.md
│       └── notes-executive-summary.md
├── globex/
│   ├── config/
│   │   └── ...                                # Same structure as myco
│   └── recordings/2025/01/22/143000-ghi789/   # Jordan / Beacon
├── config/
│   ├── tenants.json                            # Tenant registry (shared, runtime)
│   ├── mcp-api-keys.json                      # Shared API keys
│   └── calendars.json                         # Calendar-to-tenant mapping
└── recordings/                                 # Legacy (empty after migration)
```

See [meeting-notes.md](meeting-notes.md) for details on the notes generation system and knowledge base.

## Rate Limits (Shared)

All tenants share the same Recall.ai workspace limits:
- 60 bots/minute
- 300 calendars/minute
