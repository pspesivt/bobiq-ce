/**
 * Bot Config Command Handler
 *
 * Merge a JSON file into a tenant's GCS bot configuration.
 *
 * Usage:
 *   shrod bot-config <json-file> --tenant myco [--image <path.jpg>] [--dry-run] [--verbose]
 */

const fs = require('fs');
const path = require('path');
const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket, deepMerge } = require('../utils/config');

/**
 * Execute bot-config command
 * @param {string} jsonFile - Path to JSON file with config overrides
 * @param {Object} options - Command options
 */
async function execute(jsonFile, options) {
  const {
    tenant,
    image,
    bucket: bucketOverride,
    dryRun,
    verbose,
  } = options;

  // Validate bucket
  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  // Read JSON file
  const resolvedPath = path.resolve(jsonFile);
  if (!fs.existsSync(resolvedPath)) {
    console.error(`Error: JSON file not found: ${resolvedPath}`);
    process.exit(1);
  }

  let overrides;
  try {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    overrides = JSON.parse(raw);
  } catch (err) {
    console.error(`Error: Invalid JSON in ${resolvedPath}: ${err.message}`);
    process.exit(1);
  }

  // Dynamic import for ESM core module
  const { loadBotConfig, mergeBotConfig, imageFileToBase64 } = await import('../core/bot-config.mjs');

  // If --image provided, convert and inject into overrides
  if (image) {
    const resolvedImage = path.resolve(image);
    try {
      const b64 = imageFileToBase64(resolvedImage);
      // Inject into overrides payload
      if (!overrides.automatic_video_output) {
        overrides.automatic_video_output = {};
      }
      if (!overrides.automatic_video_output.in_call_recording) {
        overrides.automatic_video_output.in_call_recording = {};
      }
      overrides.automatic_video_output.in_call_recording.kind = 'jpeg';
      overrides.automatic_video_output.in_call_recording.b64_data = b64;

      if (verbose) {
        console.log(`Image: ${resolvedImage} (${b64.length} chars base64)`);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  }

  const storage = createStorageClient();
  const bucket = getBucket(storage, bucketName);

  try {
    // Load current config
    const current = await loadBotConfig(bucket, tenant);

    if (verbose) {
      console.log(`Bucket: ${bucketName}`);
      console.log(`Tenant: ${tenant}`);
      console.log(`Source: ${resolvedPath}`);
      console.log(`Current config top-level keys: ${Object.keys(current).join(', ')}`);
      console.log(`Override top-level keys: ${Object.keys(overrides).join(', ')}`);
    }

    // Show what will change
    const changedKeys = Object.keys(overrides);
    console.log(`Merging ${changedKeys.length} top-level key(s): ${changedKeys.join(', ')}`);

    if (dryRun) {
      console.log('[DRY RUN] Preview of merged config:');
      const preview = deepMerge(current, overrides);
      // Print with truncated b64 data for readability
      const previewStr = JSON.stringify(preview, (key, value) => {
        if (key === 'b64_data' && typeof value === 'string' && value.length > 100) {
          return value.substring(0, 100) + `... [${value.length} chars]`;
        }
        return value;
      }, 2);
      console.log(previewStr);
      process.exit(0);
    }

    // Merge and save
    const { merged } = await mergeBotConfig(bucket, tenant, overrides);

    console.log(`Saved to ${tenant}/config/bot-setup.json`);
    if (verbose) {
      console.log(`Merged config has ${Object.keys(merged).length} top-level keys`);
    }

    process.exit(0);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    if (verbose) console.error(error.stack);
    process.exit(1);
  }
}

module.exports = { execute };
