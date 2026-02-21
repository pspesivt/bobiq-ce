const fs = require('fs');
const path = require('path');
const { createStorageClient, getBucket } = require('./gcs');

// Lazy-init GCS bucket for tenant config loading
let _gcsBucket = null;
function _getTenantBucket() {
  if (!_gcsBucket) {
    const bucketName = getGcsBucket();
    if (!bucketName) throw new Error('GCS_BUCKET_NAME not set — cannot load tenants.json');
    _gcsBucket = getBucket(createStorageClient(), bucketName);
  }
  return _gcsBucket;
}

/**
 * Deep merge utility: merges base with override, where override values take precedence
 * @param {Object} base - Base object
 * @param {Object} override - Override object
 * @returns {Object} Merged object
 */
function deepMerge(base, override) {
  const result = { ...base };

  for (const key in override) {
    if (override.hasOwnProperty(key)) {
      if (override[key] && typeof override[key] === 'object' && !Array.isArray(override[key])) {
        // Recursively merge objects
        result[key] = deepMerge(base[key] || {}, override[key]);
      } else {
        // Override primitives and arrays
        result[key] = override[key];
      }
    }
  }

  return result;
}

/**
 * Load complete bot setup configuration.
 * @param {string} [tenantId] - Tenant ID. If provided (and not 'default'), tries assets/bot-setup.{tenantId}.json first.
 * @returns {Object} Bot setup config
 */
function loadBotSetup(tenantId) {
  const assetsDir = path.join(__dirname, '../../assets');

  // Try tenant-specific config first
  if (tenantId && tenantId !== 'default') {
    const tenantPath = path.join(assetsDir, `bot-setup.${tenantId}.json`);
    try {
      const data = fs.readFileSync(tenantPath, 'utf8');
      return JSON.parse(data);
    } catch (_) {
      // Fall through to default
    }
  }

  // Default config
  try {
    const setupPath = path.join(assetsDir, 'bot-setup.json');
    const setupData = fs.readFileSync(setupPath, 'utf8');
    return JSON.parse(setupData);
  } catch (error) {
    console.error('Error loading bot setup config:', error.message);
    return {};
  }
}

// Tenant registry: GCS-backed with 5min TTL cache
const TENANT_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
let _tenantCache = { data: null, ts: 0 };

// Bot config GCS cache: per-tenant Map, 5min TTL
/** @type {Map<string, { data: Object, ts: number }>} */
const _botConfigGcsCache = new Map();

/**
 * Load tenant registry from GCS config/tenants.json
 * @returns {Promise<Object>} Tenant registry (tenantId -> { bot_name, auto_notes })
 */
async function loadTenants() {
  const now = Date.now();
  if (_tenantCache.data && (now - _tenantCache.ts) < TENANT_CACHE_TTL) {
    return _tenantCache.data;
  }
  const bucket = _getTenantBucket();
  const [content] = await bucket.file('config/tenants.json').download();
  const data = JSON.parse(content.toString('utf-8'));
  _tenantCache = { data, ts: Date.now() };
  return data;
}

/**
 * Load bot setup config from GCS with 5min TTL per-tenant cache.
 * GCS path: {tenant}/config/bot-setup.json
 * @param {string} tenantId - Tenant ID
 * @returns {Promise<Object|null>} Parsed config or null on 404/error
 */
async function loadBotSetupFromGcs(tenantId) {
  if (!tenantId || tenantId === 'default') return null;

  const now = Date.now();
  const cached = _botConfigGcsCache.get(tenantId);
  if (cached && (now - cached.ts) < TENANT_CACHE_TTL) {
    return cached.data;
  }

  try {
    const bucket = _getTenantBucket();
    const gcsPath = `${tenantId}/config/bot-setup.json`;
    const [content] = await bucket.file(gcsPath).download();
    const data = JSON.parse(content.toString());
    _botConfigGcsCache.set(tenantId, { data, ts: now });
    return data;
  } catch (err) {
    // 404 or other error — return null (caller will use filesystem fallback)
    if (err.code !== 404) {
      console.warn(`[config] Failed to load bot config from GCS for ${tenantId}: ${err.message}`);
    }
    return null;
  }
}

