/**
 * Recording Listing & Metadata Enrichment
 *
 * Extracted from server.mjs and generate-notes.js so all consumers
 * (MCP tool, CLI, Cloud Functions) share one implementation.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseFrontmatterFull } = require('../utils/embeddings.js');

// ---------------------------------------------------------------------------
// Low-level GCS helpers
// ---------------------------------------------------------------------------

/**
 * List immediate subdirectory names under a GCS prefix.
 * Uses delimiter-based listing (no recursive scan).
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} prefix - GCS prefix (must end with /)
 * @returns {Promise<string[]>} Subdirectory names (no trailing slash)
 */
async function listSubdirs(bucket, prefix) {
  const [, , apiResponse] = await bucket.getFiles({
    prefix,
    delimiter: '/',
    autoPaginate: false,
  });
  const prefixes = apiResponse.prefixes || [];
  return prefixes.map(p => p.replace(prefix, '').replace(/\/$/, ''));
}

/**
 * Simple concurrency-limited parallel map.
 *
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} fn
 * @param {number} concurrency
 * @returns {Promise<R[]>}
 */
async function pMap(items, fn, concurrency = 8) {
  const results = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(concurrency, items.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Date helpers
// ---------------------------------------------------------------------------

/**
 * Parse a date param into { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }.
 *
 * Accepts:
 *   'YYYY'        -> full year
 *   'YYYY-MM'     -> full month
 *   'YYYY-MM-DD'  -> single day
 *
 * @param {string} date
 * @returns {{ from: string, to: string }}
 */
function expandDateParam(date) {
  if (/^\d{4}$/.test(date)) {
    return { from: `${date}-01-01`, to: `${date}-12-31` };
  }
  if (/^\d{4}-\d{2}$/.test(date)) {
    const [y, m] = date.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate(); // day 0 of next month = last day
    return { from: `${date}-01`, to: `${date}-${String(lastDay).padStart(2, '0')}` };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { from: date, to: date };
  }
  throw new Error(`Invalid date format: "${date}". Use YYYY, YYYY-MM, or YYYY-MM-DD.`);
}

/**
 * Generate array of YYYY/MM path prefixes spanning a date range.
 *
 * @param {string} from - YYYY-MM-DD
 * @param {string} to - YYYY-MM-DD
 * @returns {string[]} e.g. ['2026/01', '2026/02']
 */
function generateMonthPrefixes(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  const prefixes = [];

  let y = fy, m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    prefixes.push(`${y}/${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return prefixes;
}

/**
 * Extract YYYY-MM-DD date from a recording path.
 * Path: "YYYY/MM/DD/HHmmss-id" → "YYYY-MM-DD"
 */
function dateFromPath(path) {
  const parts = path.split('/');
  if (parts.length >= 3) {
    return `${parts[0]}-${parts[1]}-${parts[2]}`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Metadata enrichment
// ---------------------------------------------------------------------------

/**
 * Fetch and parse frontmatter from the first 2KB of transcript.txt.
 * Falls back to full download if partial read doesn't contain the closing ---.
 *
 * @param {Bucket} bucket
 * @param {string} gcsPrefix - Full GCS prefix ending with /
 * @returns {Promise<Object|null>} Parsed frontmatter fields or null
 */
async function readFrontmatterPartial(bucket, gcsPrefix) {
  const file = bucket.file(`${gcsPrefix}transcript.txt`);

  try {
    // Partial download: first 2KB is enough for frontmatter (~300-500 bytes typical)
    const [content] = await file.download({ start: 0, end: 2047 });
    const text = content.toString();

    // Check we got the complete frontmatter (both --- markers)
    const parsed = parseFrontmatterFull(text);
    if (parsed) return parsed.frontmatter;

    // Frontmatter >2KB? Very rare — fall back to full download
    const [fullContent] = await file.download();
    const fullParsed = parseFrontmatterFull(fullContent.toString());
    return fullParsed?.frontmatter || null;
  } catch {
    return null;
  }
}

/**
 * List artifact filenames in a recording directory.
 *
 * @param {Bucket} bucket
 * @param {string} gcsPrefix - Full GCS prefix ending with /
 * @returns {Promise<string[]>} File names (e.g. ['transcript.txt', 'notes-distilled.md', 'audio.mp3'])
 */
async function listArtifacts(bucket, gcsPrefix) {
  try {
    const [files] = await bucket.getFiles({ prefix: gcsPrefix });
    return files.map(f => f.name.replace(gcsPrefix, '')).filter(n => n && !n.includes('/'));
  } catch {
    return [];
  }
}

/**
 * Enrich a single recording with metadata from frontmatter + artifact list.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} path - Recording path (YYYY/MM/DD/HHmmss-id)
 * @returns {Promise<Object>} Enriched recording object
 */
async function enrichSingleRecording(bucket, tenant, path) {
  const gcsPrefix = `${tenant}/recordings/${path}/`;

  // Parallel: frontmatter + artifact listing
  const [fm, artifacts] = await Promise.all([
    readFrontmatterPartial(bucket, gcsPrefix),
    listArtifacts(bucket, gcsPrefix),
  ]);

  const recording = {
    path,
    date: dateFromPath(path),
  };

  if (fm) {
    recording.title = fm.title || null;
    recording.duration = fm.duration || null;
    const participants = fm.participants || [];
    recording.participants = participants;
    recording.participant_count = participants.length;
    // Trim summary to ~300 chars
    recording.summary = fm.summary
      ? (fm.summary.length > 300 ? fm.summary.slice(0, 297) + '...' : fm.summary)
      : null;
  } else {
    recording.title = null;
    recording.duration = null;
    recording.participants = [];
    recording.participant_count = 0;
    recording.summary = null;
  }

  recording.artifacts = artifacts;
  return recording;
}

/**
 * Enrich multiple recordings in parallel.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string[]} paths - Recording paths
 * @param {number} [concurrency=8]
 * @returns {Promise<Object[]>}
 */
async function enrichRecordings(bucket, tenant, paths, concurrency = 8) {
  return pMap(paths, path => enrichSingleRecording(bucket, tenant, path), concurrency);
}

// ---------------------------------------------------------------------------
// Core listing
// ---------------------------------------------------------------------------

/**
 * List recording paths within a date range for a tenant.
 * Walks month → day → recording levels via delimiter-based GCS listing.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} from - YYYY-MM-DD inclusive start
 * @param {string} to - YYYY-MM-DD inclusive end
 * @param {number} limit
 * @returns {Promise<{ paths: string[], total: number }>}
 */
async function listRecordingsInRange(bucket, tenant, from, to, limit) {
  const monthPrefixes = generateMonthPrefixes(from, to);
  const basePrefix = `${tenant}/recordings/`;

  const [fromDay] = [Number(from.split('-')[2])];
  const [toDay] = [Number(to.split('-')[2])];
  const fromYM = from.slice(0, 7);
  const toYM = to.slice(0, 7);

  // Collect all qualifying day prefixes across months (parallel per month)
  const dayPrefixArrays = await pMap(monthPrefixes, async (monthPrefix) => {
    const days = await listSubdirs(bucket, `${basePrefix}${monthPrefix}/`);

    // Filter days to range boundaries (first/last month may be clipped)
    const ym = monthPrefix.replace('/', '-'); // "2026/02" → "2026-02"
    return days.filter(day => {
      const dayNum = Number(day);
      if (ym === fromYM && dayNum < fromDay) return false;
      if (ym === toYM && dayNum > toDay) return false;
      return true;
    }).map(day => `${monthPrefix}/${day}`);
  }, 4);

  const allDayPrefixes = dayPrefixArrays.flat();

  // List recordings within qualifying days (parallel)
  const recordingArrays = await pMap(allDayPrefixes, async (dayPrefix) => {
    const recs = await listSubdirs(bucket, `${basePrefix}${dayPrefix}/`);
    return recs.map(rec => `${dayPrefix}/${rec}`);
  }, 8);

  const allPaths = recordingArrays.flat();

  // Sort descending (newest first)
  allPaths.sort((a, b) => b.localeCompare(a));

  return {
    paths: allPaths.slice(0, limit),
    total: allPaths.length,
  };
}

/**
 * List recent recordings by walking backward from today.
 * Stops once `limit` recordings are collected.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {number} limit
 * @returns {Promise<{ paths: string[], total: number }>}
 */
async function listRecentRecordings(bucket, tenant, limit) {
  const basePrefix = `${tenant}/recordings/`;
  const collected = [];

  // List all years (descending)
  const years = (await listSubdirs(bucket, basePrefix)).sort((a, b) => b.localeCompare(a));

  for (const year of years) {
    if (collected.length >= limit) break;

    const months = (await listSubdirs(bucket, `${basePrefix}${year}/`))
      .sort((a, b) => b.localeCompare(a));

    for (const month of months) {
      if (collected.length >= limit) break;

      const days = (await listSubdirs(bucket, `${basePrefix}${year}/${month}/`))
        .sort((a, b) => b.localeCompare(a));

      for (const day of days) {
        if (collected.length >= limit) break;

        const recs = (await listSubdirs(bucket, `${basePrefix}${year}/${month}/${day}/`))
          .sort((a, b) => b.localeCompare(a));

        for (const rec of recs) {
          collected.push(`${year}/${month}/${day}/${rec}`);
          if (collected.length >= limit) break;
        }
      }
    }
  }

  return { paths: collected, total: collected.length };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * List recordings with optional date filtering and metadata enrichment.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {Object} opts
 * @param {string} [opts.date] - Filter: YYYY, YYYY-MM, or YYYY-MM-DD
 * @param {string} [opts.dateFrom] - Range start YYYY-MM-DD (inclusive)
 * @param {string} [opts.dateTo] - Range end YYYY-MM-DD (inclusive)
 * @param {number} [opts.limit=20] - Max results
 * @param {boolean} [opts.includeMetadata=true] - Inline metadata
 * @returns {Promise<Object>} { recordings, count, total_available, truncated }
 */
async function listRecordings(bucket, tenant, opts = {}) {
  const {
    date,
    dateFrom,
    dateTo,
    limit = 20,
    includeMetadata = true,
  } = opts;

  let result;

  if (date) {
    // Expand date param to range
    const range = expandDateParam(date);
    result = await listRecordingsInRange(bucket, tenant, range.from, range.to, limit);
  } else if (dateFrom) {
    // Explicit range
    const to = dateTo || new Date().toISOString().slice(0, 10);
    result = await listRecordingsInRange(bucket, tenant, dateFrom, to, limit);
  } else if (dateTo && !dateFrom) {
    throw new Error('date_to requires date_from. Provide both or use date param.');
  } else {
    // No filter — recent recordings
    result = await listRecentRecordings(bucket, tenant, limit);
  }

  // Build response
  let recordings;
  if (includeMetadata && result.paths.length > 0) {
    recordings = await enrichRecordings(bucket, tenant, result.paths);
  } else {
    recordings = result.paths.map(path => ({ path, date: dateFromPath(path) }));
  }

  return {
    recordings,
    count: recordings.length,
    total_available: result.total,
    truncated: result.total > limit,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  listRecordings,
  listSubdirs,
  // Internals exported for testing / reuse
  expandDateParam,
  generateMonthPrefixes,
  dateFromPath,
  pMap,
  enrichSingleRecording,
  enrichRecordings,
  listRecordingsInRange,
  listRecentRecordings,
};
