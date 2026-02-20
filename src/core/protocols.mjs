/**
 * Protocol loader and template renderer.
 *
 * Three-layer resolution: tenant GCS > global GCS > filesystem.
 * Each layer has its own cache strategy:
 *   - Filesystem: loaded once, never expires (bundled files don't change at runtime)
 *   - Global GCS (config/protocols/*.md): 5min TTL
 *   - Tenant GCS ({tenant}/config/protocols/*.md): 5min TTL per tenant
 *
 * Each protocol has YAML frontmatter (name, title, description, model, top_k,
 * max_context_tokens, weights) and a template body with {{variables}}.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROTOCOLS_DIR = join(__dirname, '../../assets/protocols');

const GCS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// Frontmatter parser for protocol files
// ---------------------------------------------------------------------------

/**
 * Parse YAML frontmatter from a protocol .md file.
 * Returns { meta: Object, template: string }.
 */
function parseProtocolFile(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    return { meta: {}, template: content };
  }

  const yamlBlock = match[1];
  const template = match[2];
  const meta = {};

  let currentObj = null;
  let currentKey = null;

  for (const line of yamlBlock.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Nested key-value under a section (e.g., "  cosine: 0.50" under "weights:")
    const nestedMatch = line.match(/^\s{2,}(\w[\w_]*?):\s*(.+)$/);
    if (nestedMatch && currentKey && currentObj) {
      let val = nestedMatch[2].trim();
      // Try to parse as number
      const num = Number(val);
      if (!isNaN(num)) val = num;
      currentObj[nestedMatch[1]] = val;
      continue;
    }

    // Top-level key-value: "key: value" or section header: "key:"
    const kvMatch = line.match(/^(\w[\w_]*?):\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1];
      let val = (kvMatch[2] || '').trim();

      if (val === '') {
        // Section header for nested object (e.g., "weights:")
        currentKey = key;
        currentObj = {};
        meta[key] = currentObj;
        continue;
      }

      currentKey = null;
      currentObj = null;

      // Strip surrounding quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      // Try to parse as number
      const num = Number(val);
      if (!isNaN(num) && val !== '') val = num;

      meta[key] = val;
    }
  }

  return { meta, template };
}

// ---------------------------------------------------------------------------
// Filesystem cache (loaded once, never expires)
// ---------------------------------------------------------------------------

/** @type {Map<string, { meta: Object, template: string }>|null} */
let filesystemCache = null;

/**
 * Load all protocol files from assets/protocols/.
 * Cached in memory after first load — bundled files never change at runtime.
 *
 * @returns {Map<string, { meta: Object, template: string }>}
 */
function loadFilesystemProtocols() {
  if (filesystemCache) return filesystemCache;

  filesystemCache = new Map();

  let files;
  try {
    files = readdirSync(PROTOCOLS_DIR).filter(f => f.endsWith('.md'));
  } catch {
    console.error(`Protocols directory not found: ${PROTOCOLS_DIR}`);
    return filesystemCache;
  }

  for (const file of files) {
    const content = readFileSync(join(PROTOCOLS_DIR, file), 'utf-8');
    const { meta, template } = parseProtocolFile(content);
    const name = meta.name || file.replace('.md', '');
    filesystemCache.set(name, { meta, template });
  }

  return filesystemCache;
}

// ---------------------------------------------------------------------------
// GCS protocol loading + caching
// ---------------------------------------------------------------------------

/** @type {{ data: Map<string, { meta: Object, template: string }>, ts: number }|null} */
let globalGcsCache = null;

/** @type {Map<string, { data: Map<string, { meta: Object, template: string }>, ts: number }>} */
const tenantGcsCache = new Map();

/**
 * Load protocol files from a GCS prefix.
 * Generic loader — used by both global and tenant GCS layers.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} prefix - GCS prefix (e.g. "config/protocols/" or "{tenant}/config/protocols/")
 * @returns {Promise<Map<string, { meta: Object, template: string }>>}
 */
async function loadGcsProtocols(bucket, prefix) {
  const protocols = new Map();

  try {
    const [files] = await bucket.getFiles({ prefix });

    for (const file of files) {
      if (!file.name.endsWith('.md')) continue;

      const [content] = await file.download();
      const { meta, template } = parseProtocolFile(content.toString());
      // Derive name from filename: "config/protocols/distilled.md" -> "distilled"
      const filename = file.name.split('/').pop();
      const name = meta.name || filename.replace('.md', '');
      protocols.set(name, { meta, template });
    }
  } catch (err) {
    console.warn(`[protocols] Failed to load GCS protocols from ${prefix}: ${err.message}`);
  }

  return protocols;
}

/**
 * Load global GCS protocols (config/protocols/*.md) with 5min TTL cache.
 *
 * @param {Bucket} bucket - GCS bucket
 * @returns {Promise<Map<string, { meta: Object, template: string }>>}
 */
