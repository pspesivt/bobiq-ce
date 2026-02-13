/**
 * Recall.ai Async Transcription Trigger
 *
 * Triggers transcription for recordings that don't have transcripts.
 */

const { getRegion } = require('../utils/config');

// Rate limit: 5 req/min per bot
const REQUEST_DELAY_MS = 15000;

/**
 * Trigger async transcription for all recordings missing transcripts
 * @param {Object} options
 * @param {string} options.apiKey - Recall.ai API key
 * @param {string} options.languageCode - Language code (default: 'auto')
 * @param {boolean} options.dryRun - List without triggering
 * @param {Function} options.logger - Logger object
 * @returns {Promise<{triggered: number, skipped: number, failed: string[]}>}
 */
async function transcribeAllRecordings(options) {
  const {
    apiKey,
    languageCode = 'auto',
    dryRun = false,
    logger = console
  } = options;

  const region = getRegion();
  const baseUrl = `https://${region}.recall.ai/api/v1`;

  const result = { triggered: 0, skipped: 0, failed: [] };

  const recordings = await listAllRecordings(apiKey, baseUrl, logger);
  logger.info(`Found ${recordings.length} recordings to check`);

  for (const recording of recordings) {
    const needsTranscription = checkNeedsTranscription(recording);

    if (!needsTranscription) {
      logger.info(`Skipping ${recording.id} - transcript already exists`);
      result.skipped++;
      continue;
    }

    if (dryRun) {
      logger.info(`Would trigger transcription for ${recording.id}`);
      result.triggered++;
      continue;
    }

    try {
      await triggerTranscription(apiKey, baseUrl, recording.id, languageCode, logger);
      result.triggered++;

      if (recordings.indexOf(recording) < recordings.length - 1) {
        logger.info(`  Waiting ${REQUEST_DELAY_MS / 1000}s (rate limit)...`);
        await sleep(REQUEST_DELAY_MS);
      }
    } catch (error) {
      logger.error(`Failed to trigger transcription for ${recording.id}: ${error.message}`);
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
 * Check if recording needs transcription
 */
function checkNeedsTranscription(recording) {
  const transcript = recording.media_shortcuts?.transcript;

  if (!transcript) return true;
  if (transcript.status?.code !== 'done') return true;

  return false;
}

/**
 * Trigger async transcription for a recording
 */
async function triggerTranscription(apiKey, baseUrl, recordingId, languageCode, logger) {
  logger.info(`Triggering transcription for ${recordingId}...`);

  const requestBody = {
    provider: {
      recallai_async: {
        language_code: languageCode
      }
    },
    diarization: {
      use_separate_streams_when_available: true
    }
  };

  const response = await fetch(
    `${baseUrl}/recording/${recordingId}/create_transcript/`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Token ${apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(requestBody)
    }
  );

  if (!response.ok) {
    const errorData = await response.text();
    throw new Error(`${response.status}: ${errorData}`);
  }

  const data = await response.json();
  logger.info(`  Transcript requested: ${data.id}`);
  return data;
}

/**
 * Sleep helper
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  transcribeAllRecordings,
  checkNeedsTranscription,
  triggerTranscription,
  listAllRecordings
};
