const fs = require('fs');
const path = require('path');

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

// Cached tenant registry
let _tenantRegistry = null;

/**
 * Load tenant registry from assets/tenants.json
 * @returns {Object} Tenant registry (tenantId -> { bot_name })
 */
function loadTenants() {
  if (_tenantRegistry) return _tenantRegistry;
  try {
    const tenantsPath = path.join(__dirname, '../../assets/tenants.json');
    _tenantRegistry = JSON.parse(fs.readFileSync(tenantsPath, 'utf8'));
    return _tenantRegistry;
  } catch (error) {
    console.error('Error loading tenants.json:', error.message);
    return {};
  }
}

/**
 * Get full tenant configuration (registry entry + bot setup).
 * @param {string} tenantId - Tenant ID (e.g. 'myco', 'globex')
 * @returns {{ tenantId: string, bot_name: string, botSetup: Object }}
 */
function getTenantConfig(tenantId) {
  const tenants = loadTenants();
  const entry = tenants[tenantId] || {};
  return {
    tenantId: tenantId || 'default',
    bot_name: entry.bot_name || 'Atlas',
    botSetup: loadBotSetup(tenantId)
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
 * Load bot image configuration from assets/send-bot-json.json
 * @returns {Object} Bot image config
 * @deprecated Use loadBotSetup() instead
 */
function loadBotImage() {
  try {
    const imagePath = path.join(__dirname, '../../assets/send-bot-json.json');
    const imageData = fs.readFileSync(imagePath, 'utf8');
    return JSON.parse(imageData);
  } catch (error) {
    console.error('Error loading bot image config:', error.message);
    return null;
  }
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
 * @returns {string[]} Protocol names, distilled always first
 */
function getAutoNotes(tenantId) {
  const tenants = loadTenants();
  const config = tenants[tenantId] || {};
  const extra = config.auto_notes || [];
  return ['distilled', ...extra.filter(p => p !== 'distilled')];
}

module.exports = {
  deepMerge,
  loadBotSetup,
  loadBotImage,
  loadTenants,
  getTenantConfig,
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
