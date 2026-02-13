/**
 * Cloud Functions for automated Recall.ai recording pipeline.
 *
 * Webhook-driven: Recall.ai sends events to handleRecallWebhook.
 *   - recording.done: lightweight — checks/triggers transcription only.
 *   - transcript.done: full pipeline — downloads all artifacts, formats
 *     transcript with Gemini, deletes from Recall.
 *
 * Scheduled backup: processNewRecordings catches anything missed.
 *
 * State is GCS file presence (transcript.txt exists = done).
 * No Firestore needed.
 */

const crypto = require('crypto');
const { Storage } = require('@google-cloud/storage');

// Lazy-loaded modules (resolved relative to project root)
let recallDownloader;
let recallTranscriber;
let transcriptFormatter;
let configUtils;

function loadModules() {
  if (recallDownloader) return;
  recallDownloader = require('../src/transcript/recall-downloader');
  recallTranscriber = require('../src/transcript/recall-transcriber');
  transcriptFormatter = require('../src/transcript/transcript-formatter');
  configUtils = require('../src/utils/config');
}

// ============================================================================
// CONFIGURATION
// ============================================================================

function getConfig() {
  return {
    recallApiKey: process.env.RECALL_API_KEY,
    recallRegion: process.env.RECALL_REGION || 'us-west-2',
    gcsBucketName: process.env.GCS_BUCKET_NAME,
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModelName: process.env.GEMINI_MODEL_NAME || 'gemini-2.5-flash-lite',
    webhookSecret: process.env.RECALL_WEBHOOK_SECRET,
  };
}

function getBaseUrl(region) {
  return `https://${region}.recall.ai/api/v1`;
}

// ============================================================================
// SVIX WEBHOOK SIGNATURE VERIFICATION
// ============================================================================

/**
 * Verify Svix webhook signature (same pattern as project codebase).
 * Svix signs with HMAC-SHA256 over "{msg_id}.{timestamp}.{body}".
 */
function verifyWebhookSignature(body, headers, secret) {
  const msgId = headers['svix-id'];
  const timestamp = headers['svix-timestamp'];
  const signature = headers['svix-signature'];

  if (!msgId || !timestamp || !signature) {
    throw new Error('Missing Svix headers');
  }

  // Reject timestamps older than 5 minutes
  const now = Math.floor(Date.now() / 1000);
  const ts = parseInt(timestamp, 10);
  if (Math.abs(now - ts) > 300) {
    throw new Error('Webhook timestamp too old');
  }

  // Svix secret is base64-encoded after "whsec_" prefix
  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const toSign = `${msgId}.${timestamp}.${body}`;
  const expected = crypto
    .createHmac('sha256', secretBytes)
    .update(toSign)
    .digest('base64');

  // Svix sends multiple signatures separated by space, each prefixed with "v1,"
  const signatures = signature.split(' ');
  const valid = signatures.some((sig) => {
    const sigValue = sig.replace(/^v1,/, '');
    return crypto.timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(sigValue)
    );
  });

  if (!valid) {
    throw new Error('Invalid webhook signature');
  }
}

// ============================================================================
// RECALL.AI API HELPERS
// ============================================================================

