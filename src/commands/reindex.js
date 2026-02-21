/**
 * Reindex Command Handler
 *
 * Rebuilds embeddings index for tenant meetings.
 * Backfills topics into transcript frontmatter when missing.
 *
 * Usage:
 *   shrod reindex --tenant myco                                   # full reindex
 *   shrod reindex --tenant myco --date 2026-02                    # single month
 *   shrod reindex --tenant myco --from 2026-01-15 --to 2026-02-15 # date range
 *   shrod reindex --tenant myco -- 2026/02/19/150516-abc          # specific paths
 */

const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket, getGeminiApiKey, getGeminiModelName } = require('../utils/config');

/**
 * Execute reindex command
 * @param {string[]} paths - Specific recording paths (variadic arg)
 * @param {Object} options - Command options
 */
async function execute(paths, options) {
  const {
    tenant,
    bucket: bucketOverride,
    dryRun,
    json,
    verbose,
    date,
    from: dateFrom,
    to: dateTo,
    skipNormalize,
  } = options;

  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  const geminiApiKey = getGeminiApiKey();
  if (!geminiApiKey) {
    console.error('Error: GEMINI_API_KEY required for reindexing');
    console.error('Set GEMINI_API_KEY in .env');
    process.exit(1);
  }

  // Validate filter options
  const hasFilterPaths = paths && paths.length > 0;
  const hasDateFilter = !!(date || dateFrom);
  if (hasFilterPaths && hasDateFilter) {
    console.error('Error: Cannot combine specific paths with --date/--from/--to filters');
    process.exit(1);
  }
  if (date && (dateFrom || dateTo)) {
    console.error('Error: --date and --from/--to are mutually exclusive');
    process.exit(1);
  }
  if (dateTo && !dateFrom) {
    console.error('Error: --to requires --from');
    process.exit(1);
  }

  const logger = createLogger(verbose, json);
  const storage = createStorageClient();
  const bucket = getBucket(storage, bucketName);

  // Dynamic imports for ESM modules
  const { reindexTenant } = await import('../core/reindex.mjs');
  const { listSubdirs } = await import('../core/recordings.mjs');

  logger.info(`Bucket: ${bucket.name}`);
  logger.info(`Tenant: ${tenant}`);
  logger.info(`Model: ${getGeminiModelName()}`);
  if (dryRun) logger.info('[DRY RUN] No changes will be written');
  if (date) logger.info(`Date filter: ${date}`);
  if (dateFrom) logger.info(`Date range: ${dateFrom} to ${dateTo || 'today'}`);
  if (hasFilterPaths) logger.info(`Specific paths: ${paths.join(', ')}`);
  if (skipNormalize) logger.info('Participant normalization: SKIPPED');
  logger.info('');

  try {
    const result = await reindexTenant({
      bucket,
      tenant,
      geminiApiKey,
      geminiModelName: getGeminiModelName(),
      dryRun,
      logger,
      listAllRecordings,
      listSubdirs,
      filterPaths: hasFilterPaths ? paths : undefined,
      date,
      dateFrom,
      dateTo,
      normalizeParticipantsFlag: !skipNormalize,
    });

    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log('');
      console.log('='.repeat(50));
      console.log('REINDEX SUMMARY');
      console.log('='.repeat(50));
      console.log(`Total recordings: ${result.total}`);
      console.log(`Indexed: ${result.indexed}`);
      console.log(`Backfilled (topics added): ${result.backfilled}`);
      console.log(`Skipped (no transcript): ${result.skipped}`);
      console.log(`Failed: ${result.failed.length}`);
      console.log(`Topic vocabulary size: ${result.topicsVocabulary}`);
      if (result.participantsNormalized > 0 || result.participantsFiltered > 0) {
        console.log(`Participants normalized: ${result.participantsNormalized}`);
        console.log(`Participants filtered (bots/junk): ${result.participantsFiltered}`);
      }
      if (result.failed.length > 0) {
        console.log('\nFailures:');
        for (const f of result.failed) {
          console.log(`  - ${f}`);
        }
      }
    }

    process.exit(result.failed.length > 0 ? 1 : 0);
  } catch (error) {
    if (json) {
      console.error(JSON.stringify({ error: error.message }, null, 2));
    } else {
      console.error(`Error: ${error.message}`);
      if (verbose) console.error(error.stack);
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * List all recording paths under a tenant prefix.
 * Walks year/month/day levels to find recording directories.
 * Returns array of paths like "2026/02/15/140000-abc123".
 */
async function listAllRecordings(bucket, prefix, listSubdirs) {
  const recordings = [];

  const years = await listSubdirs(bucket, prefix);
  for (const year of years) {
    const months = await listSubdirs(bucket, `${prefix}${year}/`);
    for (const month of months) {
      const days = await listSubdirs(bucket, `${prefix}${year}/${month}/`);
      for (const day of days) {
        const recs = await listSubdirs(bucket, `${prefix}${year}/${month}/${day}/`);
        for (const rec of recs) {
          recordings.push(`${year}/${month}/${day}/${rec}`);
        }
      }
    }
  }

  return recordings;
}

/**
 * Create logger with verbosity support
 */
function createLogger(verbose, json) {
  return {
    log: (...args) => { if (!json) console.log(...args); },
    info: (...args) => { if (!json) console.log(...args); },
    warn: (...args) => { if (!json) console.warn(...args); },
    error: (...args) => { if (!json) console.error(...args); },
    debug: (...args) => { if (verbose && !json) console.log('[DEBUG]', ...args); },
  };
}

module.exports = { execute };
