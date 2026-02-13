/**
 * Transcribe Recordings Command Handler
 *
 * Triggers async transcription for Recall.ai recordings.
 */

const { transcribeAllRecordings } = require('../transcript/recall-transcriber');
const { getApiKey } = require('../utils/config');

/**
 * Execute transcribe command
 * @param {Object} options - Command options
 */
async function execute(options) {
  const { dryRun, language, json, verbose } = options;

  // Get API key
  const apiKey = options.apiKey || getApiKey();
  if (!apiKey) {
    process.exit(1);
  }

  // Create logger
  const logger = createLogger(verbose, json);

  try {
    logger.info(`Language: ${language}`);
    logger.info('');

    // Execute transcription
    const result = await transcribeAllRecordings({
      apiKey,
      languageCode: language,
      dryRun,
      logger
    });

    // Output result
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log('');
      console.log('='.repeat(50));
      console.log('SUMMARY');
      console.log('='.repeat(50));
      console.log(`Triggered: ${result.triggered}`);
      console.log(`Skipped (already have transcript): ${result.skipped}`);
      if (result.failed.length > 0) {
        console.log(`Failed: ${result.failed.length}`);
        result.failed.forEach(id => console.log(`  - ${id}`));
      }
    }

    process.exit(result.failed.length > 0 ? 1 : 0);

  } catch (error) {
    if (json) {
      console.error(JSON.stringify({ error: error.message }, null, 2));
    } else {
      console.error(`Error: ${error.message}`);
      if (verbose) {
        console.error(error.stack);
      }
    }
    process.exit(1);
  }
}

/**
 * Create logger with verbosity support
 */
function createLogger(verbose, json) {
  return {
    info: (...args) => {
      if (!json) console.log(...args);
    },
    warn: (...args) => {
      if (!json) console.warn(...args);
    },
    error: (...args) => {
      if (!json) console.error(...args);
    },
    debug: (...args) => {
      if (verbose && !json) console.log('[DEBUG]', ...args);
    }
  };
}

module.exports = { execute };
