# Shrod

Extremely lean CLI tool to send bots to meetings via Recall.ai.

## Features

- ✨ Minimal dependencies (commander, axios)
- 🔄 Automatic retry with exponential backoff
- 🎯 Rate limit handling (60 requests/min)
- 🖼️ Custom bot image support
- 🔑 Environment variable configuration
- 📊 JSON output support

## Installation

```bash
npm install
npm link
```

## Configuration

### Required: API Key

Set your Recall.ai API key as an environment variable:

```bash
export RECALL_API_KEY="your-api-key-here"
```

Or pass it directly via CLI flag:

```bash
shrod send <meeting-url> --api-key "your-api-key"
```

### Optional: Region

Set the API region (default: `us-west-2`):

```bash
export RECALL_REGION="us-east-1"
```

Or pass via CLI flag:

```bash
shrod send <meeting-url> --region us-east-1
```

## Usage

### Basic Usage

Send a bot to a meeting:

```bash
shrod send "https://zoom.us/j/123456789?pwd=abc123"
```

### Custom Bot Name

Specify a custom bot name:

```bash
shrod send "https://zoom.us/j/123456789" --bot-name "My Custom Bot"
```

### JSON Output

Get the full API response as JSON:

```bash
shrod send "https://zoom.us/j/123456789" --json
```

### Multi-Tenant Usage

Send a bot for a specific tenant:

```bash
shrod send "https://zoom.us/j/123456789" --tenant globex
```

Default tenant is `myco`. See [docs/multi-tenancy.md](docs/multi-tenancy.md) for details.

### All Options

```bash
shrod send "https://zoom.us/j/123456789" \
  --bot-name "My Bot" \
  --tenant myco \
  --region us-west-2 \
  --api-key "your-key" \
  --json
```

## Examples

### Zoom Meeting

```bash
shrod send "https://zoom.us/j/123456789?pwd=password"
```

### Google Meet

```bash
shrod send "https://meet.google.com/abc-defg-hij"
```

### Microsoft Teams

```bash
shrod send "https://teams.microsoft.com/l/meetup-join/..."
```

## Output

### Human-Readable (Default)

```
✓ Bot created successfully
  ID: 3fa85f64-5717-4562-b3fc-2c963f66afa6
  Bot Name: Atlas
  Meeting URL: https://zoom.us/j/123456789
  Status: BOT_CREATED
```

### JSON Format

```json
{
  "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "meeting_url": "https://zoom.us/j/123456789",
  "bot_name": "Atlas",
  "status_changes": [
    {
      "code": "BOT_CREATED",
      "message": "Bot created",
      "created_at": "2025-11-01T12:00:00Z",
      "sub_code": "SUCCESS"
    }
  ]
}
```

## Error Handling

The CLI handles various error scenarios:

- **Invalid API Key**: `Unauthorized: Invalid API key`
- **Rate Limit**: Automatically retries with exponential backoff (max 3 retries)
- **Invalid URL**: `Invalid meeting URL format`
- **Network Error**: Retries with backoff
- **Server Error (5xx)**: Retries with backoff

## Bot Configuration

The bot includes:

- **Video Recording**: MP4 format (mixed layout)
- **Transcription**: Uses meeting's built-in captions
- **Bot Image**: Custom image from `assets/send-bot-json.json`

## MCP Server

Remote MCP server for accessing recordings from Claude Desktop, Claude Code, or Cursor.

**Local dev (stdio):**
```bash
npm run mcp
# Or via Claude Code — already configured in .mcp.json
```

Tools: `list_recordings`, `get_transcript`, `get_metadata`, `get_download_url`, `create_upload_url`, `process_upload`, `generate_notes`, `import_recording`, `list_knowledge_base`, `add_knowledge_base_doc`, `remove_knowledge_base_doc`

In stdio mode, pass `tenant` as a tool parameter. In HTTP mode (Cloud Run), tenant is derived from the API key.

**Deploy to Cloud Run:**
```bash
bash scripts/deploy-mcp.sh
```

**Generate tenant API key:**
```bash
bash scripts/generate-mcp-key.sh myco "Alex"
```

**Tenant connects with:**
```json
{
  "mcpServers": {
    "schrodinger": {
      "type": "streamable-http",
      "url": "https://schrodinger-mcp-xxxxx.run.app/mcp",
      "headers": { "Authorization": "Bearer sk_myco_..." }
    }
  }
}
```

## Development

### Project Structure

```
shrod/
├── src/
│   ├── index.js           # CLI entry point
│   ├── send-bot.js        # Core API logic
│   ├── commands/           # download, transcribe, format commands
│   ├── mcp/
│   │   ├── server.mjs     # MCP server (6 tools, dual stdio/http transport)
│   │   └── stt.mjs        # Google STT v2 BatchRecognize + format converter
│   ├── transcript/         # recall-downloader, transcriber, formatter
│   └── utils/
│       ├── config.js      # Configuration + tenant helpers
│       ├── gcs.js         # GCS utilities
│       └── retry.js       # Retry logic
├── assets/
│   ├── tenants.json               # Tenant registry
│   ├── bot-setup.json             # Default bot config
│   ├── bot-setup.myco.json        # myco tenant config (Atlas)
│   └── bot-setup.globex.json     # globex tenant config (Beacon)
├── functions/
│   └── index.js           # Cloud Functions (webhook + scheduler)
├── scripts/               # Deploy, infra, migration scripts
├── Dockerfile.mcp         # Cloud Run container for MCP server
├── docs/                  # Setup guides, multi-tenancy docs
├── package.json
└── README.md
```

### Testing

```bash
# Show help
shrod --help

# Show command help
shrod send --help

# Test with dry run (requires valid meeting URL)
shrod send "https://zoom.us/j/test" --json
```

## Troubleshooting

### API Key Not Found

```
Error: RECALL_API_KEY environment variable not set
Set it using: export RECALL_API_KEY="your-api-key"
```

**Solution**: Set the `RECALL_API_KEY` environment variable or use `--api-key` flag.

### Rate Limit Exceeded

```
API error (429): Rate limit exceeded (60 requests/min). Retrying...
Attempt 1 failed: ...
Retrying in 1000ms...
```

**Solution**: The CLI automatically retries with exponential backoff. Wait for retries to complete.

### Invalid Meeting URL

```
Error: Invalid meeting URL format. Must start with http:// or https://
```

**Solution**: Ensure the meeting URL is valid and starts with `http://` or `https://`.

## API Reference

For full Recall.ai API documentation, see: [Recall.ai API Docs](https://docs.recall.ai)

## License

MIT
