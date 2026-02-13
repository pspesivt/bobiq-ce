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
 * Load complete bot setup configuration from assets/bot-setup.json
 * @returns {Object} Bot setup config
 */
function loadBotSetup() {
  try {
    const setupPath = path.join(__dirname, '../../assets/bot-setup.json');
    const setupData = fs.readFileSync(setupPath, 'utf8');
    return JSON.parse(setupData);
  } catch (error) {
    console.error('Error loading bot setup config:', error.message);
    return {};
  }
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

module.exports = {
  deepMerge,
  loadBotSetup,
  loadBotImage,
  getApiKey,
  getRegion,
  validateMeetingUrl,
  getGcsBucket,
  getGcpProject,
  getGeminiApiKey,
  getGeminiModelName
};
