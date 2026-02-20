# Deployment: Meeting Notes on Cloud Run

Upgrade the Cloud Run MCP server to support `generate_notes` with protocol templates and RAG.

**Prerequisite:** MCP server already deployed via `scripts/deploy-mcp.sh` (see [deployment-upgrade.md](deployment-upgrade.md) for initial setup).

---

## Pre-Flight Checks

- [ ] All code changes committed and pushed
- [ ] `.gcloudignore` contains `!assets/protocols/*.md` negation (protocol templates must be in build context)
- [ ] `assets/protocols/` has at least: `distilled.md`, `detailed-notes.md`, `executive-summary.md`
- [ ] Note: `assets/protocols/` is the filesystem fallback layer. GCS protocols (`config/protocols/` for global, `{tenant}/config/protocols/` for tenant) take precedence at runtime.
- [ ] `GEMINI_API_KEY` is in Secret Manager: `gcloud secrets versions access latest --secret=GEMINI_API_KEY --project="$GCP_PROJECT" | head -c 5`
- [ ] `.env` has `GCP_PROJECT`, `GCS_BUCKET_NAME` set

---

## Step 1: Verify Protocol Templates in Build Context

The `.gcloudignore` has `*.md` which would exclude protocol templates. The negation `!assets/protocols/*.md` overrides this.

Verify:

```bash
# List what gcloud would upload (protocols should be included)
grep -n 'protocols' .gcloudignore
# Should show: !assets/protocols/*.md

# Confirm templates exist
ls assets/protocols/*.md
```

---

## Step 2: Deploy to Cloud Run

```bash
bash scripts/deploy-mcp.sh
```

This builds the container with `gcloud builds submit` and deploys to Cloud Run.

**Verify deployment:**

```bash
# Service running
gcloud run services describe schrodinger-mcp \
  --project="$GCP_PROJECT" \
  --region="${GCS_LOCATION:-us-west1}" \
  --format='value(status.conditions[0].status)'
# Should print: True

# Get service URL
URL=$(gcloud run services describe schrodinger-mcp \
  --project="$GCP_PROJECT" \
  --region="${GCS_LOCATION:-us-west1}" \
  --format='value(status.url)')
echo "$URL"
```

---

## Step 3: Verify Health

```bash
curl -s "$URL/health" | python3 -m json.tool
```

Should return:
```json
{
  "status": "ok",
  "mode": "http",
  "sessions": 0
}
```

---

## Step 4: Test `generate_notes` via MCP Client

Using Claude Code or any MCP client configured with the service URL and API key:

1. Call `generate_notes` with a recording that has `transcript.txt`:
   - Protocol: `distilled`
   - Verify it generates `notes-distilled.md` and indexes the meeting

2. Call `generate_notes` again with protocol: `detailed-notes`:
   - Verify it auto-generates distilled prerequisite if missing
   - Verify RAG context is included (check for `[RAG]` in output)

3. Call `list_recordings` to verify other tools still work

---

## Step 5: Verify Protocol Templates Inside Container

If `generate_notes` returns "Unknown protocol", the templates are missing from the image.

Debug:

```bash
# Check what's in the built image
gcloud run services describe schrodinger-mcp \
  --project="$GCP_PROJECT" \
  --region="${GCS_LOCATION:-us-west1}" \
  --format='value(spec.template.spec.containers[0].image)'

# Pull and inspect
docker pull <image-url>
docker run --rm <image-url> ls /app/assets/protocols/
# Should list: distilled.md  detailed-notes.md  executive-summary.md
```

If empty, the `.gcloudignore` fix didn't take effect. Verify the negation rule is present and rebuild.

**Note:** If `generate_notes` returns "Unknown protocol" and you have protocols in GCS, verify the GCS files exist at the correct paths (`config/protocols/{name}.md` for global or `{tenant}/config/protocols/{name}.md` for tenant-specific). Filesystem protocols in `assets/protocols/` are only the fallback layer — GCS protocols take precedence at runtime.

---

## Rollback

Redeploy previous version:

```bash
git stash
bash scripts/deploy-mcp.sh
git stash pop
```

---

## Post-Deploy Checklist

- [ ] Health endpoint returns `{"status":"ok"}`
- [ ] `generate_notes` with protocol=distilled works
- [ ] `generate_notes` with protocol=detailed-notes auto-generates distilled prerequisite
- [ ] `generate_notes` returns "Unknown protocol" error for invalid protocol names
- [ ] Other MCP tools (list_recordings, get_transcript) still function
- [ ] Notes files appear at `{tenant}/recordings/.../notes-{protocol}.md` in GCS
