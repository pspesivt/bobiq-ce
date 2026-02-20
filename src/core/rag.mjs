/**
 * RAG Abstraction Layer
 *
 * Provides the public interface for meeting indexing, retrieval, and knowledge base
 * management. Hides all embedding/scoring implementation details.
 *
 * Current implementation: Gemini gemini-embedding-001 + GCS JSON + in-memory hybrid scoring.
 * To swap (e.g., Vertex AI Vector Search, Pinecone): only modify this file's internals.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  EMBEDDING_MODEL,
  generateEmbedding,
  hybridScore,
  parseFrontmatterFull,
} = require('../utils/embeddings.js');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const KB_TOKEN_CAP = 50000;
// Rough chars-per-token estimate for budget calculations
const CHARS_PER_TOKEN = 4;

// ---------------------------------------------------------------------------
// Embeddings Index: read/write with optimistic concurrency
// ---------------------------------------------------------------------------

/**
 * Read the embeddings index from GCS with generation metadata.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<{ index: Object, generation: number|string|null }>}
 */
async function readIndex(bucket, tenant) {
  const filePath = `${tenant}/config/embeddings-index.json`;
  const file = bucket.file(filePath);

  try {
    const [content] = await file.download();
    const [fileMeta] = await file.getMetadata();
    const index = JSON.parse(content.toString());
    const generation = fileMeta.generation ?? null;
    return { index, generation };
  } catch (err) {
    if (err.code === 404 || err.message?.includes('No such object')) {
      return {
        index: { embedding_model: EMBEDDING_MODEL, entries: [] },
        generation: null, // new file: use ifGenerationMatch: 0 to prevent race
      };
    }
    throw err;
  }
}

/**
 * Write the embeddings index to GCS with optimistic concurrency.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {Object} index - The full index object
 * @param {number|string|null} generation - GCS generation for If-Generation-Match
 * @returns {Promise<void>}
 */
async function writeIndex(bucket, tenant, index, generation) {
  const filePath = `${tenant}/config/embeddings-index.json`;
  const file = bucket.file(filePath);
  const content = JSON.stringify(index, null, 2);

  const options = {
    contentType: 'application/json',
  };

  // Optimistic concurrency: generation === null means new file (use 0)
  if (generation !== null && generation !== undefined) {
    options.preconditionOpts = { ifGenerationMatch: generation };
  } else {
    // For new files, ifGenerationMatch: 0 ensures no one else created it
    options.preconditionOpts = { ifGenerationMatch: 0 };
  }

  await file.save(content, options);
}

// ---------------------------------------------------------------------------
// Public API: indexMeeting
// ---------------------------------------------------------------------------

/**
 * Index a meeting: generate embedding and upsert into the tenant's embeddings index.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {Object} entry
 * @param {string} entry.path - Recording path (YYYY/MM/DD/HHmmss-{id})
 * @param {string} entry.title - Meeting title
 * @param {string} entry.date - Meeting date (ISO or YYYY-MM-DD)
 * @param {string} entry.duration - Duration string
 * @param {string} entry.summary - Meeting summary
 * @param {string[]} entry.participants - Participant names
 * @param {string[]} entry.topics - Topic tags (kebab-case)
 * @param {string} entry.distilledNotes - Distilled notes content
 * @param {string} apiKey - Gemini API key
 * @returns {Promise<{ success: boolean, truncated?: boolean, error?: string }>}
 */
