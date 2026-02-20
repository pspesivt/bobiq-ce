# Schrodinger

Meeting recording bot platform: CLI + Cloud Functions + MCP server. Multi-tenant.

## Project Structure

```
src/
  index.js                 CLI entrypoint (CJS)
  mcp/
    server.mjs             MCP server — 11 tools, dual stdio/http transport (ESM)
    notes.mjs              Notes generation pipeline — shared by MCP + CLI (ESM)
    stt.mjs                Google STT v2 BatchRecognize (ESM)
    protocols.mjs          Protocol loader + template renderer, GCS-backed with filesystem fallback (ESM)
    rag.mjs                RAG abstraction: indexing, retrieval, knowledge base (ESM)
  transcript/
    recall-downloader.js   Download recordings from Recall.ai to GCS (CJS)
    transcript-formatter.js Format transcript JSON → transcript.txt with Gemini (CJS)
  utils/
    config.js              Environment config, tenant registry (CJS)
    gcs.js                 GCS client factory (CJS)
    embeddings.js          Embedding generation, similarity scoring, hybrid RAG utils (CJS)
assets/
  protocols/               Meeting notes protocol templates (bundled fallback; runtime loads from GCS)
    distilled.md           Foundation: compressed notes + topic extraction
    detailed-notes.md      6-step exhaustive notes
    executive-summary.md   One-page summary
  tenants.json             Seed file for init-infra.sh (runtime config in GCS)
  bot-setup.*.json         Per-tenant bot configuration
functions/                 Cloud Functions (webhook, calendar OAuth, scheduler, GCS notes trigger)
docs/                      Documentation
```

## Module System

CJS project (no `"type": "module"` in package.json). MCP server files use `.mjs` for ESM. ESM files import CJS modules via `createRequire()`. Never import ESM from CJS.

## MCP Server Tools

| # | Tool | Purpose |
|---|------|---------|
| 1 | `list_recordings` | List recordings filtered by date |
| 2 | `get_transcript` | Fetch transcript.txt (or raw JSON fallback) |
| 3 | `get_metadata` | Fetch metadata.json |
| 4 | `get_download_url` | Signed download URL (15min expiry) |
| 5 | `create_upload_url` | Signed upload URL for recording files |
| 6 | `process_upload` | STT v2 transcription + formatting pipeline |
| 7 | `generate_notes` | Meeting notes generation with hybrid RAG |
| 8 | `list_knowledge_base` | List tenant KB documents |
| 9 | `add_knowledge_base_doc` | Add/update KB document |
| 10 | `remove_knowledge_base_doc` | Remove KB document |
| 11 | `import_recording` | Import meeting with pre-existing transcript |

## GCS Storage Layout

```
config/
  tenants.json                         Tenant registry (shared, runtime)
  calendars.json                       Calendar-to-tenant mapping
  protocols/*.md                       Protocol templates (global overrides)
{tenant}/
  config/
    protocols/*.md                     Tenant-specific protocol overrides
    embeddings-index.json              Hybrid RAG embeddings index
    knowledge-base/
      soul.md                          AI personality (-> Gemini systemInstruction)
      principal.md                     Human owner profile (reference data)
      *.md                             Other KB documents
    mcp-api-keys.json                  API keys for HTTP mode auth
  recordings/YYYY/MM/DD/HHmmss-{id}/
    video.mp4, audio.mp3
    transcript.json, transcript.txt
    metadata.json, participants.json
    notes-distilled.md                 Distilled meeting notes
    notes-detailed-notes.md            Detailed meeting notes
    notes-executive-summary.md         Executive summary
```

## Key Documentation

- [Meeting Notes System](docs/meeting-notes.md) — protocols, RAG, knowledge base, adding new protocols, swapping RAG implementation
- [Transcript Processing](docs/transcripts.md) — CLI commands, output format
- [Multi-Tenancy](docs/multi-tenancy.md) — tenant routing, bot config, calendar integration
- [Automation Setup](docs/automation-setup.md) — webhook pipeline, Cloud Functions
- [Deployment Upgrade](docs/deployment-upgrade.md) — multi-tenancy migration steps
- [Deploy Notes](docs/deploy-notes.md) — Cloud Run upgrade for meeting notes

## Environment Variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `RECALL_API_KEY` | CLI/Functions | Recall.ai API key |
| `GCS_BUCKET_NAME` | All | GCS bucket name |
| `GCP_PROJECT` | STT/Functions | GCP project ID |
| `GEMINI_API_KEY` | Formatting/Notes | Gemini API key |
| `GEMINI_MODEL_NAME` | No | Override model for transcript formatting (default: gemini-2.5-flash-lite) |
| `GEMINI_NOTES_MODEL` | No | Override model for all notes protocols |
| `GCS_CREDENTIALS_FILE` | No | Path to service account JSON |
| `MCP_TRANSPORT` | No | Set to `http` for Cloud Run mode (default: stdio) |

## Cloud Functions

| Function | Trigger | Purpose |
|----------|---------|---------|
| `handleRecallWebhook` | HTTP (public) | Recall.ai webhook handler |
| `handleCalendarOAuth` | HTTP (public) | Google OAuth callback for Calendar V2 |
| `processNewRecordings` | HTTP (Cloud Scheduler) | Catch missed recordings every 4h |
| `generateNotesOnTranscript` | Eventarc GCS object.finalize | Auto-generate notes when transcript.txt is written |

## Tenant Config (GCS `config/tenants.json`)

Tenant registry lives in GCS at `config/tenants.json` (bucket root, shared across tenants). Loaded at runtime with 5min TTL cache — no redeployment needed for tenant changes.

`assets/tenants.json` is the seed file used by `init-infra.sh` for fresh setups.

Each tenant has `bot_name` and optional `auto_notes` (list of additional protocols to auto-generate after transcript formatting). `distilled` is always generated regardless of config.

```json
{
  "myco": {
    "bot_name": "Atlas",
    "auto_notes": ["detailed-notes", "executive-summary"]
  }
}
```
