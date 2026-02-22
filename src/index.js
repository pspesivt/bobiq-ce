#!/usr/bin/env node

// Load environment variables from .env file
require('dotenv').config();

const { Command } = require('commander');
const { sendBot } = require('./send-bot');
const { getApiKey, getRegion, getGcsBucket, getGeminiModelName } = require('./utils/config');

const program = new Command();

program
  .name('shrod')
  .description('CLI tool for Recall.ai bot management and transcript processing')
  .version('1.0.0');

program
  .command('send <meeting-url>')
  .description('Send a bot to join a meeting')
  .option('--bot-name <name>', 'Bot display name (overrides tenant default)')
  .option('--tenant <id>', 'Tenant identifier (myco, globex, etc.)', 'myco')
  .option('--region <region>', 'API region (us-west-2 or us-east-1)', getRegion())
  .option('--api-key <key>', 'Recall.ai API key (overrides RECALL_API_KEY env var)')
  .option('--json', 'Output response as JSON')
  .option('--verbose', 'Enable verbose logging for debugging')
  .action(async (meetingUrl, options) => {
    try {
      // Get API key from option or environment
      const apiKey = options.apiKey || getApiKey();
      if (!apiKey) {
        process.exit(1);
      }

      // Send bot
      const response = await sendBot({
        meetingUrl,
        apiKey,
        botName: options.botName,
        tenant: options.tenant,
        region: options.region,
        verbose: options.verbose
      });

      // Output result
      if (options.json) {
        console.log(JSON.stringify(response, null, 2));
      } else {
        console.log(`✓ Bot created successfully`);
        console.log(`  ID: ${response.id}`);
        console.log(`  Bot Name: ${response.bot_name}`);

        // Handle meeting_url being either string or object
        const meetingUrl = typeof response.meeting_url === 'string'
          ? response.meeting_url
          : JSON.stringify(response.meeting_url);
        console.log(`  Meeting URL: ${meetingUrl}`);

        if (response.status_changes && response.status_changes.length > 0) {
          const latestStatus = response.status_changes[response.status_changes.length - 1];
          console.log(`  Status: ${latestStatus.code}`);
        }
      }

      // Verbose output
      if (options.verbose && !options.json) {
        console.log('\n--- Full Response ---');
        console.log(JSON.stringify(response, null, 2));
      }

      process.exit(0);
    } catch (error) {
      // Error handling
      if (options.json) {
        console.error(JSON.stringify({ error: error.message }, null, 2));
      } else {
        console.error(`✗ Error: ${error.message}`);

        // Verbose error details
        if (options.verbose) {
          console.error('\n--- Error Details ---');
          if (error.response && error.response.data) {
            console.error('Response data:', JSON.stringify(error.response.data, null, 2));
          }
          if (error.stack) {
            console.error('Stack trace:', error.stack);
          }
        }
      }
      process.exit(1);
    }
  });

// Download recordings command
program
  .command('download')
  .description('Download all Recall.ai recordings to GCS')
  .option('--dry-run', 'List recordings without downloading')
  .option('--no-delete', 'Skip Recall.ai deletion after upload')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--api-key <key>', 'Override RECALL_API_KEY env var')
  .option('--json', 'Output as JSON')
  .option('--verbose', 'Enable debug logging')
  .action(async (options) => {
    const { execute } = require('./commands/download-recordings');
    await execute(options);
  });

// Transcribe recordings command
program
  .command('transcribe')
  .description('Trigger async transcription for Recall.ai recordings')
  .option('--dry-run', 'List recordings needing transcription')
  .option('--language <code>', 'Language code', 'auto')
  .option('--api-key <key>', 'Override RECALL_API_KEY env var')
  .option('--json', 'Output as JSON')
  .option('--verbose', 'Enable debug logging')
  .action(async (options) => {
    const { execute } = require('./commands/transcribe-recordings');
    await execute(options);
  });