async function indexMeeting(bucket, tenant, entry, apiKey) {
  // Build embedding text: title + summary + distilled notes
  const embeddingText = [entry.title, entry.summary, entry.distilledNotes]
    .filter(Boolean)
    .join('\n\n');

  let embedding, truncated;
  try {
    const result = await generateEmbedding(embeddingText, apiKey, 'RETRIEVAL_DOCUMENT');
    embedding = result.embedding;
    truncated = result.truncated;
  } catch (err) {
    // Retry once
    try {
      await new Promise(r => setTimeout(r, 2000));
      const result = await generateEmbedding(embeddingText, apiKey, 'RETRIEVAL_DOCUMENT');
      embedding = result.embedding;
      truncated = result.truncated;
    } catch (retryErr) {
      return { success: false, error: `Embedding generation failed: ${retryErr.message}` };
    }
  }

  // Upsert into index with optimistic concurrency
  const indexEntry = {
    path: entry.path,
    title: entry.title,
    date: entry.date,
    duration: entry.duration,
    summary: entry.summary,
    participants: entry.participants,
    topics: entry.topics,
    languages: entry.languages || [],
    embedding,
  };

  try {
    await upsertIndexEntry(bucket, tenant, indexEntry);
  } catch (err) {
    // Retry once on conflict
    if (err.code === 412 || err.message?.includes('Precondition')) {
      try {
        await upsertIndexEntry(bucket, tenant, indexEntry);
      } catch (retryErr) {
        return { success: false, error: `Index upsert failed after retry: ${retryErr.message}` };
      }
    } else {
      return { success: false, error: `Index upsert failed: ${err.message}` };
    }
  }

  if (truncated) {
    console.warn(`[RAG] Embedding text truncated for ${entry.path} (exceeded token limit)`);
  }

  return { success: true, truncated };
}

/**
 * Read-modify-write a single entry into the index.
 */
async function upsertIndexEntry(bucket, tenant, indexEntry) {
  const { index, generation } = await readIndex(bucket, tenant);

  // Upsert: replace existing entry with same path, or add new
  const existingIdx = index.entries.findIndex(e => e.path === indexEntry.path);
  if (existingIdx >= 0) {
    index.entries[existingIdx] = indexEntry;
  } else {
    index.entries.push(indexEntry);
  }

  index.embedding_model = EMBEDDING_MODEL;

  await writeIndex(bucket, tenant, index, generation);
}

// ---------------------------------------------------------------------------
// Public API: queryRelevantMeetings
// ---------------------------------------------------------------------------

/**
 * Query for relevant past meetings using hybrid scoring.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} tenant - Tenant ID
 * @param {Object} query
 * @param {string} query.text - Text to generate query embedding from (title + summary)
 * @param {string[]} query.participants - Current meeting participants
 * @param {string[]} query.topics - Current meeting topics (may be empty for first pass)
 * @param {string} query.currentPath - Current recording path (to exclude)
 * @param {string} query.date - Current meeting date
 * @param {Object} opts
 * @param {number} opts.topK - Max results to return
 * @param {Object} [opts.weights] - Score weights override
 * @param {number} [opts.maxContextTokens] - Max tokens budget for results
 * @param {string} apiKey - Gemini API key
 * @returns {Promise<{ results: Array<{ path, title, date, score, signals, distilledNotes? }>, log: string }>}
 */
