const axios = require('axios');
const { retryWithBackoff, isRetryableError } = require('./utils/retry');
const { deepMerge, getTenantConfig, validateMeetingUrl } = require('./utils/config');

/**
 * Send bot to meeting via Recall.ai API
 * @param {Object} options - Send bot options
 * @param {string} options.meetingUrl - Meeting URL (required)
 * @param {string} options.apiKey - Recall.ai API key (required)
 * @param {string} options.botName - Bot name override
 * @param {string} options.tenant - Tenant ID (e.g. 'myco', 'globex')
 * @param {string} options.region - API region (default: "us-west-2")
 * @param {boolean} options.verbose - Enable verbose logging (default: false)
 * @returns {Promise<Object>} Bot creation response
 */
async function sendBot(options) {
  const {
    meetingUrl,
    apiKey,
    botName,
    tenant = 'myco',
    region = 'us-west-2',
    verbose = false
  } = options;

  // Validate inputs
  if (!meetingUrl) {
    throw new Error('Meeting URL is required');
  }

  if (!validateMeetingUrl(meetingUrl)) {
    throw new Error('Invalid meeting URL format. Must start with http:// or https://');
  }

  if (!apiKey) {
    throw new Error('API key is required');
  }

  // Load tenant-specific config
  const tenantConfig = await getTenantConfig(tenant);
  const resolvedBotName = botName || tenantConfig.bot_name;
  const botSetupConfig = tenantConfig.botSetup;

  // Prepare request body by merging bot-setup.json with hardcoded values
  // Hardcoded values take precedence over bot-setup.json values (same as Firebase)
  const hardcodedConfig = {
    meeting_url: meetingUrl,
    bot_name: resolvedBotName,
    recording_config: {
      video_mixed_mp4: {}
    },
    metadata: { tenant: tenantConfig.tenantId }
  };

  const requestBody = deepMerge(botSetupConfig, hardcodedConfig);

  // Verbose logging: Show request body (with truncated base64)
  if (verbose) {
    const logBody = JSON.stringify(requestBody, (key, value) => {
      // Truncate base64 data for readability
      if (key === 'b64_data' && typeof value === 'string' && value.length > 100) {
        return value.substring(0, 100) + '... [truncated ' + (value.length - 100) + ' chars]';
      }
      return value;
    }, 2);
    console.log('\n--- Request ---');
    console.log(`URL: https://${region}.recall.ai/api/v1/bot/`);
    console.log('Body:', logBody);
  }

  // API endpoint
  const apiUrl = `https://${region}.recall.ai/api/v1/bot/`;

  // Make API request with retry logic
  const makeRequest = async () => {
    try {
      const response = await axios.post(apiUrl, requestBody, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Token ${apiKey}`
        },
        timeout: 30000 // 30 second timeout
      });

      if (verbose) {
        console.log('\n--- Response ---');
        console.log(`Status: ${response.status} ${response.statusText}`);
        console.log('Data:', JSON.stringify(response.data, null, 2).substring(0, 500));
      }

      return response.data;
    } catch (error) {
      // Enhance error message
      if (error.response) {
        // HTTP error response
        const status = error.response.status;
        const data = error.response.data;

        let message = `API error (${status})`;

        if (status === 400) {
          message = `Bad request: ${data.detail || data.message || 'Invalid request parameters'}`;
        } else if (status === 401) {
          message = 'Unauthorized: Invalid API key';
        } else if (status === 429) {
          message = 'Rate limit exceeded (60 requests/min). Retrying...';
        } else if (status >= 500) {
          message = `Server error (${status}): ${data.detail || data.message || 'Internal server error'}`;
        } else if (data.detail) {
          message = `${message}: ${data.detail}`;
        } else if (data.message) {
          message = `${message}: ${data.message}`;
        }

        const enhancedError = new Error(message);
        enhancedError.response = error.response;
        enhancedError.status = status;
        throw enhancedError;
      } else if (error.request) {
        // Network error
        throw new Error(`Network error: ${error.message}`);
      } else {
        // Other error
        throw error;
      }
    }
  };

  // Retry with exponential backoff
  return retryWithBackoff(makeRequest, {
    maxRetries: 3,
    baseDelay: 1000,
    shouldRetry: isRetryableError
  });
}

module.exports = {
  sendBot
};