async function fetchRecording(apiKey, baseUrl, recordingId) {
  const response = await fetch(`${baseUrl}/recording/${recordingId}/`, {
    headers: {
      Authorization: `Token ${apiKey}`,
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`Fetch recording failed: ${response.status}`);
  }

  return response.json();
}

// ============================================================================
// WEBHOOK HANDLER
// ============================================================================

/**
 * HTTP Cloud Function: handles Recall.ai webhook events.
 *
 * Events:
 *   - recording.done: lightweight check — triggers transcription if needed (~1-2s)
 *   - transcript.done: full pipeline — downloads all artifacts, formats
 *     transcript with Gemini, deletes from Recall (~30-120s)
 *
 * Response is sent AFTER processing completes (not before) so Cloud Run
 * keeps the instance alive for the full duration.
 */
async function handleRecallWebhook(req, res) {
  loadModules();
  const config = getConfig();
  const logger = createLogger('webhook');

  // Only accept POST
  if (req.method !== 'POST') {
    res.status(405).send('Method not allowed');
    return;
  }

  // Verify signature
  const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  try {
    if (config.webhookSecret) {
      verifyWebhookSignature(rawBody, req.headers, config.webhookSecret);
    } else {
      logger.warn('RECALL_WEBHOOK_SECRET not set - skipping signature verification');
    }
  } catch (err) {
    logger.error(`Signature verification failed: ${err.message}`);
    res.status(401).send('Unauthorized');
    return;
  }

  // Parse event
  const event = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  const eventType = event.event;
  const data = event.data;
  const recordingId = data?.recording?.id || data?.data?.recording?.id;

  if (!recordingId) {
    logger.error('No recording ID in webhook payload', { event: eventType, keys: Object.keys(data || {}) });
    res.status(400).send('Missing recording ID');
    return;
  }

  logger.info(`Event: ${eventType}, Recording: ${recordingId}`);

  try {
    const baseUrl = getBaseUrl(config.recallRegion);
    const storage = new Storage();
    const bucket = storage.bucket(config.gcsBucketName);

    if (eventType === 'recording.done') {
      await handleRecordingDone(recordingId, { config, baseUrl, bucket, logger });
    } else if (eventType === 'transcript.done') {
      await handleTranscriptDone(recordingId, { config, baseUrl, bucket, logger });
    } else {
      logger.info(`Ignoring event type: ${eventType}`);
    }

    res.status(200).send('OK');
  } catch (err) {
    logger.error(`Error handling ${eventType} for ${recordingId}: ${err.message}`);
    res.status(500).send('Internal error');
  }
}

/**
 * Handle recording.done: lightweight check only.
 *
 * Fetches recording metadata and triggers transcription if needed.
 * Does NOT download any artifacts — that's transcript.done's job.
 * Runs in ~1-2s (one API call + optional transcription trigger).
 */
async function handleRecordingDone(recordingId, { config, baseUrl, bucket, logger }) {
  const recording = await fetchRecording(config.recallApiKey, baseUrl, recordingId);

  const needsTranscription = recallTranscriber.checkNeedsTranscription(recording);
  if (needsTranscription) {
    logger.info(`Triggering transcription for ${recordingId}`);
    await recallTranscriber.triggerTranscription(
      config.recallApiKey,
      baseUrl,
      recordingId,
      'auto',
      logger
    );
  } else {
    logger.info(`Transcript already exists for ${recordingId}, waiting for transcript.done`);
  }
}

/**
 * Handle transcript.done: full processing pipeline.
 *
 * 1. Idempotency check — skip if transcript.txt already in GCS.
 * 2. Download ALL artifacts (video, audio, transcript, participants) to GCS.
 * 3. Format transcript with Gemini → transcript.txt.
 * 4. Delete recording from Recall.ai.
 *
 * This is the ONLY handler that does heavy work. Runs ~30-120s depending
 * on video size and Gemini latency.
 */
async function handleTranscriptDone(recordingId, { config, baseUrl, bucket, logger }) {
  const recording = await fetchRecording(config.recallApiKey, baseUrl, recordingId);

  // Build GCS path for this recording
  const timestamp = recording.started_at || recording.created_at;
  const gcsPath = recallDownloader.buildGcsPath(timestamp, recordingId);

  // Idempotency guard: skip if already fully processed
  const [transcriptTxtExists] = await bucket
    .file(`${gcsPath}transcript.txt`)
    .exists();

  if (transcriptTxtExists) {
    logger.info(`Already processed ${recordingId} (transcript.txt exists), skipping`);
    // Clean up from Recall if still there
    try {
      await recallDownloader.deleteRecording(config.recallApiKey, baseUrl, recordingId);
      logger.info(`Cleaned up ${recordingId} from Recall.ai`);
    } catch (err) {
      // 404 = already deleted, that's fine
      if (!err.message.includes('404')) {
        logger.warn(`Failed to clean up ${recordingId}: ${err.message}`);
      }
    }
    return;
  }

  // Download ALL artifacts (video, audio, transcript, participants) to GCS
  const outcome = await recallDownloader.processRecording(recording, {
    apiKey: config.recallApiKey,
    baseUrl,
    bucket,
    deleteAfterUpload: false, // Delete after formatting, not before
    logger,
  });

  if (outcome.outcome === 'skipped' && outcome.reason === 'no_ready_artifacts') {
    logger.warn(`No artifacts ready for ${recordingId}`);
    return;
  }

  logger.info(`Download outcome for ${recordingId}: ${outcome.outcome}`);

  // Format transcript with Gemini
  logger.info(`Formatting transcript at ${gcsPath}`);
  const formatResult = await transcriptFormatter.formatSingleTranscript({
    gcsPath,
    bucket,
    geminiApiKey: config.geminiApiKey,
    geminiModelName: config.geminiModelName,
    gcsOnly: true, // No local filesystem in Cloud Functions
    logger,
  });

  if (formatResult.success) {
    logger.info(`Transcript formatted: ${formatResult.gcsPath}`);

    // Delete from Recall.ai after successful processing
    try {
      await recallDownloader.deleteRecording(config.recallApiKey, baseUrl, recordingId);
      logger.info(`Deleted recording ${recordingId} from Recall.ai`);
    } catch (err) {
      logger.error(`Failed to delete ${recordingId} from Recall.ai: ${err.message}`);
    }
  } else {
    logger.error(`Transcript formatting failed for ${recordingId}: ${formatResult.error}`);
  }
}

// ============================================================================
// SCHEDULED PROCESSOR (BACKUP)
// ============================================================================

/**
 * HTTP Cloud Function: catches missed recordings.
 * Triggered by Cloud Scheduler every 4 hours.
 * Processes up to 20 recordings per run.
 */
async function processNewRecordings(req, res) {
  loadModules();
  const config = getConfig();
  const logger = createLogger('scheduled');

  const MAX_PER_RUN = 20;

  try {
    const baseUrl = getBaseUrl(config.recallRegion);
    const storage = new Storage();
    const bucket = storage.bucket(config.gcsBucketName);

    // List all recordings from Recall.ai
    const recordings = await recallDownloader.listAllRecordings(
      config.recallApiKey,
      baseUrl,
      logger
    );

    logger.info(`Found ${recordings.length} recordings in Recall.ai`);

    let processed = 0;
    let skipped = 0;
    let failed = 0;

    for (const recording of recordings) {
      if (processed >= MAX_PER_RUN) {
        logger.info(`Hit max ${MAX_PER_RUN} per run, stopping`);
        break;
      }

      const timestamp = recording.started_at || recording.created_at;
      const gcsPath = recallDownloader.buildGcsPath(timestamp, recording.id);

      // Check if transcript.txt already exists (= fully processed)
      const [transcriptTxtExists] = await bucket
        .file(`${gcsPath}transcript.txt`)
        .exists();

      if (transcriptTxtExists) {
        skipped++;
        // Already processed but still in Recall - delete it
        try {
          await recallDownloader.deleteRecording(config.recallApiKey, baseUrl, recording.id);
          logger.info(`Cleaned up ${recording.id} (already processed)`);
        } catch (err) {
          logger.warn(`Failed to clean up ${recording.id}: ${err.message}`);
        }
        continue;
      }

      try {
        // Check transcript status
        const needsTranscription = recallTranscriber.checkNeedsTranscription(recording);
        if (needsTranscription) {
          logger.info(`Triggering transcription for ${recording.id}`);
          await recallTranscriber.triggerTranscription(
            config.recallApiKey,
            baseUrl,
            recording.id,
            'auto',
            logger
          );
          // Can't format yet - transcript not ready
          continue;
        }

        // Download artifacts
        await recallDownloader.processRecording(recording, {
          apiKey: config.recallApiKey,
          baseUrl,
          bucket,
          deleteAfterUpload: false,
          logger,
        });

        // Format transcript
        const formatResult = await transcriptFormatter.formatSingleTranscript({
          gcsPath,
          bucket,
          geminiApiKey: config.geminiApiKey,
          geminiModelName: config.geminiModelName,
          gcsOnly: true,
          logger,
        });

        if (formatResult.success) {
          logger.info(`Processed ${recording.id}`);
          await recallDownloader.deleteRecording(config.recallApiKey, baseUrl, recording.id);
          processed++;
        } else {
          logger.error(`Format failed for ${recording.id}: ${formatResult.error}`);
          failed++;
        }
      } catch (err) {
        logger.error(`Failed to process ${recording.id}: ${err.message}`);
        failed++;
      }
    }

    const summary = { processed, skipped, failed, total: recordings.length };
    logger.info(`Summary: ${JSON.stringify(summary)}`);
    res.status(200).json(summary);
  } catch (err) {
    logger.error(`Scheduled processor failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}

// ============================================================================
// LOGGER
// ============================================================================

function createLogger(prefix) {
  return {
    info: (msg) => console.log(`[${prefix}] ${msg}`),
    warn: (msg) => console.warn(`[${prefix}] ${msg}`),
    error: (msg) => console.error(`[${prefix}] ${msg}`),
    log: (msg) => console.log(`[${prefix}] ${msg}`),
  };
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  handleRecallWebhook,
  processNewRecordings,
};
