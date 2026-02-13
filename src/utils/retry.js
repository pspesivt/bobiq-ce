/**
 * Sleep for specified milliseconds
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Calculate exponential backoff delay
 * @param {number} attempt - Current attempt number (0-indexed)
 * @param {number} baseDelay - Base delay in milliseconds (default: 1000)
 * @returns {number} Delay in milliseconds
 */
function calculateBackoff(attempt, baseDelay = 1000) {
  // Exponential backoff: baseDelay * 2^attempt with jitter
  const exponentialDelay = baseDelay * Math.pow(2, attempt);
  // Add jitter (0-20% of delay) to prevent thundering herd
  const jitter = Math.random() * 0.2 * exponentialDelay;
  return Math.floor(exponentialDelay + jitter);
}

/**
 * Retry a function with exponential backoff
 * @param {Function} fn - Async function to retry
 * @param {Object} options - Retry options
 * @param {number} options.maxRetries - Maximum number of retries (default: 3)
 * @param {number} options.baseDelay - Base delay in ms (default: 1000)
 * @param {Function} options.shouldRetry - Function to determine if error should be retried
 * @returns {Promise} Result of function
 */
async function retryWithBackoff(fn, options = {}) {
  const {
    maxRetries = 3,
    baseDelay = 1000,
    shouldRetry = () => true
  } = options;

  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      // Don't retry if we've exhausted attempts
      if (attempt >= maxRetries) {
        break;
      }

      // Check if error should be retried
      if (!shouldRetry(error)) {
        throw error;
      }

      // Calculate backoff delay
      const delay = calculateBackoff(attempt, baseDelay);

      console.error(`Attempt ${attempt + 1} failed: ${error.message}`);
      console.error(`Retrying in ${delay}ms...`);

      await sleep(delay);
    }
  }

  // If we get here, all retries failed
  throw lastError;
}

/**
 * Check if error is retryable (rate limit or network error)
 * @param {Error} error - Error to check
 * @returns {boolean} True if should retry
 */
function isRetryableError(error) {
  // Retry on rate limits (429)
  if (error.response && error.response.status === 429) {
    return true;
  }

  // Retry on network errors
  if (error.code === 'ECONNRESET' ||
      error.code === 'ETIMEDOUT' ||
      error.code === 'ENOTFOUND' ||
      error.code === 'ECONNREFUSED') {
    return true;
  }

  // Retry on 5xx server errors
  if (error.response && error.response.status >= 500) {
    return true;
  }

  return false;
}

module.exports = {
  retryWithBackoff,
  isRetryableError,
  sleep,
  calculateBackoff
};
