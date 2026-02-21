/**
 * Bot configuration management.
 *
 * GCS-first with filesystem fallback (same pattern as protocols.mjs).
 * Cache: per-tenant Map, 5min TTL, invalidated on write.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, '../../assets');

const require = createRequire(import.meta.url);
const { deepMerge } = require('../utils/config.js');

const GCS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// GCS cache: per-tenant Map
// ---------------------------------------------------------------------------

/** @type {Map<string, { data: Object, ts: number }>} */
const botConfigCache = new Map();

// ---------------------------------------------------------------------------
// Filesystem loading (sync, no cache — files don't change at runtime)
// ---------------------------------------------------------------------------

/**
 * Load bot config from filesystem.
 * Tries assets/bot-setup.{tenant}.json, falls back to assets/bot-setup.json.
 *
 * @param {string} [tenantId] - Tenant ID
 * @returns {Object} Bot setup config (empty object on failure)
 */
function loadFilesystemBotConfig(tenantId) {
  // Try tenant-specific config first
  if (tenantId && tenantId !== 'default') {
    const tenantPath = join(ASSETS_DIR, `bot-setup.${tenantId}.json`);
    try {
      const data = readFileSync(tenantPath, 'utf8');
      return JSON.parse(data);
    } catch (_) {
      // Fall through to default
    }
  }

  // Default config
  try {
    const setupPath = join(ASSETS_DIR, 'bot-setup.json');
    const setupData = readFileSync(setupPath, 'utf8');
    return JSON.parse(setupData);
  } catch (error) {
    console.error('Error loading bot setup config:', error.message);
    return {};
  }
}

// ---------------------------------------------------------------------------
// GCS loading + caching
// ---------------------------------------------------------------------------

/**
 * Load bot config from GCS with 5min TTL cache.
 * GCS path: {tenant}/config/bot-setup.json
 * Falls back to filesystem when GCS returns 404 or bucket is null.
 *
 * @param {import('@google-cloud/storage').Bucket|null} bucket - GCS bucket (null for filesystem-only)
 * @param {string} tenant - Tenant ID
 * @returns {Promise<Object>} Bot setup config
 */
async function loadBotConfig(bucket, tenant) {
  // Check cache
  const now = Date.now();
  const cached = botConfigCache.get(tenant);
  if (cached && (now - cached.ts) < GCS_CACHE_TTL) {
    return cached.data;
  }

  // Try GCS
  if (bucket) {
    try {
      const gcsPath = `${tenant}/config/bot-setup.json`;
      const [content] = await bucket.file(gcsPath).download();
      const data = JSON.parse(content.toString());
      botConfigCache.set(tenant, { data, ts: now });
      return data;
    } catch (err) {
      // 404 or other error — fall through to filesystem
      if (err.code !== 404) {
        console.warn(`[bot-config] Failed to load GCS config for ${tenant}: ${err.message}`);
      }
    }
  }

  // Filesystem fallback
  const data = loadFilesystemBotConfig(tenant);
  botConfigCache.set(tenant, { data, ts: now });
  return data;
}

/**
 * Save bot config to GCS. Invalidates cache for the tenant.
 *
 * @param {import('@google-cloud/storage').Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {Object} config - Full bot config object
 */
async function saveBotConfig(bucket, tenant, config) {
  const gcsPath = `${tenant}/config/bot-setup.json`;
  await bucket.file(gcsPath).save(
    JSON.stringify(config, null, 2),
    { contentType: 'application/json' },
  );
  // Invalidate cache
  botConfigCache.delete(tenant);
}

/**
 * Update bot avatar image in config.
 * Loads current config, sets automatic_video_output.in_call_recording.b64_data, saves.
 *
 * @param {import('@google-cloud/storage').Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {string} imageBase64 - Base64-encoded JPEG data
 * @returns {Promise<{ byteSize: number }>}
 */
async function updateBotImage(bucket, tenant, imageBase64) {
  const config = await loadBotConfig(bucket, tenant);

  // Create nested structure if missing
  if (!config.automatic_video_output) {
    config.automatic_video_output = {};
  }
  if (!config.automatic_video_output.in_call_recording) {
    config.automatic_video_output.in_call_recording = {};
  }
  config.automatic_video_output.in_call_recording.kind = 'jpeg';
  config.automatic_video_output.in_call_recording.b64_data = imageBase64;

  await saveBotConfig(bucket, tenant, config);
  return { byteSize: imageBase64.length };
}

/**
 * Deep-merge overrides into current bot config and save.
 *
 * @param {import('@google-cloud/storage').Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {Object} overrides - Partial config to merge
 * @returns {Promise<{ merged: Object, changedKeys: string[] }>}
 */
async function mergeBotConfig(bucket, tenant, overrides) {
  const current = await loadBotConfig(bucket, tenant);
  const merged = deepMerge(current, overrides);

  // Track which top-level keys changed
  const changedKeys = Object.keys(overrides);

  await saveBotConfig(bucket, tenant, merged);
  return { merged, changedKeys };
}

// ---------------------------------------------------------------------------
// Image utility
// ---------------------------------------------------------------------------

/**
 * Read a JPEG file from disk and return base64-encoded string.
 * Validates JPEG magic bytes (ffd8ff).
 *
 * @param {string} filePath - Path to JPG file
 * @returns {string} Base64-encoded image data
 * @throws {Error} If file doesn't exist or isn't a JPEG
 */
function imageFileToBase64(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Image file not found: ${filePath}`);
  }

  const buffer = readFileSync(filePath);

  // Validate JPEG magic bytes: ff d8 ff
  if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
    throw new Error(`Not a valid JPEG file: ${filePath}`);
  }

  return buffer.toString('base64');
}

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------

/**
 * Clear bot config cache.
 * @param {string} [tenant] - Clear specific tenant, or all if omitted
 */
function clearBotConfigCache(tenant) {
  if (tenant) {
    botConfigCache.delete(tenant);
  } else {
    botConfigCache.clear();
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  loadFilesystemBotConfig,
  loadBotConfig,
  saveBotConfig,
  updateBotImage,
  mergeBotConfig,
  imageFileToBase64,
  clearBotConfigCache,
};
