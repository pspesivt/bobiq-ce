/**
 * Download Recordings Command Handler
 *
 * Downloads all Recall.ai recordings to GCS.
 */

const { downloadAllRecordings } = require('../transcript/recall-downloader');
const { createStorageClient, getBucket } = require('../utils/gcs');
const { getApiKey, getGcsBucket } = require('../utils/config');

/**
 * Execute download command
 * @param {Object} options - Command options
 */
async function execute(options) {
  const { dryRun, delete: shouldDelete, bucket: bucketOverride, json, verbose } = options;

  // Get API key
  const apiKey = options.apiKey || getApiKey();
  if (!apiKey) {
    process.exit(1);
  }

  // Get bucket name
  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  // Create logger
  const logger = createLogger(verbose, json);

  try {
    // Create GCS client and bucket
    const storage = createStorageClient();
    const bucket = getBucket(storage, bucketName);

    logger.info(`Bucket: ${bucketName}`);
    logger.info(`Delete after upload: ${shouldDelete}`);
    logger.info('');

    // Execute download
    const result = await downloadAllRecordings({
      apiKey,
      bucket,
      dryRun,
      deleteAfterUpload: shouldDelete,
      logger
    });

    // Output result
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log('');
      console.log('='.repeat(50));
      console.log('SUMMARY');
      console.log('='.repeat(50));
      console.log(`Processed (new): ${result.processed}`);
      console.log(`Updated: ${result.updated}`);
      console.log(`Skipped: ${result.skipped}`);
      console.log(`Deleted from Recall: ${result.deleted}`);
      if (result.failed.length > 0) {
        console.log(`Failed: ${result.failed.length}`);
        result.failed.forEach(id => console.log(`  - ${id}`));
      }
    }

    process.exit(result.failed.length > 0 ? 1 : 0);

  } catch (error) {
    if (json) {
      console.error(JSON.stringify({ error: error.message }, null, 2));
    } else {
      console.error(`Error: ${error.message}`);
      if (verbose) {
        console.error(error.stack);
      }
    }
    process.exit(1);
  }
}

/**
 * Create logger with verbosity support
 */
function createLogger(verbose, json) {
  return {
    info: (...args) => {
      if (!json) console.log(...args);
    },
    warn: (...args) => {
      if (!json) console.warn(...args);
    },
    error: (...args) => {
      if (!json) console.error(...args);
    },
    debug: (...args) => {
      if (verbose && !json) console.log('[DEBUG]', ...args);
    }
  };
}

module.exports = { execute };