async function queryRelevantMeetings(bucket, tenant, query, opts, apiKey) {
  const log = [];

  // 1. Download index
  let index;
  try {
    const result = await readIndex(bucket, tenant);
    index = result.index;
  } catch (err) {
    log.push(`[RAG] Index read failed: ${err.message}. Proceeding without context.`);
    return { results: [], log: log.join('\n') };
  }

  if (!index.entries || index.entries.length === 0) {
    log.push('[RAG] Index empty. First meeting for this tenant — no previous context.');
    return { results: [], log: log.join('\n') };
  }

  // 2. Filter: exclude current + future meetings (when currentPath provided)
  let candidates = query.currentPath
    ? index.entries.filter(e => e.path < query.currentPath)
    : [...index.entries];
  if (opts.dateFrom) candidates = candidates.filter(e => e.date.slice(0, 10) >= opts.dateFrom);
  if (opts.dateTo) candidates = candidates.filter(e => e.date.slice(0, 10) <= opts.dateTo);
  log.push(`[RAG] ${index.entries.length} total entries, ${candidates.length} after temporal filter`);

  if (candidates.length === 0) {
    log.push('[RAG] No past meetings found after filtering.');
    return { results: [], log: log.join('\n') };
  }

  // 3. Generate query embedding
  let queryEmbedding;
  try {
    const result = await generateEmbedding(query.text, apiKey, 'RETRIEVAL_QUERY');
    queryEmbedding = result.embedding;
  } catch (err) {
    log.push(`[RAG] Query embedding failed: ${err.message}. Falling back to non-semantic scoring.`);
    queryEmbedding = null;
  }

  // 4. Score each candidate
  const queryObj = {
    embedding: queryEmbedding,
    date: query.date,
    participants: query.participants || [],
    topics: query.topics || [],
  };

  const scored = candidates.map(c => {
    const { score, signals } = hybridScore(queryObj, {
      embedding: queryEmbedding ? c.embedding : null,
      date: c.date,
      participants: c.participants || [],
      topics: c.topics || [],
    }, opts.weights);

    return { ...c, score, signals };
  });

  // 5. Quality filtering: minimum score + signal gate
  const minScore = opts.minScore || 0;
  let qualified = scored;
  const logParts = [`[RAG] ${candidates.length} candidates`];

  if (minScore > 0) {
    qualified = qualified.filter(s => s.score >= minScore);
    logParts.push(`${qualified.length} passed min_score(${minScore})`);
  }

  if (opts.requireOverlap) {
    qualified = qualified.filter(s =>
      s.signals.participant > 0 || s.signals.topic > 0
    );
    logParts.push(`${qualified.length} passed require_overlap`);
  }

  // 6. Sort by score descending, take top-K
  qualified.sort((a, b) => b.score - a.score);
  const topK = qualified.slice(0, opts.topK || 10);

  logParts.push(`top ${topK.length} selected`);
  log.push(logParts.join(' → '));

  // 7. Context budget: include highest-score-first until max_context_tokens
  const maxTokens = opts.maxContextTokens || 30000;
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  let usedChars = 0;
  const included = [];
  let budgetTrimmed = 0;

  for (const candidate of topK) {
    // Fetch distilled notes for this candidate
    const notesPath = `${tenant}/recordings/${candidate.path}/notes-distilled.md`;
    let distilledNotes = null;
    try {
      const file = bucket.file(notesPath);
      const [content] = await file.download();
      distilledNotes = content.toString();
    } catch {
      log.push(`[RAG] Warning: notes-distilled.md missing for ${candidate.path}`);
    }

    const entryChars = (distilledNotes || '').length + (candidate.title || '').length + 200; // overhead
    if (usedChars + entryChars > maxChars && included.length > 0) {
      budgetTrimmed++;
      continue;
    }

    usedChars += entryChars;
    included.push({
      path: candidate.path,
      title: candidate.title,
      date: candidate.date,
      duration: candidate.duration,
      score: candidate.score,
      signals: candidate.signals,
      distilledNotes,
    });
  }

  // Re-sort chronologically for prompt presentation (path is lexicographically sortable)
  included.sort((a, b) => a.path.localeCompare(b.path));

  // 8. Build retrieval log
  log.push(`[RAG] Top-${topK.length} candidates (${budgetTrimmed} trimmed by budget):`);
  for (const r of included) {
    const s = r.signals;
    log.push(
      `  ${r.path} | score=${r.score.toFixed(3)} | cos=${s.cosine.toFixed(3)} temp=${s.temporal.toFixed(3)} part=${s.participant.toFixed(3)} topic=${s.topic.toFixed(3)} | "${r.title}"`
    );
  }

  return { results: included, log: log.join('\n') };
}

// ---------------------------------------------------------------------------
// Public API: removeMeeting
// ---------------------------------------------------------------------------

/**
 * Remove a meeting entry from the embeddings index.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} path - Recording path to remove
 * @returns {Promise<boolean>} True if removed
 */
