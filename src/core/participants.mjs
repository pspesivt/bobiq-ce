/**
 * Participant Normalization
 *
 * Three-stage pipeline for cleaning participant names:
 * 1. Deterministic preprocessing — strip (host), filter bots/junk via regex
 * 2. LLM normalization — single Gemini call with KB context to merge duplicates
 * 3. Application — apply map per-recording during indexing + frontmatter rewrite
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Bot & Junk Detection Patterns
// ---------------------------------------------------------------------------

const BOT_PATTERNS = [
  /fireflies/i,
  /happyverse/i,
  /read\.ai/i,
  /schr[öo]dinger/i,
  /notetaker/i,
  /otter\.ai/i,
  /fathom/i,
  /recorder/i,
  /\bbot\b/i,
  /meeting\s*assistant/i,
  /grain/i,
  /krisp/i,
];

const JUNK_PATTERNS = [
  /^\+?\d[\d\s\-().]{6,}$/,       // Phone numbers
  /^iphone\s*\(\d+\)/i,           // iPhone(N)
  /\boffice$/i,                    // *Office
  /\bkitchen$/i,                   // *Kitchen
  /^\d+$/,                         // Pure numbers
  /^(room|conf|meeting)\s/i,       // Room/conference names
  /^[A-Z0-9]{2,4}[-\s]\d{3,}/,    // Device codes like "XR-4500"
];

// ---------------------------------------------------------------------------
// Deterministic Preprocessing
// ---------------------------------------------------------------------------

/**
 * Strip "(host)" suffix from participant name.
 * @param {string} name
 * @returns {string}
 */
function stripHostSuffix(name) {
  return name.replace(/\s*\(host\)\s*$/i, '').trim();
}

/**
 * Check if name matches bot patterns.
 * @param {string} name
 * @returns {boolean}
 */
function isBot(name) {
  return BOT_PATTERNS.some(p => p.test(name));
}

/**
 * Check if name matches junk patterns.
 * @param {string} name
 * @returns {boolean}
 */
function isJunk(name) {
  return JUNK_PATTERNS.some(p => p.test(name));
}

/**
 * Preprocess raw participant names: strip host suffix, filter bots/junk.
 *
 * @param {string[]} rawNames - All unique raw participant names
 * @returns {{ cleaned: Map<string,string>, filtered: Map<string,string> }}
 *   cleaned: Map<rawName, strippedName>
 *   filtered: Map<rawName, reason>
 */
function preprocessParticipants(rawNames) {
  const cleaned = new Map();
  const filtered = new Map();

  for (const raw of rawNames) {
    const stripped = stripHostSuffix(raw);
    if (!stripped) {
      filtered.set(raw, 'empty');
      continue;
    }
    if (isBot(stripped)) {
      filtered.set(raw, 'bot');
      continue;
    }
    if (isJunk(stripped)) {
      filtered.set(raw, 'junk');
      continue;
    }
    cleaned.set(raw, stripped);
  }

  return { cleaned, filtered };
}

// ---------------------------------------------------------------------------
// LLM Normalization
// ---------------------------------------------------------------------------

/**
 * Build normalization map via Gemini LLM call.
 * Single call with two-phase prompt: extract KB roster, then normalize.
 *
 * @param {string[]} cleanedNames - Preprocessed participant names
 * @param {string} kbContent - Full knowledge base content
 * @param {Object} ai - GoogleGenAI instance
 * @param {string} modelName - Gemini model name
 * @param {Object} logger
 * @returns {Promise<Map<string,string|null>>} Map<cleanedName, canonical|null>
 */
async function buildNormalizationMap(cleanedNames, kbContent, ai, modelName, logger) {
  if (cleanedNames.length === 0) return new Map();

  const participantList = cleanedNames.map((n, i) => `${i + 1}. ${n}`).join('\n');

  const prompt = `You are normalizing a participant list from meeting recordings.

## Step 1: Extract Known People

Read the knowledge base below and identify every person mentioned — their full names,
roles, nicknames, and any other identifying details. Build a mental roster.

<knowledge_base>
${kbContent || '(empty)'}
</knowledge_base>

## Step 2: Normalize Participants

For each name in the participant list below, determine the canonical form:

1. **Merge duplicates**: Group name variations that refer to the same person.
   Prefer the fullest, most formal version as canonical.
   Examples: "Tom" + "Tom Lamar" → "Tom Lamar"; "Sandip" + "Sandip Gupta" → "Sandip Gupta"

2. **Transliterations**: Merge Cyrillic/Latin variants of the same name.
   Example: "Илья Старичков" + "Ilya Starichkov" → pick one consistent form

3. **CRITICAL — Do NOT merge different people who share a first name.**
   Use the knowledge base roster to distinguish. When uncertain, keep SEPARATE.
   A first name alone ("Alex") should only merge with a full name if the roster
   confirms they are the same person.

4. **Case/formatting**: Use proper title case. Strip role decorations
   (e.g., "Tom Lamar CEO | CELLERY" → "Tom Lamar").

5. **Remaining junk**: If any bot names, phone numbers, device names, or
   room names survived preprocessing, output null.

6. **Unknown names**: If a name has no duplicate and isn't in the roster,
   keep it as-is with proper capitalization.

## Participant List

${participantList}

## Output

JSON object where keys are the EXACT input names (unchanged) and values are
the canonical name (string) or null (to filter out).
Every input name MUST appear as a key.`;

  const config = {
    responseMimeType: 'application/json',
    temperature: 0,
  };

  let attempts = 0;
  const maxAttempts = 2;

  while (attempts < maxAttempts) {
    attempts++;
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config,
      });

      const text = response.text || '';
      const parsed = JSON.parse(text);

      // Validate: every input name must be a key
      const result = new Map();
      let missingKeys = 0;
      for (const name of cleanedNames) {
        if (name in parsed) {
          result.set(name, parsed[name]);
        } else {
          // Missing key — keep as-is
          result.set(name, name);
          missingKeys++;
        }
      }

      if (missingKeys > 0) {
        logger.warn(`  LLM normalization: ${missingKeys} names missing from response, kept as-is`);
      }

      return result;
    } catch (err) {
      if (attempts < maxAttempts) {
        logger.warn(`  LLM normalization attempt ${attempts} failed: ${err.message}, retrying in 3s...`);
        await new Promise(r => setTimeout(r, 3000));
      } else {
        throw err;
      }
    }
  }

  // Unreachable, but satisfy linter
  return new Map();
}

