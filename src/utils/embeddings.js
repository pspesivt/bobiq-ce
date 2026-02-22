/**
 * Embedding generation, similarity scoring, and hybrid RAG utilities.
 *
 * CJS module — imported by ESM files (rag.mjs, protocols.mjs) via createRequire().
 * Uses @google/generative-ai for Gemini embedding generation.
 */

// @google/genai loaded via dynamic import() inside async functions (CJS compat)

// ---------------------------------------------------------------------------
// Embedding generation
// ---------------------------------------------------------------------------

const EMBEDDING_MODEL = 'gemini-embedding-001';
const MAX_EMBEDDING_TOKENS = 1800; // leave margin under 2048 limit

/**
 * Generate an embedding vector using Gemini.
 *
 * @param {string} text - Text to embed
 * @param {string} apiKey - Gemini API key
 * @param {'RETRIEVAL_DOCUMENT'|'RETRIEVAL_QUERY'} taskType - Embedding task type
 * @returns {Promise<number[]>} Embedding vector (3072 dimensions)
 */
async function generateEmbedding(text, apiKey, taskType = 'RETRIEVAL_DOCUMENT') {
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey });

  // Hard-cap: rough truncation if text is too long (~4 chars per token estimate)
  const charLimit = MAX_EMBEDDING_TOKENS * 4;
  let truncated = false;
  let input = text;
  if (input.length > charLimit) {
    input = input.slice(0, charLimit);
    truncated = true;
  }

  const response = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: input,
    taskType,
  });

  return { embedding: response.embeddings[0].values, truncated };
}

// ---------------------------------------------------------------------------
// Similarity functions
// ---------------------------------------------------------------------------

/**
 * Cosine similarity between two vectors. Clamped to [0, 1].
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;

  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }

  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  if (denom === 0) return 0;

  return Math.max(0, dot / denom);
}

/**
 * Jaccard similarity: |A ∩ B| / |A ∪ B|.
 * @param {Set<string>} setA
 * @param {Set<string>} setB
 * @returns {number} [0, 1]
 */
function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || (setA.size === 0 && setB.size === 0)) return 0;

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }

  const union = setA.size + setB.size - intersection;
  if (union === 0) return 0;

  return intersection / union;
}

// ---------------------------------------------------------------------------
// Temporal decay
// ---------------------------------------------------------------------------

// λ calibrated so meetings from 7 days ago score ~0.5
// exp(-λ * 7) = 0.5 → λ = ln(2) / 7 ≈ 0.099
const DECAY_LAMBDA = Math.LN2 / 7;

/**
 * Exponential temporal decay.
 * Same day → ~1.0. 7 days → ~0.5. 30 days → ~0.05.
 *
 * @param {string} queryDate - ISO date string or YYYY-MM-DD
 * @param {string} candidateDate - ISO date string or YYYY-MM-DD
 * @returns {number} [0, 1]
 */
function temporalDecay(queryDate, candidateDate) {
  const qd = new Date(queryDate);
  const cd = new Date(candidateDate);
  if (isNaN(qd.getTime()) || isNaN(cd.getTime())) return 0;

  const daysDiff = Math.abs(qd - cd) / (1000 * 60 * 60 * 24);
  return Math.exp(-DECAY_LAMBDA * daysDiff);
}

// ---------------------------------------------------------------------------
// Canonicalization
// ---------------------------------------------------------------------------

/**
 * Canonicalize a participant name: lowercase, trim, collapse whitespace, strip punctuation.
 * "Beacon S." → "beacon s", "Alice  Johnson" → "alice johnson"
 * @param {string} name
 * @returns {string}
 */
