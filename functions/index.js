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
const functions = require('@google-cloud/functions-framework');

// Lazy-loaded modules (resolved relative to project root)
let recallDownloader;
let recallTranscriber;
let transcriptFormatter;
let configUtils;
let calendar;

function loadModules() {
  if (recallDownloader) return;
  recallDownloader = require('../src/transcript/recall-downloader');
  recallTranscriber = require('../src/transcript/recall-transcriber');
  transcriptFormatter = require('../src/transcript/transcript-formatter');
  configUtils = require('../src/utils/config');
  calendar = require('./calendar');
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
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
  };
}

function getBaseUrl(region) {
  return `https://${region}.recall.ai/api/v1`;
}

function getBaseUrlV2(region) {
  return `https://${region}.recall.ai/api/v2`;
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

  if (response.status === 404) return null;  // Recording deleted/expired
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

  logger.info(`Event: ${eventType}`);

  try {
    const storage = new Storage();
    const bucket = storage.bucket(config.gcsBucketName);

    // Calendar V2 events — no recording ID needed
    if (eventType === 'calendar.sync_events') {
      const calendarId = data?.calendar_id;
      const updatedAtGte = data?.updated_at;
      if (!calendarId) {
        logger.error('No calendar_id in calendar.sync_events payload');
        res.status(400).send('Missing calendar_id');
        return;
      }
      await calendar.handleSyncEvents(calendarId, updatedAtGte, {
        config,
        bucket,
        logger,
        getTenantConfig: configUtils.getTenantConfig,
      });
      res.status(200).send('OK');
      return;
    }

    // Recording-based events — require recording ID
    const recordingId = data?.recording?.id || data?.data?.recording?.id;
    if (!recordingId) {
      logger.error('No recording ID in webhook payload', { event: eventType, keys: Object.keys(data || {}) });
      res.status(400).send('Missing recording ID');
      return;
    }

    logger.info(`Recording: ${recordingId}`);
    const baseUrl = getBaseUrl(config.recallRegion);

    if (eventType === 'recording.done') {
      await handleRecordingDone(recordingId, { config, baseUrl, bucket, logger });
    } else if (eventType === 'transcript.done') {
      await handleTranscriptDone(recordingId, { config, baseUrl, bucket, logger });
    } else {
      logger.info(`Ignoring event type: ${eventType}`);
    }

    res.status(200).send('OK');
  } catch (err) {
    logger.error(`Error handling ${eventType}: ${err.message}`);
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
  if (!recording) {
    logger.warn(`Recording ${recordingId} not found (404) — skipping`);
    return;
  }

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
  if (!recording) {
    logger.warn(`Recording ${recordingId} not found (404) — skipping`);
    return;
  }

  // Fetch bot details early to resolve tenant
  const botId = recording.bot?.id;
  let botDetails = null;
  let tenant = 'default';
  if (botId) {
    botDetails = await recallDownloader.fetchBotDetails(config.recallApiKey, baseUrl, botId);
    tenant = configUtils.resolveTenantFromMetadata(botDetails.metadata);
    logger.info(`Tenant: ${tenant}`);
  }

  // Build GCS path for this recording (tenant-prefixed)
  const timestamp = recording.started_at || recording.created_at;
  const gcsPath = recallDownloader.buildGcsPath(timestamp, recordingId, tenant);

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
    botDetails,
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
// CALENDAR OAUTH CALLBACK
// ============================================================================

/**
 * HTTP Cloud Function: handles Google OAuth callback for Calendar V2.
 *
 * Google redirects here after user consents. We:
 *   1. Exchange auth code for refresh_token
 *   2. Create a Recall V2 calendar with the refresh_token
 *   3. Save calendar_id -> tenant mapping in GCS
 *   4. Redirect user to success/error URL
 */
async function handleCalendarOAuth(req, res) {
  loadModules();
  const config = getConfig();
  const logger = createLogger('calendar-oauth');

  // Only accept GET (Google OAuth redirects via GET)
  if (req.method !== 'GET') {
    res.status(405).send('Method not allowed');
    return;
  }

  const code = req.query.code;
  const error = req.query.error;
  const stateRaw = req.query.state;

  // Parse state to get tenant and redirect URLs
  let state = {};
  try {
    state = stateRaw ? JSON.parse(stateRaw) : {};
  } catch (err) {
    logger.error(`Failed to parse state: ${err.message}`);
  }

  const successUrl = state.success_url || 'https://myco.dev/';
  const errorUrl = state.error_url || 'https://myco.dev/404/';
  const tenant = state.tenant;

  // Google sent an error (user denied consent, etc.)
  if (error) {
    logger.warn(`OAuth error from Google: ${error} (tenant: ${tenant})`);
    res.redirect(`${errorUrl}?error=${encodeURIComponent(error)}`);
    return;
  }

  if (!code) {
    logger.error('No code or error in OAuth callback');
    res.redirect(`${errorUrl}?error=missing_code`);
    return;
  }

  if (!tenant) {
    logger.error('No tenant in OAuth state');
    res.redirect(`${errorUrl}?error=missing_tenant`);
    return;
  }

  if (!config.googleClientId || !config.googleClientSecret) {
    logger.error('GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not configured');
    res.redirect(`${errorUrl}?error=server_config`);
    return;
  }

  try {
    // Determine our own callback URL (the redirect_uri must match exactly)
    const redirectUri = `https://${req.hostname}${req.path}`.replace(/\/+$/, '');
    logger.info(`OAuth callback for tenant: ${tenant}, redirect_uri: ${redirectUri}`);

    // Step 1: Exchange code for tokens
    const tokens = await calendar.exchangeCodeForTokens(code, redirectUri, {
      googleClientId: config.googleClientId,
      googleClientSecret: config.googleClientSecret,
    });

    if (!tokens.refresh_token) {
      logger.error('No refresh_token in Google response — user may need to re-consent');
      res.redirect(`${errorUrl}?error=no_refresh_token`);
      return;
    }

    logger.info(`Got refresh_token for tenant: ${tenant}`);

    // Step 2: Create Recall V2 calendar
    const recallCalendar = await calendar.createRecallCalendar(tokens.refresh_token, {
      recallApiKey: config.recallApiKey,
      recallRegion: config.recallRegion,
      googleClientId: config.googleClientId,
      googleClientSecret: config.googleClientSecret,
    });

    const calendarId = recallCalendar.id;
    logger.info(`Created Recall V2 calendar: ${calendarId} for tenant: ${tenant}`);

    // Step 3: Save mapping
    const storage = new Storage();
    const bucket = storage.bucket(config.gcsBucketName);

    // Try to extract email from ID token if available
    let email = 'unknown';
    if (tokens.id_token) {
      try {
        const payload = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64').toString());
        email = payload.email || 'unknown';
      } catch (_) { /* ignore */ }
    }

    await calendar.saveCalendarMapping(bucket, calendarId, tenant, email);
    logger.info(`Saved calendar mapping: ${calendarId} -> ${tenant} (${email})`);

    // Step 4: Redirect to success
    res.redirect(successUrl);
  } catch (err) {
    logger.error(`Calendar OAuth failed for tenant ${tenant}: ${err.message}`);
    res.redirect(`${errorUrl}?error=${encodeURIComponent(err.message)}`);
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

      // Resolve tenant from bot metadata
      const botId = recording.bot?.id;
      let botDetails = null;
      let tenant = 'default';
      if (botId) {
        try {
          botDetails = await recallDownloader.fetchBotDetails(config.recallApiKey, baseUrl, botId);
          tenant = configUtils.resolveTenantFromMetadata(botDetails.metadata);
        } catch (err) {
          logger.warn(`Could not resolve tenant for ${recording.id}: ${err.message}`);
        }
      }

      const timestamp = recording.started_at || recording.created_at;
      const gcsPath = recallDownloader.buildGcsPath(timestamp, recording.id, tenant);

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
          botDetails,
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
// GCS-TRIGGERED NOTES GENERATOR
// ============================================================================

/**
 * Eventarc Cloud Function: generates meeting notes when transcript.txt is written.
 *
 * Trigger: GCS object.finalize on the bucket.
 * Guards: only fires for {tenant}/recordings/{path}/transcript.txt.
 *
 * Generates distilled notes (always) + tenant-configured additional protocols.
 * Each protocol is try/caught independently — one failure doesn't block others.
 * Fire-and-forget: completely decoupled from the transcript pipeline.
 */

let notesModule;
async function loadNotesModule() {
  if (notesModule) return notesModule;
  notesModule = await import('../src/core/notes.mjs');
  return notesModule;
}

async function generateNotesOnTranscript(cloudEvent) {
  const logger = createLogger('notes-trigger');
  const data = cloudEvent.data;
  if (!data || !data.name) {
    logger.warn(`Ignoring event with missing data: ${JSON.stringify(cloudEvent)}`);
    return;
  }
  const objectName = data.name;

  // Guard: only process transcript.txt files inside recordings/
  const match = objectName.match(/^([^/]+)\/recordings\/(.+)\/transcript\.txt$/);
  if (!match) {
    return;
  }

  const tenant = match[1];
  const recordingPath = match[2];
  logger.info(`Triggered for tenant=${tenant} path=${recordingPath}`);

  // Load config + notes module
  loadModules();
  const config = getConfig();
  const geminiApiKey = config.geminiApiKey;

  if (!geminiApiKey) {
    logger.error('GEMINI_API_KEY not configured, skipping notes generation');
    return;
  }

  const storage = new Storage();
  const bucketName = data.bucket || config.gcsBucketName;
  const bucket = storage.bucket(bucketName);

  // Helper: read text file from GCS (returns null if not found)
  const readGcsText = async (path) => {
    try {
      const [content] = await bucket.file(path).download();
      return content.toString('utf-8');
    } catch (err) {
      if (err.code === 404) return null;
      throw err;
    }
  };

  // Get tenant auto-notes config
  const protocols = await configUtils.getAutoNotes(tenant);
  logger.info(`Protocols to generate: ${protocols.join(', ')}`);

  // Load notes module (ESM dynamic import from CJS)
  const { generateNotes } = await loadNotesModule();

  let generated = 0;
  let skipped = 0;
  let failed = 0;

  for (const protocol of protocols) {
    try {
      logger.info(`Generating ${protocol}...`);
      const result = await generateNotes({
        bucket,
        tenant,
        recordingPath,
        geminiApiKey,
        protocol,
        readGcsText,
      });

      if (result.error) {
        logger.error(`${protocol} failed: ${result.error}`);
        failed++;
      } else if (result.skipped) {
        logger.info(`${protocol} skipped (already exists)`);
        skipped++;
      } else {
        logger.info(`${protocol} generated successfully`);
        generated++;
      }
    } catch (err) {
      logger.error(`${protocol} threw: ${err.message}`);
      failed++;
    }
  }

  logger.info(`Done: generated=${generated} skipped=${skipped} failed=${failed}`);
}

// ============================================================================
// EXPORTS
// ============================================================================

// Register CloudEvent handler with functions-framework so it receives
// CloudEvent objects instead of (req, res) for Eventarc GCS triggers.
functions.cloudEvent('generateNotesOnTranscript', generateNotesOnTranscript);

module.exports = {
  handleRecallWebhook,
  handleCalendarOAuth,
  processNewRecordings,
};