/**
 * Clear bot config GCS cache.
 * @param {string} [tenant] - Clear specific tenant, or all if omitted
 */
function clearBotConfigGcsCache(tenant) {
  if (tenant) {
    _botConfigGcsCache.delete(tenant);
  } else {
    _botConfigGcsCache.clear();
  }
}

/**
 * Get full tenant configuration (registry entry + bot setup).
 * GCS-first with filesystem fallback for bot setup.
 * @param {string} tenantId - Tenant ID (e.g. 'myco', 'globex')
 * @returns {Promise<{ tenantId: string, bot_name: string, botSetup: Object }>}
 */
async function getTenantConfig(tenantId) {
  const tenants = await loadTenants();
  const entry = tenants[tenantId] || {};
  // GCS first, filesystem fallback
  let botSetup = await loadBotSetupFromGcs(tenantId);
  if (!botSetup) {
    botSetup = loadBotSetup(tenantId);
  }
  return {
    tenantId: tenantId || 'default',
    bot_name: entry.bot_name || 'Atlas',
    botSetup,
  };
}

/**
 * Extract tenant ID from bot metadata.
 * @param {Object} [botMetadata] - Bot metadata object from Recall.ai
 * @returns {string} Tenant ID or 'default'
 */
function resolveTenantFromMetadata(botMetadata) {
  return botMetadata?.tenant || 'default';
}

/**
 * Get API key from environment
 * @returns {string|null} API key or null if not found
 */
function getApiKey() {
  const apiKey = process.env.RECALL_API_KEY;
  if (!apiKey) {
    console.error('Error: RECALL_API_KEY environment variable not set');
    console.error('Set it using: export RECALL_API_KEY="your-api-key"');
    return null;
  }
  return apiKey;
}

/**
 * Get API region (default: us-west-2)
 * @returns {string} Region
 */
function getRegion() {
  return process.env.RECALL_REGION || 'us-west-2';
}

/**
 * Validate meeting URL format
 * @param {string} url - Meeting URL to validate
 * @returns {boolean} True if valid
 */
function validateMeetingUrl(url) {
  if (!url || typeof url !== 'string') {
    return false;
  }

  // Basic URL validation - must be http/https
  const urlRegex = /^https?:\/\/.+/i;
  return urlRegex.test(url);
}

/**
 * Get GCS bucket name from environment
 * @returns {string|null} Bucket name or null if not set
 */
function getGcsBucket() {
  return process.env.GCS_BUCKET_NAME || null;
}

/**
 * Get GCP project ID from environment
 * @returns {string|null} Project ID or null if not set
 */
function getGcpProject() {
  return process.env.GCP_PROJECT || null;
}

/**
 * Get Gemini API key from environment
 * @returns {string|null} API key or null if not set
 */
function getGeminiApiKey() {
  return process.env.GEMINI_API_KEY || null;
}

/**
 * Get Gemini model name from environment
 * @returns {string} Model name (defaults to gemini-2.5-flash-lite)
 */
function getGeminiModelName() {
  return process.env.GEMINI_MODEL_NAME || 'gemini-2.5-flash-lite';
}

/**
 * Get auto-notes protocol list for a tenant.
 * Distilled is always first (hardcoded). Extra protocols come from tenants.json auto_notes.
 * @param {string} tenantId - Tenant ID
 * @returns {Promise<string[]>} Protocol names, distilled always first
 */
async function getAutoNotes(tenantId) {
  const tenants = await loadTenants();
  const config = tenants[tenantId] || {};
  const extra = config.auto_notes || [];
  return ['distilled', ...extra.filter(p => p !== 'distilled')];
}

module.exports = {
  deepMerge,
  loadBotSetup,
  loadTenants,
  getTenantConfig,
  clearBotConfigGcsCache,
  resolveTenantFromMetadata,
  getApiKey,
  getRegion,
  validateMeetingUrl,
  getGcsBucket,
  getGcpProject,
  getGeminiApiKey,
  getGeminiModelName,
  getAutoNotes,
};
