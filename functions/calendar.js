/**
 * Calendar V2 integration for Recall.ai.
 *
 * Handles:
 *   - Google OAuth code exchange (our callback, not Recall's)
 *   - Creating Recall V2 calendars with refresh tokens
 *   - Calendar-to-tenant mapping persistence (GCS JSON)
 *   - Scheduling/unscheduling bots for calendar events
 *
 * Data flow:
 *   1. Tenant user clicks OAuth URL -> Google -> our handleCalendarOAuth
 *   2. We exchange code for refresh_token, create Recall V2 calendar
 *   3. Recall syncs events, fires calendar.sync_events webhook
 *   4. We fetch changed events, schedule tenant-tagged bots
 */

const CALENDARS_FILE = 'config/calendars.json';

// ============================================================================
// GOOGLE OAUTH
// ============================================================================

/**
 * Exchange Google OAuth authorization code for tokens.
 * @param {string} code - Authorization code from Google redirect
 * @param {string} redirectUri - The redirect URI used in the auth request
 * @param {Object} opts - { googleClientId, googleClientSecret }
 * @returns {Promise<{ access_token: string, refresh_token: string, ... }>}
 */
async function exchangeCodeForTokens(code, redirectUri, { googleClientId, googleClientSecret }) {
  const body = new URLSearchParams({
    code,
    client_id: googleClientId,
    client_secret: googleClientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Google token exchange failed (${response.status}): ${errText}`);
  }

  return response.json();
}

// ============================================================================
// RECALL V2 CALENDAR API
// ============================================================================

/**
 * Create a Recall V2 calendar.
 * @param {string} refreshToken - Google OAuth refresh token
 * @param {Object} opts - { recallApiKey, recallRegion, googleClientId, googleClientSecret }
 * @returns {Promise<Object>} Created calendar object with `id`
 */
async function createRecallCalendar(refreshToken, { recallApiKey, recallRegion, googleClientId, googleClientSecret }) {
  const baseUrl = `https://${recallRegion}.recall.ai/api/v2`;

  const response = await fetch(`${baseUrl}/calendars/`, {
    method: 'POST',
    headers: {
      Authorization: `Token ${recallApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      platform: 'google_calendar',
      oauth_client_id: googleClientId,
      oauth_client_secret: googleClientSecret,
      oauth_refresh_token: refreshToken,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Recall V2 calendar creation failed (${response.status}): ${errText}`);
  }

  return response.json();
}

// ============================================================================
// CALENDAR-TENANT MAPPING (GCS)
// ============================================================================

/**
 * Load calendar-to-tenant mapping from GCS.
 * @param {Object} bucket - GCS bucket object
 * @returns {Promise<Object>} Map of { calendarId: { tenant, email, created_at } }
 */
async function loadCalendarMapping(bucket) {
  const file = bucket.file(CALENDARS_FILE);
  const [exists] = await file.exists();

  if (!exists) {
    return {};
  }

  const [contents] = await file.download();
  return JSON.parse(contents.toString('utf8'));
}

/**
 * Save a calendar-to-tenant mapping entry in GCS.
 * Read-modify-write. Safe because calendar creation is rare and manual.
 * @param {Object} bucket - GCS bucket object
 * @param {string} calendarId - Recall V2 calendar ID
 * @param {string} tenant - Tenant slug
 * @param {string} email - User email (for reference)
 */
async function saveCalendarMapping(bucket, calendarId, tenant, email) {
  const mapping = await loadCalendarMapping(bucket);

  mapping[calendarId] = {
    tenant,
    email: email || 'unknown',
    created_at: new Date().toISOString().split('T')[0],
  };

  const file = bucket.file(CALENDARS_FILE);
  await file.save(JSON.stringify(mapping, null, 2) + '\n', {
    contentType: 'application/json',
  });
}

// ============================================================================
// EVENT SYNC — BOT SCHEDULING
// ============================================================================

/**
 * Handle calendar.sync_events webhook.
 * Fetches changed events, schedules/unschedules bots with tenant config.
 *
 * @param {string} calendarId - Recall V2 calendar ID from webhook
 * @param {string} updatedAtGte - ISO timestamp — only fetch events updated after this
 * @param {Object} opts - { config, bucket, logger, getTenantConfig }
 */
async function handleSyncEvents(calendarId, updatedAtGte, { config, bucket, logger, getTenantConfig }) {
  // Look up tenant from calendar mapping
  const mapping = await loadCalendarMapping(bucket);
  const entry = mapping[calendarId];

  if (!entry) {
    logger.warn(`Unknown calendar_id in sync webhook: ${calendarId} — skipping`);
    return;
  }

  const tenant = entry.tenant;
  logger.info(`Calendar sync for tenant: ${tenant} (calendar: ${calendarId})`);

  // Fetch changed events from Recall V2
  const baseUrl = `https://${config.recallRegion}.recall.ai/api/v2`;
  const params = new URLSearchParams({ calendar_id: calendarId });
  if (updatedAtGte) {
    params.set('updated_at__gte', updatedAtGte);
  }

  const eventsResponse = await fetch(`${baseUrl}/calendar-events/?${params}`, {
    headers: {
      Authorization: `Token ${config.recallApiKey}`,
      Accept: 'application/json',
    },
  });

  if (!eventsResponse.ok) {
    const errText = await eventsResponse.text();
    throw new Error(`Failed to fetch calendar events (${eventsResponse.status}): ${errText}`);
  }

  const eventsData = await eventsResponse.json();
  const events = eventsData.results || eventsData;

  logger.info(`Fetched ${Array.isArray(events) ? events.length : '?'} changed events`);

  if (!Array.isArray(events)) {
    logger.warn('Unexpected events response format');
    return;
  }

  // Load tenant config for bot setup
  const tenantConfig = await getTenantConfig(tenant);

  for (const event of events) {
    try {
      await processCalendarEvent(event, tenant, tenantConfig, { config, baseUrl, logger });
    } catch (err) {
      logger.error(`Error processing event ${event.id}: ${err.message}`);
    }
  }
}

/**
 * Process a single calendar event — schedule or unschedule bot.
 */
async function processCalendarEvent(event, tenant, tenantConfig, { config, baseUrl, logger }) {
  const eventId = event.id;
  const meetingUrl = event.meeting_url;
  const status = event.status;
  const startTime = event.start_time;

  // Cancelled event — remove bot if one was scheduled
  if (status === 'cancelled') {
    if (event.bot) {
      logger.info(`Event ${eventId} cancelled — removing bot`);
      const delResponse = await fetch(`${baseUrl}/calendar-events/${eventId}/bot/`, {
        method: 'DELETE',
        headers: { Authorization: `Token ${config.recallApiKey}` },
      });
      if (delResponse.ok || delResponse.status === 404) {
        logger.info(`Bot removed for cancelled event ${eventId}`);
      } else {
        logger.warn(`Failed to remove bot for event ${eventId}: ${delResponse.status}`);
      }
    }
    return;
  }

  // No meeting URL — nothing to join
  if (!meetingUrl) {
    return;
  }

  // Bot already scheduled — skip
  if (event.bot) {
    return;
  }

  // Schedule a bot for this event
  const botConfig = buildBotConfig(tenant, tenantConfig);
  const deduplicationKey = `${meetingUrl}|${startTime || ''}`;

  logger.info(`Scheduling bot for event ${eventId} (${meetingUrl}) — tenant: ${tenant}`);

  const scheduleResponse = await fetch(`${baseUrl}/calendar-events/${eventId}/bot/`, {
    method: 'POST',
    headers: {
      Authorization: `Token ${config.recallApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      deduplication_key: deduplicationKey,
      bot_config: botConfig,
    }),
  });

  if (scheduleResponse.ok) {
    logger.info(`Bot scheduled for event ${eventId}`);
  } else if (scheduleResponse.status === 409) {
    // Duplicate — already scheduled (deduplication working)
    logger.info(`Bot already scheduled for event ${eventId} (dedup)`);
  } else {
    const errText = await scheduleResponse.text();
    logger.error(`Failed to schedule bot for event ${eventId} (${scheduleResponse.status}): ${errText}`);
  }
}

/**
 * Build bot_config for a calendar event from tenant config.
 */
function buildBotConfig(tenant, tenantConfig) {
  const botSetup = tenantConfig.botSetup || {};

  const botConfig = {
    bot_name: tenantConfig.bot_name,
    metadata: { tenant },
    recording_config: botSetup.recording_config || {
      video_mixed_mp4: {},
    },
  };

  // Include video output (bot avatar image) if configured
  if (botSetup.automatic_video_output) {
    botConfig.automatic_video_output = botSetup.automatic_video_output;
  }

  // Include chat config if present
  if (botSetup.chat) {
    botConfig.chat = botSetup.chat;
  }

  return botConfig;
}

// ============================================================================
// OAUTH URL BUILDER
// ============================================================================

/**
 * Construct Google OAuth URL for a tenant.
 * @param {string} tenant - Tenant slug
 * @param {string} callbackUrl - Our handleCalendarOAuth function URL
 * @param {Object} opts - { googleClientId, successUrl, errorUrl }
 * @returns {string} Full Google OAuth URL
 */
function buildOAuthUrl(tenant, callbackUrl, { googleClientId, successUrl, errorUrl }) {
  const state = JSON.stringify({
    tenant,
    success_url: successUrl || 'https://myco.dev/',
    error_url: errorUrl || 'https://myco.dev/404/',
  });

  const params = new URLSearchParams({
    scope: 'https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    response_type: 'code',
    state,
    redirect_uri: callbackUrl,
    client_id: googleClientId,
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  exchangeCodeForTokens,
  createRecallCalendar,
  loadCalendarMapping,
  saveCalendarMapping,
  handleSyncEvents,
  processCalendarEvent,
  buildBotConfig,
  buildOAuthUrl,
};
