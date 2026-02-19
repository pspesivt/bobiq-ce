/**
 * Delete Recording Command Handler
 *
 * Thin CLI wrapper around src/recordings/delete.js.
 * Accepts one or more recording paths.
 */

const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket } = require('../utils/config');
const { deleteRecording } = require('../recordings/delete');

/**
 * Execute delete command
 * @param {string[]} recordingPaths - One or more recording paths
 * @param {Object} options - Command options
 */
async function execute(recordingPaths, options) {
  const { tenant, bucket: bucketOverride, dryRun, json } = options;

  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  const storage = createStorageClient();
  const bucket = getBucket(storage, bucketName);

  const logger = json
    ? { info: () => {}, warn: () => {}, error: console.error }
    : console;

  const results = [];

  for (const recordingPath of recordingPaths) {
    try {
      const result = await deleteRecording(bucket, tenant, recordingPath, {
        dryRun,
        logger,
      });
      results.push({ path: recordingPath, ...result });
    } catch (err) {
      if (json) {
        results.push({ path: recordingPath, error: err.message });
      } else {
        console.error(`Error deleting ${recordingPath}: ${err.message}`);
      }
    }
  }

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (!dryRun) {
    console.log('');
    const totalFiles = results.reduce((n, r) => n + (r.files?.length || 0), 0);
    const totalEmbed = results.filter(r => r.embeddingRemoved).length;
    console.log(`Done. ${totalFiles} files deleted, ${totalEmbed} embeddings removed.`);
  }

  const hasErrors = results.some(r => r.error);
  process.exit(hasErrors ? 1 : 0);
}

module.exports = { execute };
