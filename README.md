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

### All Options

```bash
shrod send "https://zoom.us/j/123456789" \
  --bot-name "My Bot" \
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
  Bot Name: Meeting Notetaker
  Meeting URL: https://zoom.us/j/123456789
  Status: BOT_CREATED
```

### JSON Format

```json
{
  "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "meeting_url": "https://zoom.us/j/123456789",
  "bot_name": "Meeting Notetaker",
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

## Development

### Project Structure

```
shrod/
├── src/
│   ├── index.js           # CLI entry point
│   ├── send-bot.js        # Core API logic
│   └── utils/
│       ├── config.js      # Configuration helpers
│       └── retry.js       # Retry logic
├── assets/
│   └── send-bot-json.json # Bot image config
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
