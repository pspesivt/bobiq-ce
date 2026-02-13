/**
 * GCS Client Factory
 *
 * Creates Google Cloud Storage client with credentials priority:
 * 1. GCS_CREDENTIALS_FILE env var (project-specific)
 * 2. GOOGLE_APPLICATION_CREDENTIALS env var (system-wide)
 * 3. Application Default Credentials (gcloud auth)
 */

const { Storage } = require('@google-cloud/storage');
const fs = require('fs');

/**
 * Create a configured GCS Storage client
 * @returns {Storage} Configured Storage instance
 * @throws {Error} If credentials file specified but not found
 */
function createStorageClient() {
  const credentialsFile = process.env.GCS_CREDENTIALS_FILE;

  if (credentialsFile) {
    // Validate file exists before passing to Storage
    if (!fs.existsSync(credentialsFile)) {
      throw new Error(`GCS credentials file not found: ${credentialsFile}`);
    }
    return new Storage({ keyFilename: credentialsFile });
  }

  // Fall back to GOOGLE_APPLICATION_CREDENTIALS or ADC
  return new Storage();
}

/**
 * Get bucket instance with validation
 * @param {Storage} storage - Storage client
 * @param {string} bucketName - Bucket name
 * @returns {Bucket} Bucket instance
 */
function getBucket(storage, bucketName) {
  if (!bucketName) {
    throw new Error('GCS bucket name required. Set GCS_BUCKET_NAME env var or use --bucket flag.');
  }
  return storage.bucket(bucketName);
}

module.exports = {
  createStorageClient,
  getBucket
};