function canonicalizeName(name) {
  if (!name || typeof name !== 'string') return '';
  return name
    .toLowerCase()
    .trim()
    .replace(/[.,!?;:'"()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Canonicalize a topic tag: kebab-case, lowercase, strip non-alphanumeric (except hyphens).
 * "Sprint Planning" → "sprint-planning", "auth_migration" → "auth-migration"
 * @param {string} topic
 * @returns {string}
 */
function canonicalizeTopic(topic) {
  if (!topic || typeof topic !== 'string') return '';
  return topic
    .toLowerCase()
    .trim()
    .replace(/[_\s]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// ---------------------------------------------------------------------------
// Hybrid scoring
// ---------------------------------------------------------------------------

const DEFAULT_WEIGHTS = {
  cosine: 0.50,
  temporal: 0.20,
  participant: 0.15,
  topic: 0.15,
};

/**
 * Compute hybrid RAG score for a candidate meeting.
 *
 * @param {Object} query
 * @param {number[]} query.embedding - Query embedding vector
 * @param {string} query.date - Query meeting date
 * @param {string[]} query.participants - Query meeting participants
 * @param {string[]} query.topics - Query meeting topics
 * @param {Object} candidate
 * @param {number[]} candidate.embedding - Candidate embedding vector
 * @param {string} candidate.date - Candidate meeting date
 * @param {string[]} candidate.participants - Candidate meeting participants
 * @param {string[]} candidate.topics - Candidate meeting topics
 * @param {Object} [weights] - Score weights (defaults to DEFAULT_WEIGHTS)
 * @returns {{ score: number, signals: { cosine: number, temporal: number, participant: number, topic: number } }}
 */
function hybridScore(query, candidate, weights = DEFAULT_WEIGHTS) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };

  const cosine = cosineSimilarity(query.embedding, candidate.embedding);
  const temporal = temporalDecay(query.date, candidate.date);

  const qParticipants = new Set((query.participants || []).map(canonicalizeName).filter(Boolean));
  const cParticipants = new Set((candidate.participants || []).map(canonicalizeName).filter(Boolean));
  const participant = jaccardSimilarity(qParticipants, cParticipants);

  const qTopics = new Set((query.topics || []).map(canonicalizeTopic).filter(Boolean));
  const cTopics = new Set((candidate.topics || []).map(canonicalizeTopic).filter(Boolean));
  const topic = jaccardSimilarity(qTopics, cTopics);

  const score = w.cosine * cosine
    + w.temporal * temporal
    + w.participant * participant
    + w.topic * topic;

  return {
    score,
    signals: { cosine, temporal, participant, topic },
  };
}

// ---------------------------------------------------------------------------
// Extended frontmatter parser (parses participants list too)
// ---------------------------------------------------------------------------

/**
 * Parse YAML frontmatter from transcript.txt, including participant list.
 * Returns { frontmatter: Object, body: string } or null.
 *
 * Unlike the simpler parseFrontmatter in transcript-formatter.js, this one
 * also extracts the participants array.
 */
function parseFrontmatterFull(content) {
  if (!content || typeof content !== 'string') return null;

  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;

  const yamlBlock = match[1];
  const body = match[2];
  const frontmatter = {};
  let currentList = null;
  let currentListKey = null;

  for (const line of yamlBlock.split('\n')) {
    const trimmed = line.trim();

    // List item: "  - value" or "- value"
    if (trimmed.startsWith('- ')) {
      if (currentListKey) {
        if (!frontmatter[currentListKey]) frontmatter[currentListKey] = [];
        frontmatter[currentListKey].push(trimmed.slice(2).trim());
      }
      continue;
    }

    // Key-value: "key: value" or section header: "key:"
    const kvMatch = line.match(/^(\w[\w_]*?):\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1];
      let val = (kvMatch[2] || '').trim();

      if (val === '') {
        // Section header for a list (e.g., "participants:")
        currentListKey = key;
        frontmatter[key] = [];
        continue;
      }

      currentListKey = null;

      // Strip surrounding quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      // Parse booleans
      if (val === 'true') val = true;
      else if (val === 'false') val = false;

      frontmatter[key] = val;
    }
  }

  return { frontmatter, body };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  EMBEDDING_MODEL,
  generateEmbedding,
  cosineSimilarity,
  jaccardSimilarity,
  temporalDecay,
  canonicalizeName,
  canonicalizeTopic,
  hybridScore,
  DEFAULT_WEIGHTS,
  parseFrontmatterFull,
};
