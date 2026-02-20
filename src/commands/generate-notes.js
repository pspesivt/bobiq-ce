/**
 * Generate Notes Command Handler
 *
 * Two modes:
 * - Single recording: shrod notes 2026/02/15/140000-abc123 --tenant myco
 * - Backfill: shrod notes --backfill --tenant myco (distilled notes + index for all recordings)
 */

const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket, getGeminiApiKey } = require('../utils/config');

const PATH_RE = /^\d{4}\/\d{2}\/\d{2}\/\d{6}-[\w-]+$/;

/**
 * Execute notes command
 * @param {string|undefined} recordingPath - Recording path (single mode) or undefined (backfill)
 * @param {Object} options - Command options
 */
async function execute(recordingPath, options) {
  const {
    protocol: protocolName,
    tenant,
    backfill,
    force,
    bucket: bucketOverride,
    context,
    dryRun,
    json,
    verbose,
  } = options;

  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  const geminiApiKey = getGeminiApiKey();
  if (!geminiApiKey) {
    console.error('Error: GEMINI_API_KEY required for notes generation');
    console.error('Set GEMINI_API_KEY in .env');
    process.exit(1);
  }

  const logger = createLogger(verbose, json);
  const storage = createStorageClient();
  const bucket = getBucket(storage, bucketName);

  /** Read text file from GCS, return string or null. */
  async function readGcsText(path) {
    try {
      const [content] = await bucket.file(path).download();
      return content.toString();
    } catch {
      return null;
    }
  }

  // Dynamic import for ESM modules
  const { generateNotes } = await import('../core/notes.mjs');
  const { getProtocol } = await import('../core/protocols.mjs');

  try {
    if (backfill) {
      await executeBackfill({ bucket, tenant, geminiApiKey, dryRun, force, json, logger, readGcsText, generateNotes });
    } else {
      if (!recordingPath) {
        console.error('Error: recording-path required (or use --backfill)');
        console.error('Usage: shrod notes <YYYY/MM/DD/HHmmss-id> [options]');
        process.exit(1);
      }
      if (!PATH_RE.test(recordingPath)) {
        console.error(`Error: Invalid recording_path format. Expected YYYY/MM/DD/HHmmss-{id}, got: ${recordingPath}`);
        process.exit(1);
      }

      await executeSingle({
        bucket, tenant, recordingPath, geminiApiKey,
        protocol: protocolName, context, dryRun, force, json, logger, readGcsText, generateNotes, getProtocol,
      });
    }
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
// Single recording mode
// ---------------------------------------------------------------------------

async function executeSingle({
  bucket, tenant, recordingPath, geminiApiKey,
  protocol, context, dryRun, force, json, logger, readGcsText, generateNotes, getProtocol,
}) {
  const protocolDef = await getProtocol(protocol, bucket, tenant);
  const meta = protocolDef?.meta || {};
  const modelName = process.env.GEMINI_NOTES_MODEL || meta.model || 'gemini-3-flash-preview';

  logger.info(`Bucket: ${bucket.name}`);
  logger.info(`Tenant: ${tenant}`);
  logger.info(`Protocol: ${protocol}`);
  logger.info(`Model: ${modelName}${meta.thinking_level ? ` (thinking: ${meta.thinking_level})` : ''}`);
  if (meta.rag) {
    const ragParts = [`RAG: top_k=${meta.top_k || 10}`, `max_tokens=${meta.max_context_tokens || 30000}`];
    if (meta.min_score) ragParts.push(`min_score=${meta.min_score}`);
    if (meta.require_overlap) ragParts.push('require_overlap');
    logger.info(ragParts.join(', '));
  }
  logger.info(`Recording: ${recordingPath}`);
  if (dryRun) logger.info('[DRY RUN]');
  logger.info('');

  if (dryRun) {
    // Check what would happen
    const prefix = `${tenant}/recordings/${recordingPath}/`;
    const hasTxt = await readGcsText(`${prefix}transcript.txt`);
    if (!hasTxt) {
      logger.info('No transcript.txt found — nothing to generate.');
      process.exit(0);
    }
    const notesFile = `notes-${protocol}.md`;
    const existing = await readGcsText(`${prefix}${notesFile}`);
    if (existing) {
      logger.info(`${notesFile} already exists — would skip.`);
    } else {
      logger.info(`Would generate ${notesFile}`);
      if (protocol !== 'distilled') {
        const distilled = await readGcsText(`${prefix}notes-distilled.md`);
        if (!distilled) {
          logger.info('  (would auto-generate distilled notes as prerequisite)');
        }
      }
    }
    process.exit(0);
  }

  const result = await generateNotes({
    bucket, tenant, recordingPath, geminiApiKey,
    protocol, context, readGcsText, force,
  });

  if (result.error) {
    if (json) {
      console.log(JSON.stringify({ error: result.error, log: result.log }, null, 2));
    } else {
      // Print log lines first
      for (const line of result.log) logger.info(line);
      console.error(`Error: ${result.error}`);
    }
    process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify({
      protocol,
      recording_path: recordingPath,
      tenant,
      skipped: !!result.skipped,
      notes_length: result.notes?.length || 0,
      notes_preview: (result.notes || '').slice(0, 500),
      log: result.log,
    }, null, 2));
    process.exit(0);
  }

  // Print log lines
  for (const line of result.log) logger.info(line);

  if (result.skipped) {
    logger.info(`Notes already exist for protocol "${protocol}".`);
  }

  console.log('');
  console.log('='.repeat(50));
  console.log('RESULT');
  console.log('='.repeat(50));
  console.log(`Protocol: ${protocol}`);
  console.log(`Model: ${modelName}${meta.thinking_level ? ` (thinking: ${meta.thinking_level})` : ''}`);
  console.log(`Saved: ${tenant}/recordings/${recordingPath}/notes-${protocol}.md`);

  console.log('');
  console.log('--- Preview ---');
  console.log((result.notes || '').slice(0, 2000));
  if (result.notes && result.notes.length > 2000) {
    console.log(`\n... (${result.notes.length} chars total)`);
  }

  process.exit(0);
}

// ---------------------------------------------------------------------------
// Backfill mode
// ---------------------------------------------------------------------------

async function executeBackfill({
  bucket, tenant, geminiApiKey, dryRun, force, json, logger, readGcsText, generateNotes,
}) {
  logger.info(`Bucket: ${bucket.name}`);
  logger.info(`Tenant: ${tenant}`);
  logger.info(`Mode: backfill (distilled notes + index)${force ? ' [FORCE]' : ''}`);
  if (dryRun) logger.info('[DRY RUN] No changes will be written');
  logger.info('');

  // Scan all recording directories for this tenant
  logger.info(`Scanning ${tenant}/recordings/...`);
  const prefix = `${tenant}/recordings/`;

  // Walk year/month/day/recording levels using delimiter
  const recordings = await listAllRecordings(bucket, prefix);

  // Filter: has transcript.txt
  const withTranscript = [];
  const noTranscript = [];

  for (const rec of recordings) {
    const recPrefix = `${prefix}${rec}/`;
    const txt = await readGcsText(`${recPrefix}transcript.txt`);
    if (txt) {
      withTranscript.push(rec);
    } else {
      noTranscript.push(rec);
    }
  }

  // Filter: already has distilled notes (skip when --force)
  let needDistilled = [];
  let alreadyDistilled = [];

  if (force) {
    needDistilled = [...withTranscript];
  } else {
    for (const rec of withTranscript) {
      const recPrefix = `${prefix}${rec}/`;
      const existing = await readGcsText(`${recPrefix}notes-distilled.md`);
      if (existing) {
        alreadyDistilled.push(rec);
      } else {
        needDistilled.push(rec);
      }
    }
  }

  logger.info(`Found ${withTranscript.length} recordings with transcript.txt`);
  if (force) {
    logger.info(`  ${withTranscript.length} recordings (force: regenerating all)`);
  } else {
    logger.info(`  ${alreadyDistilled.length} already have notes-distilled.md (need indexing)`);
    logger.info(`  ${needDistilled.length} need distilled notes`);
  }
  if (noTranscript.length > 0) {
    logger.info(`  ${noTranscript.length} have no transcript.txt (ignored)`);
  }
  logger.info('');

  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({
        total_recordings: recordings.length,
        with_transcript: withTranscript.length,
        already_distilled: alreadyDistilled.length,
        need_distilled: needDistilled.length,
        no_transcript: noTranscript.length,
        recordings_to_process: needDistilled,
      }, null, 2));
    } else {
      if (needDistilled.length > 0) {
        logger.info('Would process:');
        for (const rec of needDistilled) {
          logger.info(`  ${rec}`);
        }
      }
    }
    process.exit(0);
  }

  // Process each recording: first new notes, then index already-distilled
  const allToProcess = [...needDistilled, ...alreadyDistilled];
  let processed = 0;
  let indexed = 0;
  let skipped = 0;
  const failed = [];

  for (let i = 0; i < allToProcess.length; i++) {
    const rec = allToProcess[i];
    const isIndexOnly = i >= needDistilled.length;
    const label = isIndexOnly ? 'Indexing' : 'Processing';
    const total = isIndexOnly
      ? `${i - needDistilled.length + 1}/${alreadyDistilled.length}`
      : `${i + 1}/${needDistilled.length}`;
    logger.info(`${label} ${total}: ${rec}`);

    try {
      const result = await generateNotes({
        bucket, tenant, recordingPath: rec, geminiApiKey,
        protocol: 'distilled', readGcsText, force,
      });

      if (result.error) {
        logger.info(`  [failed] ${result.error}`);
        failed.push({ path: rec, error: result.error });
        continue;
      }

      if (result.skipped) {
        // Print log lines (may include indexing info)
        for (const line of result.log) logger.info(`  ${line}`);
        indexed++;
        continue;
      }

      // Print log lines
      for (const line of result.log) logger.info(`  ${line}`);
      processed++;

      // Rate limit: 1s delay between Gemini calls
      if (i < allToProcess.length - 1) {
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch (err) {
      logger.info(`  [failed] ${err.message}`);
      failed.push({ path: rec, error: err.message });
    }
  }

  // Summary
  if (json) {
    console.log(JSON.stringify({
      generated: processed,
      indexed,
      failed: failed.length,
      failures: failed,
    }, null, 2));
  } else {
    console.log('');
    console.log('='.repeat(50));
    console.log('BACKFILL SUMMARY');
    console.log('='.repeat(50));
    console.log(`Generated: ${processed}`);
    console.log(`Indexed (existing): ${indexed}`);
    console.log(`Failed: ${failed.length}`);
    if (failed.length > 0) {
      for (const f of failed) {
        console.log(`  - ${f.path}: ${f.error}`);
      }
    }
  }

  process.exit(failed.length > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * List all recording paths under a tenant prefix.
 * Walks year/month/day levels to find recording directories.
 * Returns array of paths like "2026/02/15/140000-abc123".
 */
async function listAllRecordings(bucket, prefix) {
  const recordings = [];

  // List years
  const years = await listSubdirs(bucket, prefix);
  for (const year of years) {
    // List months
    const months = await listSubdirs(bucket, `${prefix}${year}/`);
    for (const month of months) {
      // List days
      const days = await listSubdirs(bucket, `${prefix}${year}/${month}/`);
      for (const day of days) {
        // List recordings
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
 * List immediate subdirectory names under a GCS prefix.
 */
async function listSubdirs(bucket, prefix) {
  const [, , apiResponse] = await bucket.getFiles({
    prefix,
    delimiter: '/',
    autoPaginate: false,
  });
  const prefixes = apiResponse.prefixes || [];
  return prefixes.map(p => {
    // Strip parent prefix and trailing /
    const relative = p.replace(prefix, '').replace(/\/$/, '');
    return relative;
  });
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
