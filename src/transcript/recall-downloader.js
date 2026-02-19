/**
 * Recall.ai Recording Downloader
 *
 * Downloads all recordings from Recall.ai and uploads to GCS.
 * Modified from project codebase to accept injected storage client.
 */

const { getRegion, resolveTenantFromMetadata } = require('../utils/config');

/**
 * Download all recordings from Recall.ai and upload to GCS
 * @param {Object} options
 * @param {string} options.apiKey - Recall.ai API key
 * @param {Bucket} options.bucket - GCS bucket instance (pre-configured)
 * @param {boolean} options.dryRun - List without downloading
 * @param {boolean} options.deleteAfterUpload - Delete from Recall after upload
 * @param {Function} options.logger - Logger object
 * @returns {Promise<{processed: number, updated: number, skipped: number, failed: string[], deleted: number}>}
 */
async function downloadAllRecordings(options) {
  const {
    apiKey,
    bucket,
    dryRun = false,
    deleteAfterUpload = true,
    logger = console
  } = options;

  const region = getRegion();
  const baseUrl = `https://${region}.recall.ai/api/v1`;

  const result = {
    processed: 0,
    updated: 0,
    skipped: 0,
    failed: [],
    deleted: 0
  };

  // List all completed recordings
  const recordings = await listAllRecordings(apiKey, baseUrl, logger);
  logger.info(`Found ${recordings.length} recordings to process`);

  if (dryRun) {
    logger.info('Dry run - analyzing recordings:');
    logger.info('');

    const analysis = { toDownload: [], toUpdate: [], complete: [], noArtifacts: [] };

    for (const recording of recordings) {
      try {
        const status = await analyzeRecording(recording, bucket);
        if (status.outcome === 'complete') {
          analysis.complete.push(status);
          result.skipped++;
        } else if (status.outcome === 'no_artifacts') {
          analysis.noArtifacts.push(status);
          result.skipped++;
        } else if (status.outcome === 'partial') {
          analysis.toUpdate.push(status);
          result.updated++;
        } else if (status.outcome === 'new') {
          analysis.toDownload.push(status);
          result.processed++;
        }
      } catch (error) {
        logger.error(`Failed to analyze ${recording.id}: ${error.message}`);
        result.failed.push(recording.id);
      }
    }

    // Summary output
    logger.info('='.repeat(50));
    logger.info('DRY RUN ANALYSIS');
    logger.info('='.repeat(50));

    if (analysis.toDownload.length > 0) {
      logger.info(`\nNEW RECORDINGS (${analysis.toDownload.length}):`);
      for (const r of analysis.toDownload) {
        logger.info(`  ${r.id}`);
        logger.info(`    Path: ${r.gcsPath}`);
        logger.info(`    Will download: ${r.missing.join(', ')}`);
      }
    }

    if (analysis.toUpdate.length > 0) {
      logger.info(`\nPARTIAL RECORDINGS - MISSING ARTIFACTS (${analysis.toUpdate.length}):`);
      for (const r of analysis.toUpdate) {
        logger.info(`  ${r.id}`);
        logger.info(`    Path: ${r.gcsPath}`);
        logger.info(`    Existing: ${r.existing.join(', ') || 'none'}`);
        logger.info(`    Missing: ${r.missing.join(', ')}`);
      }
    }

    if (analysis.complete.length > 0) {
      logger.info(`\nCOMPLETE - WILL SKIP (${analysis.complete.length}):`);
      for (const r of analysis.complete) {
        logger.info(`  ${r.id} - ${r.existing.length} artifacts at ${r.gcsPath}`);
      }
    }

    if (analysis.noArtifacts.length > 0) {
      logger.info(`\nNO ARTIFACTS READY (${analysis.noArtifacts.length}):`);
      for (const r of analysis.noArtifacts) {
        logger.info(`  ${r.id} - artifacts not yet processed by Recall`);
      }
    }

    return result;
  }

  for (const recording of recordings) {
    try {
      const outcome = await processRecording(recording, { apiKey, baseUrl, bucket, deleteAfterUpload, logger });

      if (outcome.outcome === 'skipped') {
        result.skipped++;
        if (outcome.deleted) result.deleted++;
      } else if (outcome.outcome === 'updated') {
        result.updated++;
        if (outcome.deleted) result.deleted++;
      } else if (outcome.outcome === 'processed') {
        result.processed++;
        if (outcome.deleted) result.deleted++;
      }
    } catch (error) {
      logger.error(`Failed to process ${recording.id}: ${error.message}`);
      result.failed.push(recording.id);
    }
  }

  return result;
}

