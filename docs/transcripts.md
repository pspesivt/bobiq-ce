# Transcript Processing

Download, transcribe, and format meeting recordings from Recall.ai.

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

Copy `.env.example` to `.env` and set:

```bash
# Required
RECALL_API_KEY=your-recall-api-key
GCP_PROJECT=your-gcp-project-id
GCS_BUCKET_NAME=your-bucket-name

# Optional
GCS_CREDENTIALS_FILE=/path/to/service-account.json  # For account switching
GEMINI_API_KEY=your-gemini-api-key                  # For AI title/summary
GEMINI_MODEL_NAME=gemini-2.5-flash-lite                  # Default model
```

### 3. Initialize GCS bucket

```bash
./scripts/init-infra.sh
```

Creates bucket if not exists, sets 90-day lifecycle policy.

## Commands

### Download recordings

Download all Recall.ai recordings to GCS:

```bash
shrod download [options]

Options:
  --dry-run       List recordings without downloading
  --no-delete     Skip Recall.ai deletion after upload
  --bucket <name> Override GCS_BUCKET_NAME
  --json          Output as JSON
  --verbose       Debug logging
```

### Trigger transcription

Trigger async transcription for recordings missing transcripts:

```bash
shrod transcribe [options]

Options:
  --dry-run          List recordings needing transcription
  --language <code>  Language code (default: auto)
  --json             Output as JSON
  --verbose          Debug logging
```

### Format transcripts

Convert transcript JSON to readable text with YAML frontmatter:

```bash
shrod format [options]

Options:
  --dry-run          Preview without writing
  --force            Overwrite existing files
  --bucket <name>    Override GCS_BUCKET_NAME
  --path <gcs-path>  Process single folder
  --model <name>     Gemini model override
  --output-dir <dir> Local output (default: ./transcripts)
  --json             Output as JSON
  --verbose          Debug logging
```

## Workflow

Typical processing flow:

```bash
# 1. Download recordings to GCS
shrod download

# 2. Trigger transcription (if needed)
shrod transcribe

# 3. Format transcripts
shrod format
```

## Output format

Formatted transcripts include YAML frontmatter:

```yaml
---
title: Weekly Team Standup
type: Zoom Meeting
date: 2025-01-12T14:30:00Z
duration: 45m 32s
participants:
  - John Doe (host)
  - Jane Smith
summary: "Team discussed sprint progress and blockers."
---

[00:00:12] John Doe: Good morning everyone...

[00:01:45] Jane Smith: Thanks John...
```

## GCS structure

Recordings are stored under tenant-prefixed paths:

```
gs://bucket/{tenant}/recordings/YYYY/MM/DD/HHmmss-{recording-id}/
├── metadata.json      # Download info (includes bot.metadata.tenant)
├── video.mp4          # Recording
├── audio.mp3          # Audio only
├── transcript.json    # Raw Recall.ai format
├── participants.json  # Participant list
└── transcript.txt     # Formatted output
```

Example paths:
- `myco/recordings/2025/01/22/143000-abc123/` (Alex / Atlas)
- `globex/recordings/2025/01/22/143000-ghi789/` (Jordan / Beacon)

Use `--path` with tenant prefix to process specific tenants:

```bash
shrod format --path myco/recordings/     # Format myco recordings
shrod format --path globex/recordings/  # Format globex recordings
```

## Account switching

Set `GCS_CREDENTIALS_FILE` in `.env` to use a different service account:

```bash
GCS_CREDENTIALS_FILE=/path/to/other-project-sa.json
```

Credentials priority:
1. `GCS_CREDENTIALS_FILE` (project-specific)
2. `GOOGLE_APPLICATION_CREDENTIALS` (system-wide)
3. Application Default Credentials (`gcloud auth`)