// Format transcripts command
program
  .command('format')
  .description('Format transcript JSON to readable text files')
  .option('--dry-run', 'Preview without writing')
  .option('--force', 'Overwrite existing files')
  .option('--backfill', 'Scan all tenants, add ai_generated flag, reformat default-title transcripts')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--path <gcs-path>', 'Process single folder')
  .option('--model <name>', 'Gemini model override', getGeminiModelName())
  .option('--output-dir <dir>', 'Local output directory', './transcripts')
  .option('--json', 'Output as JSON')
  .option('--verbose', 'Enable debug logging')
  .action(async (options) => {
    const { execute } = require('./commands/format-transcripts');
    await execute(options);
  });

// Generate meeting notes command
program
  .command('notes [recording-path]')
  .description('Generate AI meeting notes (single recording or --backfill all)')
  .option('--protocol <name>', 'Protocol (distilled, detailed-notes, executive-summary)', 'detailed-notes')
  .option('--tenant <id>', 'Tenant identifier', 'myco')
  .option('--backfill', 'Generate distilled notes + index ALL recordings missing them')
  .option('--force', 'Overwrite existing notes and re-index (use with --backfill)')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--context <text>', 'Additional context for the prompt')
  .option('--dry-run', 'Preview what would be generated without writing')
  .option('--json', 'Output as JSON')
  .option('--verbose', 'Enable debug logging')
  .action(async (recordingPath, options) => {
    const { execute } = require('./commands/generate-notes');
    await execute(recordingPath, options);
  });

// Delete recordings command
program
  .command('delete <recording-path...>')
  .description('Delete recordings from GCS and embeddings index')
  .option('--tenant <id>', 'Tenant identifier', 'myco')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--dry-run', 'Preview without deleting')
  .option('--json', 'Output as JSON')
  .action(async (recordingPaths, options) => {
    const { execute } = require('./commands/delete-recording');
    await execute(recordingPaths, options);
  });

// Reindex embeddings
program
  .command('reindex')
  .description('Rebuild embeddings index for tenant meetings (backfills topics into frontmatter)')
  .argument('[paths...]', 'Specific recording paths to reindex')
  .option('--tenant <id>', 'Tenant identifier', 'myco')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--date <date>', 'Filter by date (YYYY, YYYY-MM, YYYY-MM-DD)')
  .option('--from <date>', 'Range start (YYYY-MM-DD)')
  .option('--to <date>', 'Range end (YYYY-MM-DD)')
  .option('--dry-run', 'Preview without writing')
  .option('--skip-normalize', 'Skip participant normalization')
  .option('--json', 'JSON output')
  .option('--verbose', 'Verbose logging')
  .action(async (paths, options) => {
    const { execute } = require('./commands/reindex');
    await execute(paths, options);
  });

// Update bot configuration
program
  .command('bot-config <json-file>')
  .description('Update bot configuration by merging a JSON file into GCS config')
  .option('--tenant <id>', 'Tenant identifier', 'myco')
  .option('--image <path>', 'JPG image file for bot avatar')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--dry-run', 'Preview changes without saving')
  .option('--verbose', 'Enable debug logging')
  .action(async (jsonFile, options) => {
    const { execute } = require('./commands/bot-config');
    await execute(jsonFile, options);
  });

// Import from Fireflies
program
  .command('import-fireflies')
  .description('Batch import meetings from Fireflies.ai')
  .option('--tenant <id>', 'Tenant identifier', 'myco')
  .option('--api-key <key>', 'Fireflies API key (required)')
  .option('--owner <email>', 'Filter by organizer email')
  .option('--concurrency <n>', 'Parallel workers', '3')
  .option('--no-media', 'Skip audio/video downloads')
  .option('--dry-run', 'Preview without importing')
  .option('--limit <n>', 'Process first N meetings only')
  .option('--from-date <date>', 'Filter by start date (YYYY-MM-DD)')
  .option('--to-date <date>', 'Filter by end date (YYYY-MM-DD)')
  .option('--bucket <name>', 'Override GCS bucket', getGcsBucket())
  .option('--verbose', 'Enable debug logging')
  .action(async (options) => {
    const { execute } = require('./commands/import-fireflies');
    await execute(options);
  });

// Parse arguments
program.parse(process.argv);

// Show help if no command provided
if (!process.argv.slice(2).length) {
  program.help();
}
