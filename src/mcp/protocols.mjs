/**
 * Protocol loader and template renderer.
 *
 * Auto-discovers protocol files from assets/protocols/*.md.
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
// Protocol cache
// ---------------------------------------------------------------------------

/** @type {Map<string, { meta: Object, template: string }>|null} */
let protocolCache = null;

/**
 * Load all protocol files from assets/protocols/.
 * Cached in memory after first load.
 *
 * @returns {Map<string, { meta: Object, template: string }>}
 */
function loadProtocols() {
  if (protocolCache) return protocolCache;

  protocolCache = new Map();

  let files;
  try {
    files = readdirSync(PROTOCOLS_DIR).filter(f => f.endsWith('.md'));
  } catch {
    console.error(`Protocols directory not found: ${PROTOCOLS_DIR}`);
    return protocolCache;
  }

  for (const file of files) {
    const content = readFileSync(join(PROTOCOLS_DIR, file), 'utf-8');
    const { meta, template } = parseProtocolFile(content);
    const name = meta.name || file.replace('.md', '');
    protocolCache.set(name, { meta, template });
  }

  return protocolCache;
}

/**
 * Get a single protocol by name.
 * @param {string} name - Protocol name
 * @returns {{ meta: Object, template: string }|null}
 */
function getProtocol(name) {
  const protocols = loadProtocols();
  return protocols.get(name) || null;
}

/**
 * List all available protocol names with metadata.
 * @returns {Array<{ name: string, title: string, description: string }>}
 */
function listProtocols() {
  const protocols = loadProtocols();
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
 * @returns {{ rendered: string, meta: Object }|null}
 */
function renderProtocol(protocolName, vars) {
  const protocol = getProtocol(protocolName);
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