// ---------------------------------------------------------------------------
// High-Level Normalization
// ---------------------------------------------------------------------------

/**
 * Full normalization pipeline: preprocess + LLM normalize.
 *
 * @param {Object} opts
 * @param {string[]} opts.rawNames - All unique raw participant names
 * @param {string} opts.kbContent - Knowledge base content
 * @param {Object} opts.ai - GoogleGenAI instance
 * @param {string} opts.modelName - Gemini model name
 * @param {Object} opts.logger
 * @returns {Promise<{ map: Map<string,string|null>, stats: Object }>}
 */
async function normalizeParticipants({ rawNames, kbContent, ai, modelName, logger }) {
  // Stage 1: Deterministic preprocessing
  const { cleaned, filtered } = preprocessParticipants(rawNames);

  logger.info(`Participant preprocessing: ${rawNames.length} raw → ${cleaned.size} cleaned, ${filtered.size} filtered`);
  if (filtered.size > 0) {
    const reasons = {};
    for (const [, reason] of filtered) {
      reasons[reason] = (reasons[reason] || 0) + 1;
    }
    logger.info(`  Filtered: ${JSON.stringify(reasons)}`);
  }

  // Stage 2: LLM normalization
  const cleanedNames = [...cleaned.values()];
  // Deduplicate cleaned names before sending to LLM
  const uniqueCleanedNames = [...new Set(cleanedNames)];

  let llmMap;
  try {
    llmMap = await buildNormalizationMap(uniqueCleanedNames, kbContent, ai, modelName, logger);
  } catch (err) {
    logger.warn(`LLM normalization failed, falling back to preprocessed names: ${err.message}`);
    llmMap = new Map();
    for (const name of uniqueCleanedNames) {
      llmMap.set(name, name);
    }
  }

  // Stage 3: Build full raw→canonical map
  const fullMap = new Map();

  // Filtered entries → null
  for (const [raw] of filtered) {
    fullMap.set(raw, null);
  }

  // Cleaned entries → look up stripped name in LLM map
  for (const [raw, stripped] of cleaned) {
    const canonical = llmMap.get(stripped);
    fullMap.set(raw, canonical !== undefined ? canonical : stripped);
  }

  // Stats
  let normalizedCount = 0;
  let filteredCount = 0;
  const canonicalSet = new Set();
  for (const [, canonical] of fullMap) {
    if (canonical === null) {
      filteredCount++;
    } else {
      canonicalSet.add(canonical);
      // Check if any raw name differs from its canonical
    }
  }
  for (const [raw, canonical] of fullMap) {
    if (canonical !== null && raw !== canonical) {
      normalizedCount++;
    }
  }

  const stats = {
    sourceCount: rawNames.length,
    canonicalCount: canonicalSet.size,
    filteredCount,
    normalizedCount,
  };

  logger.info(`Normalization result: ${stats.sourceCount} raw → ${stats.canonicalCount} canonical, ${stats.filteredCount} filtered, ${stats.normalizedCount} renamed`);

  return { map: fullMap, stats };
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

/**
 * Apply normalization map to a participant list.
 * Returns normalized + deduplicated names (nulls filtered out).
 *
 * @param {string[]} participants - Raw participant names
 * @param {Map<string,string|null>} normMap - Normalization map
 * @returns {string[]} Normalized, deduplicated names
 */
function applyNormalizationMap(participants, normMap) {
  const seen = new Set();
  const result = [];

  for (const raw of participants) {
    let canonical;
    if (normMap.has(raw)) {
      canonical = normMap.get(raw);
    } else {
      // Try stripped version as fallback
      const stripped = stripHostSuffix(raw);
      canonical = normMap.has(stripped) ? normMap.get(stripped) : raw;
    }

    if (canonical === null) continue; // Filtered out
    if (seen.has(canonical)) continue; // Deduplicate
    seen.add(canonical);
    result.push(canonical);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Load persisted participant normalization map from GCS.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @returns {Promise<Object|null>} Parsed JSON or null
 */
async function loadParticipantMap(bucket, tenant) {
  const path = `${tenant}/config/participant-map.json`;
  try {
    const [content] = await bucket.file(path).download();
    return JSON.parse(content.toString());
  } catch {
    return null;
  }
}

/**
 * Save participant normalization map to GCS.
 *
 * @param {Bucket} bucket
 * @param {string} tenant
 * @param {Object} mapData - { generated_at, model, source_count, canonical_count, filtered_count, map }
 */
async function saveParticipantMap(bucket, tenant, mapData) {
  const path = `${tenant}/config/participant-map.json`;
  await bucket.file(path).save(JSON.stringify(mapData, null, 2), {
    contentType: 'application/json',
  });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  BOT_PATTERNS,
  JUNK_PATTERNS,
  stripHostSuffix,
  isBot,
  isJunk,
  preprocessParticipants,
  buildNormalizationMap,
  normalizeParticipants,
  applyNormalizationMap,
  loadParticipantMap,
  saveParticipantMap,
};