async function removeMeeting(bucket, tenant, path) {
  const { index, generation } = await readIndex(bucket, tenant);
  const before = index.entries.length;
  index.entries = index.entries.filter(e => e.path !== path);
  if (index.entries.length === before) return false;

  try {
    await writeIndex(bucket, tenant, index, generation);
  } catch (err) {
    if (err.code === 412 || err.message?.includes('Precondition')) {
      // Retry once
      const fresh = await readIndex(bucket, tenant);
      fresh.index.entries = fresh.index.entries.filter(e => e.path !== path);
      await writeIndex(bucket, tenant, fresh.index, fresh.generation);
    } else {
      throw err;
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Soul: special KB document injected as system instruction
// ---------------------------------------------------------------------------

/**
 * Fetch the soul document for a tenant (if it exists).
 * Soul is a special KB document injected as Gemini systemInstruction,
 * separate from regular knowledge base content.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<string|null>}
 */
async function fetchSoul(bucket, tenant) {
  const filePath = `${tenant}/config/knowledge-base/soul.md`;
  try {
    const [content] = await bucket.file(filePath).download();
    return content.toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Knowledge Base CRUD
// ---------------------------------------------------------------------------

/**
 * Fetch all knowledge base documents for a tenant.
 * Cap at KB_TOKEN_CAP tokens. Returns concatenated content + warning if exceeded.
 * Excludes soul.md (handled separately via fetchSoul).
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<{ content: string, docs: Array<{name, content}>, warning?: string }>}
 */
async function fetchKnowledgeBase(bucket, tenant) {
  const prefix = `${tenant}/config/knowledge-base/`;

  let files;
  try {
    [files] = await bucket.getFiles({ prefix });
  } catch {
    return { content: '', docs: [] };
  }

  const mdFiles = files
    .filter(f => f.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (mdFiles.length === 0) return { content: '', docs: [] };

  const docs = [];
  let totalChars = 0;
  const charCap = KB_TOKEN_CAP * CHARS_PER_TOKEN;
  let warning = null;

  for (const file of mdFiles) {
    const name = file.name.replace(prefix, '').replace('.md', '');
    if (name === 'soul') continue; // Handled separately via fetchSoul()
    try {
      const [content] = await file.download();
      const text = content.toString();

      if (totalChars + text.length > charCap) {
        warning = `Knowledge base exceeds ${KB_TOKEN_CAP} token cap. Some documents truncated or excluded.`;
        if (totalChars === 0) {
          // First doc is over budget — include truncated
          docs.push({ name, content: text.slice(0, charCap) });
          totalChars += charCap;
        }
        break;
      }

      docs.push({ name, content: text });
      totalChars += text.length;
    } catch {
      // Skip unreadable files
    }
  }

  const content = docs.map(d => `### ${d.name}\n\n${d.content}`).join('\n\n---\n\n');
  return { content, docs, warning };
}

/**
 * List all knowledge base documents for a tenant (including soul).
 * Unlike fetchKnowledgeBase(), this returns ALL documents for management purposes.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<Array<{name: string, content: string}>>}
 */
async function listKnowledgeBase(bucket, tenant) {
  const prefix = `${tenant}/config/knowledge-base/`;

  let files;
  try {
    [files] = await bucket.getFiles({ prefix });
  } catch {
    return [];
  }

  const mdFiles = files.filter(f => f.name.endsWith('.md'));
  const docs = [];

  for (const file of mdFiles) {
    const name = file.name.replace(prefix, '').replace('.md', '');
    try {
      const [content] = await file.download();
      docs.push({ name, content: content.toString() });
    } catch {
      // Skip unreadable files
    }
  }

  return docs;
}

/**
 * Add or update a knowledge base document.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} name - Document name (without .md extension)
 * @param {string} content - Markdown content
 * @returns {Promise<void>}
 */
async function addKnowledgeBaseDoc(bucket, tenant, name, content) {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-');
  const filePath = `${tenant}/config/knowledge-base/${sanitized}.md`;
  await bucket.file(filePath).save(content, {
    contentType: 'text/markdown; charset=utf-8',
  });
}

/**
 * Remove a knowledge base document.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} name - Document name (without .md extension)
 * @returns {Promise<boolean>} True if deleted
 */
async function removeKnowledgeBaseDoc(bucket, tenant, name) {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-');
  const filePath = `${tenant}/config/knowledge-base/${sanitized}.md`;
  try {
    await bucket.file(filePath).delete();
    return true;
  } catch (err) {
    if (err.code === 404) return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Topic Extraction
// ---------------------------------------------------------------------------

/**
 * Parse topics from distilled protocol output.
 * Expects <topics>["topic-1", "topic-2"]</topics> at the start.
 * Lenient: regex extraction with JSON5-style fallback.
 *
 * @param {string} text - Raw Gemini output from distilled protocol
 * @returns {{ topics: string[], notesBody: string }}
 */
function parseTopicsFromOutput(text) {
  if (!text || typeof text !== 'string') {
    return { topics: [], notesBody: text || '' };
  }

  // Try to extract <topics>...</topics> block
  const topicsMatch = text.match(/<topics>\s*([\s\S]*?)\s*<\/topics>/);
  if (!topicsMatch) {
    console.warn('[RAG] No <topics> block found in distilled output');
    return { topics: [], notesBody: text };
  }

  const topicsRaw = topicsMatch[1].trim();
  const notesBody = text.replace(/<topics>[\s\S]*?<\/topics>\s*/, '').trim();

  // Try JSON parse
  try {
    const parsed = JSON.parse(topicsRaw);
    if (Array.isArray(parsed)) {
      return { topics: parsed.slice(0, 8).map(String), notesBody };
    }
  } catch {
    // JSON5-style fallback: extract quoted strings
  }

  // Fallback: extract anything that looks like a quoted string or bare word in brackets
  const fallback = [];
  const re = /["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(topicsRaw)) !== null) {
    fallback.push(m[1]);
  }

  if (fallback.length > 0) {
    return { topics: fallback.slice(0, 8), notesBody };
  }

  console.warn('[RAG] Failed to parse topics from distilled output');
  return { topics: [], notesBody };
}

// ---------------------------------------------------------------------------
// Assemble previous meetings context for template
// ---------------------------------------------------------------------------

/**
 * Format retrieved meetings into a string for the {{previous_meetings}} template variable.
 *
 * @param {Array<{ path, title, date, duration, distilledNotes }>} results
 * @returns {string}
 */
function formatPreviousMeetings(results) {
  if (!results || results.length === 0) return '';

  return results
    .map(r => {
      const header = `### ${r.title || 'Untitled'} (${r.date || 'unknown date'}${r.duration ? ', ' + r.duration : ''})`;
      const notes = r.distilledNotes || '*No distilled notes available*';
      return `${header}\n\n${notes}`;
    })
    .join('\n\n---\n\n');
}

// ---------------------------------------------------------------------------
// Public API: getKnownParticipants
// ---------------------------------------------------------------------------

/**
 * Get all unique participant names from the embeddings index.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<string[]>}
 */
async function getKnownParticipants(bucket, tenant) {
  const { index } = await readIndex(bucket, tenant);
  const names = new Set();
  for (const entry of (index.entries || [])) {
    for (const p of (entry.participants || [])) {
      if (p) names.add(p);
    }
  }
  return [...names];
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  indexMeeting,
  queryRelevantMeetings,
  removeMeeting,
  fetchSoul,
  fetchKnowledgeBase,
  listKnowledgeBase,
  addKnowledgeBaseDoc,
  removeKnowledgeBaseDoc,
  parseTopicsFromOutput,
  formatPreviousMeetings,
  parseFrontmatterFull,
  getKnownParticipants,
};