async function loadGlobalGcsProtocols(bucket) {
  const now = Date.now();
  if (globalGcsCache && (now - globalGcsCache.ts) < GCS_CACHE_TTL) {
    return globalGcsCache.data;
  }

  const data = await loadGcsProtocols(bucket, 'config/protocols/');
  globalGcsCache = { data, ts: now };
  return data;
}

/**
 * Load tenant-specific GCS protocols ({tenant}/config/protocols/*.md) with 5min TTL cache.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @returns {Promise<Map<string, { meta: Object, template: string }>>}
 */
async function loadTenantGcsProtocols(bucket, tenant) {
  const now = Date.now();
  const cached = tenantGcsCache.get(tenant);
  if (cached && (now - cached.ts) < GCS_CACHE_TTL) {
    return cached.data;
  }

  const data = await loadGcsProtocols(bucket, `${tenant}/config/protocols/`);
  tenantGcsCache.set(tenant, { data, ts: now });
  return data;
}

// ---------------------------------------------------------------------------
// Public API — all async, accept bucket + tenant
// ---------------------------------------------------------------------------

/**
 * Load all protocols with three-layer resolution:
 * filesystem (base) -> global GCS (overrides) -> tenant GCS (overrides).
 *
 * When bucket is null, both GCS layers return empty Maps (filesystem-only mode).
 *
 * @param {Bucket|null} bucket - GCS bucket (null for filesystem-only)
 * @param {string} [tenant] - Tenant ID
 * @returns {Promise<Map<string, { meta: Object, template: string }>>}
 */
async function loadProtocols(bucket, tenant) {
  const merged = new Map();

  // Layer 1: filesystem (always available)
  const fs = loadFilesystemProtocols();
  for (const [name, proto] of fs) {
    merged.set(name, proto);
  }

  // Layer 2: global GCS
  if (bucket) {
    const global = await loadGlobalGcsProtocols(bucket);
    for (const [name, proto] of global) {
      merged.set(name, proto);
    }
  }

  // Layer 3: tenant GCS
  if (bucket && tenant) {
    const tenantProtos = await loadTenantGcsProtocols(bucket, tenant);
    for (const [name, proto] of tenantProtos) {
      merged.set(name, proto);
    }
  }

  return merged;
}

/**
 * Get a single protocol by name.
 * @param {string} name - Protocol name
 * @param {Bucket|null} bucket - GCS bucket (null for filesystem-only)
 * @param {string} [tenant] - Tenant ID
 * @returns {Promise<{ meta: Object, template: string }|null>}
 */
async function getProtocol(name, bucket, tenant) {
  const protocols = await loadProtocols(bucket, tenant);
  return protocols.get(name) || null;
}

/**
 * List all available protocol names with metadata.
 * @param {Bucket|null} bucket - GCS bucket (null for filesystem-only)
 * @param {string} [tenant] - Tenant ID
 * @returns {Promise<Array<{ name: string, title: string, description: string }>>}
 */
async function listProtocols(bucket, tenant) {
  const protocols = await loadProtocols(bucket, tenant);
  return Array.from(protocols.entries()).map(([name, { meta }]) => ({
    name,
    title: meta.title || name,
    description: meta.description || '',
  }));
}

// ---------------------------------------------------------------------------
// Template rendering
// ---------------------------------------------------------------------------

/**
 * Render a protocol template with variables.
 *
 * Supports:
 * - {{variable}} — simple substitution (empty string if undefined)
 * - {{#if variable}}...{{/if}} — conditional blocks
 *
 * @param {string} template - Template string
 * @param {Object} vars - Variable map
 * @returns {string} Rendered output
 */
function renderTemplate(template, vars) {
  let result = template;

  // Process conditionals: {{#if var}}...{{/if}}
  result = result.replace(/\{\{#if\s+(\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, varName, block) => {
    const val = vars[varName];
    // Truthy: non-empty string, non-empty array, non-null/undefined, true
    if (val && (typeof val !== 'string' || val.trim())) {
      return block;
    }
    return '';
  });

  // Process variable substitutions: {{variable}}
  result = result.replace(/\{\{(\w+)\}\}/g, (_, varName) => {
    const val = vars[varName];
    if (val === undefined || val === null) return '';
    if (Array.isArray(val)) return val.join(', ');
    return String(val);
  });

  return result;
}

/**
 * Render a protocol by name with given variables.
 *
 * @param {string} protocolName - Protocol name
 * @param {Object} vars - Template variables
 * @param {Bucket|null} bucket - GCS bucket (null for filesystem-only)
 * @param {string} [tenant] - Tenant ID
 * @returns {Promise<{ rendered: string, meta: Object }|null>}
 */
async function renderProtocol(protocolName, vars, bucket, tenant) {
  const protocol = await getProtocol(protocolName, bucket, tenant);
  if (!protocol) return null;

  const rendered = renderTemplate(protocol.template, vars);
  return { rendered, meta: protocol.meta };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  loadProtocols,
  getProtocol,
  listProtocols,
  renderTemplate,
  renderProtocol,
  parseProtocolFile,
};
