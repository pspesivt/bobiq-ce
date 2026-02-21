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
import { GoogleGenAI } from '@google/genai';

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

  // generation === false → unconditional write (no precondition), used by reindex
  // generation === null → new file (ifGenerationMatch: 0)
  // generation === <number> → optimistic concurrency
  if (generation === false) {
    // No precondition — unconditional overwrite
  } else if (generation !== null && generation !== undefined) {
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
  // Build embedding text: title + topics + summary + distilled notes
  const topicLine = (entry.topics || []).length > 0
    ? `Topics: ${entry.topics.join(', ')}`
    : '';
  const embeddingText = [entry.title, topicLine, entry.summary, entry.distilledNotes]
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
 * Get a single knowledge base document by name.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} name - Document name (without .md extension)
 * @returns {Promise<{name: string, content: string}|null>}
 */
async function getKnowledgeBaseDoc(bucket, tenant, name) {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-');
  const filePath = `${tenant}/config/knowledge-base/${sanitized}.md`;
  try {
    const [content] = await bucket.file(filePath).download();
    return { name: sanitized, content: content.toString() };
  } catch (err) {
    if (err.code === 404 || err.message?.includes('No such object')) return null;
    throw err;
  }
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
// LLM-routed KB ingestion
// ---------------------------------------------------------------------------

/**
 * Ingest information into the knowledge base using LLM routing.
 *
 * Multi-document pipeline:
 * 1. Planning: LLM sees full KB contents + new info, produces an ordered list of
 *    operations (update existing docs and/or create new ones).
 * 2. Execution: For each operation, LLM generates the document content.
 *    Updates see the current doc + new info. Creates see the full KB to avoid duplication.
 *    Operations execute sequentially so later ops see results of earlier ones.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {string} info - Information to add to the knowledge base
 * @param {string} geminiApiKey
 * @returns {Promise<{ operations: Array<{ action: 'updated'|'created', name: string, reason: string, error?: string }>, error?: string }>}
 */
async function ingestKnowledgeBase(bucket, tenant, info, geminiApiKey) {
  const ai = new GoogleGenAI({ apiKey: geminiApiKey });
  const model = 'gemini-2.0-flash-lite';

  // Fetch existing docs — LLM needs full content for accurate routing
  let existingDocs;
  try {
    existingDocs = await listKnowledgeBase(bucket, tenant);
  } catch (err) {
    return { operations: [], error: `Failed to list KB: ${err.message}` };
  }

  const buildKbSnapshot = (docs) => docs.length === 0
    ? '(none — knowledge base is empty)'
    : docs.map(d => `<document name="${d.name}">\n${d.content}\n</document>`).join('\n\n');

  const kbSnapshot = buildKbSnapshot(existingDocs);

  // --- Step 1: Plan operations ---
  const planPrompt = `You are a knowledge base organizer. You receive the FULL content of every existing document plus new information to ingest. Produce an ordered list of operations to integrate the new information.

EXISTING KNOWLEDGE BASE:
${kbSnapshot}

NEW INFORMATION TO INGEST:
${info}

Respond with a JSON array of operations:
[
  {
    "action": "update" or "create",
    "target_doc": "exact existing doc name (for update) or new kebab-case name (for create)",
    "reason": "one-sentence explanation",
    "relevant_info": "the specific portion of the new information that belongs in this document"
  }
]

RULES (follow strictly):
1. Read every existing document fully. Route each piece of new info to the document where it best fits.
2. A single piece of info goes to exactly ONE document — never duplicate the same fact across docs.
3. If different parts of the new info belong in different existing docs, emit multiple "update" operations.
4. Only "create" when a piece of info genuinely covers a new topic not addressed by ANY existing doc.
5. When creating, use a descriptive kebab-case name. Never create a doc whose scope overlaps an existing one.
6. Never route to "soul" unless the info is explicitly about the AI bot's personality/identity.
7. Prefer fewer operations — consolidate when possible.
8. If ALL the info fits in one doc, return a single-element array. Don't split unnecessarily.
9. The "relevant_info" field must contain only the subset of new information for that specific document.
10. Return an empty array [] if the new information is already fully covered by existing docs (nothing to do).`;

  let plan;
  try {
    const result = await ai.models.generateContent({
      model,
      contents: planPrompt,
      config: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    });
    const parsed = JSON.parse(result.text.trim());
    plan = Array.isArray(parsed) ? parsed : [parsed];
  } catch (err) {
    return { operations: [], error: `Planning failed: ${err.message}` };
  }

  // Validate plan entries
  plan = plan.filter(op => op.action && op.target_doc && op.relevant_info);
  if (plan.length === 0) {
    return { operations: [], error: null }; // Nothing to do — info already covered
  }

  // --- Step 2: Execute operations sequentially ---
  // Sequential so later operations see results of earlier ones (consistent KB state).
  const results = [];
  // Track live doc state so successive updates to the same doc chain correctly
  const liveContent = new Map(existingDocs.map(d => [d.name, d.content]));

  for (const op of plan) {
    const targetName = op.target_doc;
    const isUpdate = op.action === 'update' && liveContent.has(targetName);
    const currentContent = liveContent.get(targetName) || null;

    let contentPrompt;
    if (isUpdate) {
      contentPrompt = `You are editing a knowledge base document. Produce a clean, well-structured updated version that incorporates the new information.

CURRENT DOCUMENT "${targetName}":
${currentContent}

NEW INFORMATION TO MERGE:
${op.relevant_info}

RULES:
- Preserve ALL existing information unless the new info explicitly supersedes or corrects it.
- If the new info updates a fact, replace the old value — don't keep both versions.
- Deduplicate: never repeat the same fact in multiple places within the document.
- Maintain clean markdown: use headings (##, ###), bullet lists, consistent formatting.
- Restructure sections if needed to accommodate new info cleanly.
- Output ONLY the complete updated document content. No preamble, no explanation.`;
    } else {
      // Create — pass full current KB state so LLM avoids duplication
      const currentKb = buildKbSnapshot(
        [...liveContent.entries()].map(([name, content]) => ({ name, content })),
      );
      contentPrompt = `You are creating a new knowledge base document called "${targetName}".

OTHER EXISTING DOCUMENTS (for reference — do NOT duplicate their content):
${currentKb}

NEW INFORMATION FOR THIS DOCUMENT:
${op.relevant_info}

RULES:
- Format as clean, well-structured markdown with headings (##, ###) and bullet lists.
- Only include information from the NEW INFORMATION block — never copy content from existing documents.
- Organize logically with clear sections.
- Output ONLY the document content. No preamble, no explanation.`;
    }

    let newContent;
    try {
      const result = await ai.models.generateContent({
        model,
        contents: contentPrompt,
        config: { temperature: 0.2 },
      });
      newContent = result.text.trim();
    } catch (err) {
      results.push({
        action: isUpdate ? 'updated' : 'created',
        name: targetName,
        reason: op.reason || '',
        error: `Content generation failed: ${err.message}`,
      });
      continue;
    }

    try {
      await addKnowledgeBaseDoc(bucket, tenant, targetName, newContent);
      liveContent.set(targetName, newContent); // Update live state for subsequent ops
      results.push({
        action: isUpdate ? 'updated' : 'created',
        name: targetName,
        reason: op.reason || '',
      });
    } catch (err) {
      results.push({
        action: isUpdate ? 'updated' : 'created',
        name: targetName,
        reason: op.reason || '',
        error: `Failed to save: ${err.message}`,
      });
    }
  }

  return { operations: results };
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
// Public API: getKnownVocabulary / getKnownParticipants / getKnownTopics
// ---------------------------------------------------------------------------

/**
 * Get all unique participants and topics from the embeddings index.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<{ participants: string[], topics: string[] }>}
 */
async function getKnownVocabulary(bucket, tenant) {
  const { index } = await readIndex(bucket, tenant);
  const participants = new Set();
  const topics = new Set();
  for (const entry of (index.entries || [])) {
    for (const p of (entry.participants || [])) if (p) participants.add(p);
    for (const t of (entry.topics || [])) if (t) topics.add(t);
  }
  return { participants: [...participants], topics: [...topics] };
}

/**
 * Get all unique participant names from the embeddings index.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<string[]>}
 */
async function getKnownParticipants(bucket, tenant) {
  const { participants } = await getKnownVocabulary(bucket, tenant);
  return participants;
}

/**
 * Get all unique topic slugs from the embeddings index.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<string[]>}
 */
async function getKnownTopics(bucket, tenant) {
  const { topics } = await getKnownVocabulary(bucket, tenant);
  return topics;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  readIndex,
  writeIndex,
  indexMeeting,
  queryRelevantMeetings,
  removeMeeting,
  fetchSoul,
  fetchKnowledgeBase,
  listKnowledgeBase,
  getKnowledgeBaseDoc,
  addKnowledgeBaseDoc,
  removeKnowledgeBaseDoc,
  ingestKnowledgeBase,
  formatPreviousMeetings,
  parseFrontmatterFull,
  getKnownVocabulary,
  getKnownParticipants,
  getKnownTopics,
};