/**
 * List all recordings with pagination
 */
async function listAllRecordings(apiKey, baseUrl, logger) {
  const recordings = [];
  let cursor = null;

  do {
    const url = new URL(`${baseUrl}/recording/`);
    url.searchParams.set('status_code', 'done');
    if (cursor) url.searchParams.set('cursor', cursor);

    const response = await fetch(url.toString(), {
      headers: {
        'Authorization': `Token ${apiKey}`,
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      throw new Error(`List recordings failed: ${response.status}`);
    }

    const data = await response.json();
    recordings.push(...data.results);

    cursor = data.next ? new URL(data.next).searchParams.get('cursor') : null;
    logger.info(`Fetched ${recordings.length} recordings...`);
  } while (cursor);

  return recordings;
}

/**
 * Process a single recording
 */
async function processRecording(recording, { apiKey, baseUrl, bucket, deleteAfterUpload, logger, botDetails: prefetchedBotDetails }) {
  const botId = recording.bot?.id;
  if (!botId) {
    throw new Error('Recording has no associated bot');
  }

  // Fetch bot details early (or use pre-fetched) to resolve tenant before building GCS path
  const botDetails = prefetchedBotDetails || await fetchBotDetails(apiKey, baseUrl, botId);
  const tenant = resolveTenantFromMetadata(botDetails.metadata);

  const timestamp = recording.started_at || recording.created_at;
  const gcsPath = buildGcsPath(timestamp, recording.id, tenant);

  const availableArtifacts = getAvailableArtifacts(recording);
  const availableFilenames = availableArtifacts.map(a => a.filename);

  if (availableArtifacts.length === 0) {
    logger.info(`Skipping ${recording.id} - no artifacts available yet`);
    return { outcome: 'skipped', reason: 'no_ready_artifacts' };
  }

  const filesToCheck = [...availableFilenames, 'metadata.json'];
  const existsMap = await checkGcsArtifacts(bucket, gcsPath, filesToCheck);
  const metadataExists = existsMap.get('metadata.json');

  const missingArtifacts = availableArtifacts.filter(a => !existsMap.get(a.filename));

  if (missingArtifacts.length === 0) {
    logger.info(`Skipping ${recording.id} - all ${availableFilenames.length} artifacts exist at ${gcsPath}`);

    let deleted = false;
    if (deleteAfterUpload) {
      await deleteRecording(apiKey, baseUrl, recording.id);
      logger.info(`  Deleted from Recall.ai (already synced)`);
      deleted = true;
    }

    return { outcome: 'skipped', reason: 'complete', deleted };
  }

  const existingMetadata = metadataExists ? await loadExistingMetadata(bucket, gcsPath) : null;
  const existingArtifactList = existingMetadata?.download_info?.artifacts || [];
  const existingUpdateHistory = existingMetadata?.download_info?.update_history || [];

  logger.info(`Processing ${recording.id} -> ${gcsPath} (tenant: ${tenant})`);
  logger.info(`  Available: ${availableFilenames.join(', ')}`);
  logger.info(`  Missing: ${missingArtifacts.map(a => a.filename).join(', ')}`);

  const newlyUploaded = [];
  const uploadErrors = [];

  for (const artifact of missingArtifacts) {
    try {
      await streamToGcs(artifact.downloadUrl, bucket, `${gcsPath}${artifact.filename}`);
      newlyUploaded.push(artifact.filename);
      logger.info(`  Uploaded ${artifact.filename}`);
    } catch (error) {
      logger.error(`  Failed to upload ${artifact.filename}: ${error.message}`);
      uploadErrors.push({ filename: artifact.filename, error: error.message });
    }
  }

  const allArtifacts = mergeArtifactLists(existingArtifactList, newlyUploaded);

  const metadata = {
    recording: {
      id: recording.id,
      created_at: recording.created_at,
      started_at: recording.started_at,
      completed_at: recording.completed_at,
      expires_at: recording.expires_at
    },
    bot: {
      id: botDetails.id,
      bot_name: botDetails.bot_name,
      meeting_url: botDetails.meeting_url,
      metadata: botDetails.metadata || {}
    },
    languages: [],
    download_info: {
      downloaded_at: existingMetadata?.download_info?.downloaded_at || new Date().toISOString(),
      last_updated_at: new Date().toISOString(),
      gcs_path: gcsPath,
      artifacts: allArtifacts,
      update_history: [
        ...existingUpdateHistory,
        {
          timestamp: new Date().toISOString(),
          added_artifacts: newlyUploaded,
          failed_artifacts: uploadErrors.length > 0 ? uploadErrors : undefined
        }
      ]
    }
  };

  await bucket.file(`${gcsPath}metadata.json`).save(
    JSON.stringify(metadata, null, 2),
    { contentType: 'application/json' }
  );
  logger.info(`  ${metadataExists ? 'Updated' : 'Created'} metadata.json`);

  const allAvailableNowExist = availableArtifacts.every(a => allArtifacts.includes(a.filename));
  let deleted = false;

  if (deleteAfterUpload && allAvailableNowExist && newlyUploaded.length > 0) {
    await deleteRecording(apiKey, baseUrl, recording.id);
    logger.info(`  Deleted from Recall.ai`);
    deleted = true;
  } else if (deleteAfterUpload && !allAvailableNowExist) {
    logger.warn(`  NOT deleting - some artifacts failed: ${uploadErrors.map(e => e.filename).join(', ')}`);
  }

  const outcome = existingArtifactList.length > 0 ? 'updated' : 'processed';
  return {
    outcome,
    newArtifacts: newlyUploaded,
    totalArtifacts: allArtifacts.length,
    failedArtifacts: uploadErrors,
    deleted
  };
}

/**
 * Fetch full bot details
 */
async function fetchBotDetails(apiKey, baseUrl, botId) {
  const response = await fetch(`${baseUrl}/bot/${botId}/`, {
    headers: {
      'Authorization': `Token ${apiKey}`,
      'Accept': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`Fetch bot details failed: ${response.status}`);
  }

  return response.json();
}

/**
 * Build GCS path from timestamp: {tenant}/recordings/YYYY/MM/DD/HHmmss-{id}/
 * @param {string} timestamp - ISO timestamp
 * @param {string} recordingId - Recording ID
 * @param {string} [tenant] - Tenant ID. If null/undefined/'default', uses legacy 'recordings/' prefix.
 */
function buildGcsPath(timestamp, recordingId, tenant) {
  const date = new Date(timestamp);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const time = `${String(date.getUTCHours()).padStart(2, '0')}${String(date.getUTCMinutes()).padStart(2, '0')}${String(date.getUTCSeconds()).padStart(2, '0')}`;

  const prefix = (tenant && tenant !== 'default') ? `${tenant}/` : '';
  return `${prefix}recordings/${year}/${month}/${day}/${time}-${recordingId}/`;
}

/**
 * Stream download URL directly to GCS (no temp files)
 */
async function streamToGcs(downloadUrl, bucket, gcsPath) {
  const response = await fetch(downloadUrl);
  if (!response.ok) {
    throw new Error(`Download failed: ${response.status}`);
  }

  const file = bucket.file(gcsPath);
  const writeStream = file.createWriteStream({
    resumable: false,
    contentType: response.headers.get('content-type') || 'application/octet-stream'
  });

  const { Readable } = require('stream');
  const readable = Readable.fromWeb(response.body);

  return new Promise((resolve, reject) => {
    readable.pipe(writeStream)
      .on('finish', resolve)
      .on('error', reject);
  });
}

/**
 * Delete recording from Recall.ai
 */
async function deleteRecording(apiKey, baseUrl, recordingId) {
  const response = await fetch(`${baseUrl}/recording/${recordingId}/`, {
    method: 'DELETE',
    headers: {
      'Authorization': `Token ${apiKey}`
    }
  });

  if (response.status !== 204) {
    throw new Error(`Delete failed: ${response.status}`);
  }
}

/**
 * Get nested value from object by dot-separated path
 */
function getNestedValue(obj, path) {
  return path.split('.').reduce((acc, key) => acc?.[key], obj);
}

/**
 * Artifact definitions
 */
const ARTIFACT_DEFINITIONS = [
  { key: 'video_mixed', filename: 'video.mp4', urlPath: 'data.download_url' },
  { key: 'audio_mixed', filename: 'audio.mp3', urlPath: 'data.download_url' },
  { key: 'transcript', filename: 'transcript.json', urlPath: 'data.download_url' },
  { key: 'participant_events', filename: 'participants.json', urlPath: 'data.participants_download_url' }
];

/**
 * Check which artifacts exist in GCS (parallel)
 */
async function checkGcsArtifacts(bucket, gcsPath, filenames) {
  const checks = filenames.map(async (filename) => {
    const [exists] = await bucket.file(`${gcsPath}${filename}`).exists();
    return [filename, exists];
  });
  const results = await Promise.all(checks);
  return new Map(results);
}

/**
 * Get available artifacts from recording (status='done')
 */
function getAvailableArtifacts(recording) {
  const shortcuts = recording.media_shortcuts || {};
  const available = [];

  for (const artifact of ARTIFACT_DEFINITIONS) {
    const shortcut = shortcuts[artifact.key];
    if (!shortcut) continue;

    const statusCode = shortcut.status?.code;
    if (statusCode && statusCode !== 'done') continue;

    const downloadUrl = getNestedValue(shortcut, artifact.urlPath);
    if (!downloadUrl) continue;

    available.push({
      key: artifact.key,
      filename: artifact.filename,
      downloadUrl
    });
  }

  return available;
}

/**
 * Load existing metadata.json from GCS
 */
async function loadExistingMetadata(bucket, gcsPath) {
  const file = bucket.file(`${gcsPath}metadata.json`);
  const [exists] = await file.exists();

  if (!exists) return null;

  try {
    const [content] = await file.download();
    return JSON.parse(content.toString());
  } catch (error) {
    return null;
  }
}

/**
 * Merge artifact lists, avoiding duplicates
 */
function mergeArtifactLists(existing, newlyUploaded) {
  const set = new Set([...(existing || []), ...newlyUploaded]);
  return Array.from(set);
}

/**
 * Analyze a recording without downloading (dry-run)
 */
async function analyzeRecording(recording, bucket) {
  const timestamp = recording.started_at || recording.created_at;
  const gcsPath = buildGcsPath(timestamp, recording.id);

  const availableArtifacts = getAvailableArtifacts(recording);
  const availableFilenames = availableArtifacts.map(a => a.filename);

  if (availableArtifacts.length === 0) {
    return {
      outcome: 'no_artifacts',
      id: recording.id,
      gcsPath,
      existing: [],
      missing: []
    };
  }

  const existsMap = await checkGcsArtifacts(bucket, gcsPath, availableFilenames);

  const existing = availableFilenames.filter(f => existsMap.get(f));
  const missing = availableFilenames.filter(f => !existsMap.get(f));

  let outcome;
  if (missing.length === 0) {
    outcome = 'complete';
  } else if (existing.length === 0) {
    outcome = 'new';
  } else {
    outcome = 'partial';
  }

  return {
    outcome,
    id: recording.id,
    gcsPath,
    existing,
    missing
  };
}

module.exports = {
  downloadAllRecordings,
  processRecording,
  buildGcsPath,
  listAllRecordings,
  streamToGcs,
  fetchBotDetails,
  deleteRecording,
  checkGcsArtifacts,
  getAvailableArtifacts
};
