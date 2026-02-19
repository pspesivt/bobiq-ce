/**
 * Format Transcripts Command Handler
 *
 * Converts transcript JSON to readable text files.
 */

const { formatAllTranscripts, formatSingleTranscript, backfillTranscripts } = require('../transcript/transcript-formatter');
const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket, getGeminiApiKey, getGeminiModelName, loadTenants } = require('../utils/config');

/**
 * Execute format command
 * @param {Object} options - Command options
 */
async function execute(options) {
  const {
    dryRun,
    force,
    backfill,
    bucket: bucketOverride,
    path: pathFilter,
    model: modelOverride,
    outputDir,
    json,
    verbose
  } = options;

  // Get bucket name
  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  // Get Gemini config
  const geminiApiKey = getGeminiApiKey();
  const geminiModelName = modelOverride || getGeminiModelName();

  // Create logger
  const logger = createLogger(verbose, json);

  try {
    // Create GCS client and bucket
    const storage = createStorageClient();
    const bucket = getBucket(storage, bucketName);

    logger.info(`Bucket: ${bucketName}`);
    logger.info(`Output: ${outputDir}`);
    logger.info(`Gemini: ${geminiApiKey ? geminiModelName : 'disabled (no API key)'}`);
    if (pathFilter) {
      logger.info(`Path filter: ${pathFilter}`);
    }
    logger.info('');

    let result;

    if (backfill) {
      // Backfill mode: scan all tenants, patch flags, reformat defaults
      const tenants = await loadTenants();
      const tenantIds = Object.keys(tenants);
      const tenantPrefixes = tenantIds.map(t => `${t}/recordings/`);

      logger.info(`Backfill mode: scanning ${tenantIds.length} tenants (${tenantIds.join(', ')})`);
      if (dryRun) logger.info('[DRY RUN] No changes will be written');
      logger.info('');

      result = await backfillTranscripts({
        bucket,
        tenantPrefixes,
        geminiApiKey,
        geminiModelName,
        dryRun,
        logger
      });

      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log('');
        console.log('='.repeat(50));
        console.log('BACKFILL SUMMARY');
        console.log('='.repeat(50));
        console.log(`Patched (flag added):  ${result.patched}`);
        console.log(`Patched (slug added):  ${result.slugPatched}`);
        console.log(`Reformatted (Gemini): ${result.reformatted}`);
        console.log(`Skipped (already ok): ${result.skipped}`);
        if (result.failed.length > 0) {
          console.log(`Failed: ${result.failed.length}`);
          result.failed.forEach(f => console.log(`  - ${f}`));
        }
      }

      process.exit(result.failed.length > 0 ? 1 : 0);

    } else if (pathFilter && !pathFilter.startsWith('recordings/')) {
      // Single folder processing
      result = await formatSingleTranscript({
        gcsPath: pathFilter,
        bucket,
        geminiApiKey,
        geminiModelName,
        localOutputDir: outputDir,
        dryRun,
        logger
      });

      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.success) {
          console.log('');
          console.log('Success!');
          console.log(`  GCS: ${result.gcsPath}`);
          console.log(`  Local: ${result.localPath}`);
        } else {
          console.error(`Failed: ${result.error}`);
        }
      }

      process.exit(result.success ? 0 : 1);

    } else {
      // Process all transcripts
      result = await formatAllTranscripts({
        bucket,
        geminiApiKey,
        geminiModelName,
        localOutputDir: outputDir,
        dryRun,
        force,
        pathFilter: pathFilter || 'recordings/',
        logger
      });

      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log('');
        console.log('='.repeat(50));
        console.log('SUMMARY');
        console.log('='.repeat(50));
        console.log(`Processed: ${result.processed}`);
        console.log(`Skipped: ${result.skipped}`);
        if (result.failed.length > 0) {
          console.log(`Failed: ${result.failed.length}`);
          result.failed.forEach(f => console.log(`  - ${f}`));
        }
      }

      process.exit(result.failed.length > 0 ? 1 : 0);
    }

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
    log: (...args) => {
      if (!json) console.log(...args);
    },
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
