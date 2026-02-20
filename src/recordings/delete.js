/**
 * Delete Recording
 *
 * Core deletion logic: removes GCS files + embeddings index entry.
 * CJS module — importable from CLI, Cloud Functions, or MCP server.
 */

const PATH_RE = /^\d{4}\/\d{2}\/\d{2}\/\d{6}-[\w-]+$/;

/**
 * Delete a recording: all GCS files + embeddings index entry.
 *
 * @param {import('@google-cloud/storage').Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {string} recordingPath - YYYY/MM/DD/HHmmss-{id}
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun] - List files without deleting
 * @param {Object} [opts.logger] - Logger (default: console)
 * @returns {Promise<{files: string[], embeddingRemoved: boolean}>}
 */
async function deleteRecording(bucket, tenant, recordingPath, opts = {}) {
  const { dryRun = false, logger = console } = opts;

  // Validate path format
  if (!PATH_RE.test(recordingPath)) {
    throw new Error(
      `Invalid recording path: "${recordingPath}". Expected YYYY/MM/DD/HHmmss-{id}`
    );
  }

  // List all files in the recording directory
  const prefix = `${tenant}/recordings/${recordingPath}/`;
  const [files] = await bucket.getFiles({ prefix });
  const filePaths = files.map(f => f.name);

  if (filePaths.length === 0) {
    logger.warn(`No files found at ${prefix}`);
    return { files: [], embeddingRemoved: false };
  }

  if (dryRun) {
    logger.info(`[DRY RUN] Would delete ${filePaths.length} files:`);
    for (const f of filePaths) logger.info(`  ${f}`);
    return { files: filePaths, embeddingRemoved: false };
  }

  // Delete all files
  await Promise.all(files.map(f => f.delete()));
  logger.info(`Deleted ${filePaths.length} files from ${prefix}`);

  // Remove from embeddings index (dynamic import for ESM module)
  let embeddingRemoved = false;
  try {
    const { removeMeeting } = await import('../core/rag.mjs');
    embeddingRemoved = await removeMeeting(bucket, tenant, recordingPath);
    if (embeddingRemoved) {
      logger.info(`Removed embedding index entry for ${recordingPath}`);
    }
  } catch (err) {
    logger.warn(`Could not remove embedding: ${err.message}`);
  }

  return { files: filePaths, embeddingRemoved };
}

module.exports = { deleteRecording };
