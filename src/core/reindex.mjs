/**
 * Reindex Pipeline
 *
 * Rebuilds the embeddings index for all tenant meetings.
 * Backfills topics into transcript frontmatter via generateMetadata()
 * with chronologically accumulated vocabulary.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';
import { readIndex, writeIndex, indexMeeting, getKnownVocabulary, fetchKnowledgeBase } from './rag.mjs';
import {
  normalizeParticipants, applyNormalizationMap,
  loadParticipantMap, saveParticipantMap,
} from './participants.mjs';

const require = createRequire(import.meta.url);
const {
  parseFrontmatterFull,
} = require('../utils/embeddings.js');
const {
  generateMetadata,
  buildFrontmatter,
} = require('../transcript/transcript-formatter.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Read a text file from GCS, return string or null.
 */
async function readGcsText(bucket, path) {
  try {
    const [content] = await bucket.file(path).download();
    return content.toString();
  } catch {
    return null;
  }
}

/**
 * Extract date from recording path (YYYY/MM/DD/HHmmss-{id}).
 */
function dateFromPath(path) {
  const match = path.match(/^(\d{4})\/(\d{2})\/(\d{2})\//);
  if (!match) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

// ---------------------------------------------------------------------------
// reindexTenant — main pipeline
// ---------------------------------------------------------------------------

/**
 * Rebuild embeddings index for all tenant meetings.
 * Processes recordings chronologically so vocabulary accumulates naturally.
 * Backfills topics + participants into transcript frontmatter when missing.
 *
 * @param {Object} opts
 * @param {Bucket} opts.bucket - GCS bucket
 * @param {string} opts.tenant - Tenant ID
 * @param {string} opts.geminiApiKey - Gemini API key
 * @param {string} [opts.geminiModelName] - Gemini model for metadata generation
 * @param {boolean} [opts.dryRun] - Preview without writing
 * @param {Object} [opts.logger] - Logger
 * @param {Function} opts.listAllRecordings - async (bucket, prefix, listSubdirs) => string[]
 * @param {Function} opts.listSubdirs - From recordings.mjs
 * @param {string[]} [opts.filterPaths] - Specific recording paths to reindex
 * @param {string} [opts.date] - Filter by date (YYYY, YYYY-MM, YYYY-MM-DD)
 * @param {string} [opts.dateFrom] - Range start (YYYY-MM-DD)
 * @param {string} [opts.dateTo] - Range end (YYYY-MM-DD)
 * @param {boolean} [opts.normalizeParticipantsFlag] - Enable participant normalization (default: true)
 * @returns {Promise<{ indexed: number, backfilled: number, skipped: number, failed: string[], topicsVocabulary: number, participantsNormalized: number, participantsFiltered: number }>}
 */
async function reindexTenant({
  bucket, tenant, geminiApiKey, geminiModelName = 'gemini-2.5-flash-lite',
  dryRun = false, logger = console,
  listAllRecordings, listSubdirs,
  filterPaths, date, dateFrom, dateTo,
  normalizeParticipantsFlag = true,
}) {
  const prefix = `${tenant}/recordings/`;
  const isPartial = !!(filterPaths || date || dateFrom);

  // 1. Determine which recordings to process
  let paths;
  if (filterPaths && filterPaths.length > 0) {
    // Explicit paths provided
    paths = [...filterPaths];
    logger.info(`Reindexing ${paths.length} specific recording(s)`);
  } else if (date || dateFrom) {
    // Date-filtered listing
    const { expandDateParam, listRecordingsInRange } = await import('./recordings.mjs');
    let from, to;
    if (date) {
      const range = expandDateParam(date);
      from = range.from;
      to = range.to;
    } else {
      from = dateFrom;
      to = dateTo || new Date().toISOString().slice(0, 10);
    }
    logger.info(`Scanning ${prefix} for ${from} to ${to}...`);
    const result = await listRecordingsInRange(bucket, tenant, from, to, Infinity);
    paths = result.paths;
    logger.info(`Found ${paths.length} recordings in range`);
  } else {
    // Full reindex
    logger.info(`Scanning ${prefix}...`);
    paths = await listAllRecordings(bucket, prefix, listSubdirs);
    logger.info(`Found ${paths.length} recordings`);
  }

  // Sort oldest-first so vocabulary accumulates chronologically
  paths.sort((a, b) => a.localeCompare(b));

  // 2. Initialize Gemini client
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: geminiApiKey });

  // 3. Initialize vocabulary (grows as we process chronologically)
  // Partial reindex: pre-seed from existing index so topic backfill uses canonical names
  let knownTopics = [];
  let knownParticipants = [];
  if (isPartial) {
    const vocab = await getKnownVocabulary(bucket, tenant);
    knownTopics = vocab.topics;
    knownParticipants = vocab.participants;
    logger.info(`Pre-seeded vocabulary: ${knownTopics.length} topics, ${knownParticipants.length} participants`);
  }

  // 3b. Participant normalization pre-scan
  let normMap = null;
  let participantsNormalized = 0;
  let participantsFiltered = 0;

  if (normalizeParticipantsFlag) {
    if (isPartial) {
      // Partial reindex: load persisted map
      const persisted = await loadParticipantMap(bucket, tenant);
      if (persisted && persisted.map) {
        normMap = new Map(Object.entries(persisted.map));
        logger.info(`Loaded persisted participant map: ${normMap.size} entries`);
      } else {
        logger.info('No persisted participant map found, skipping normalization for partial reindex');
      }
    } else {
      // Full reindex: pre-scan all recordings for raw participant names
      logger.info('Pre-scanning recordings for participant names...');
      const allRawNames = new Set();
      for (const path of paths) {
        const recPrefix = `${prefix}${path}/`;
        const txt = await readGcsText(bucket, `${recPrefix}transcript.txt`);
        if (!txt) continue;
        const p = parseFrontmatterFull(txt);
        const participants = p?.frontmatter?.participants || [];
        for (const part of participants) {
          const name = typeof part === 'string' ? part : part.name || '';
          if (name) allRawNames.add(name);
        }
      }
      logger.info(`Found ${allRawNames.size} unique participant names across ${paths.length} recordings`);

      if (allRawNames.size > 0) {
        // Load KB for context
        const kbContent = await fetchKnowledgeBase(bucket, tenant);

        const { map, stats } = await normalizeParticipants({
          rawNames: [...allRawNames],
          kbContent: kbContent || '',
          ai,
          modelName: geminiModelName,
          logger,
        });
        normMap = map;

        // Save to GCS
        if (!dryRun) {
          const mapObj = {};
          for (const [k, v] of normMap) mapObj[k] = v;
          await saveParticipantMap(bucket, tenant, {
            generated_at: new Date().toISOString(),
            model: geminiModelName,
            source_count: stats.sourceCount,
            canonical_count: stats.canonicalCount,
            filtered_count: stats.filteredCount,
            map: mapObj,
          });
          logger.info('Saved participant map to GCS');
        }

        // Rate limit after LLM call
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  // 4. Process each recording (incremental: each saved to GCS immediately)
  let indexed = 0;
  const processedPaths = new Set();
  const allRecordingPaths = new Set(paths);
  let backfilled = 0;
  let skipped = 0;
  const failed = [];

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const recPrefix = `${prefix}${path}/`;

    // Read transcript.txt
    const transcriptTxt = await readGcsText(bucket, `${recPrefix}transcript.txt`);
    if (!transcriptTxt) {
      logger.info(`  [${i + 1}/${paths.length}] Skip ${path}: no transcript.txt`);
      skipped++;
      continue;
    }

    const parsed = parseFrontmatterFull(transcriptTxt);
    const fm = parsed?.frontmatter || {};
    let topics = fm.topics || [];
    let participants = fm.participants || [];

    // Backfill topics if missing from frontmatter
    let thisBackfilled = false;
    if (topics.length === 0) {
      logger.info(`  [${i + 1}/${paths.length}] Backfilling topics: ${path}`);

      try {
        const meta = await generateMetadata(parsed.body || transcriptTxt, ai, geminiModelName, logger, {
          knownTopics,
          knownParticipants,
        });
        topics = meta.topics || [];

        // Also upgrade participants if AI detected better names
        if (meta.participants && meta.participants.length > 0) {
          const existingNames = new Set(participants.map(p =>
            (typeof p === 'string' ? p : p.name || '').toLowerCase()
          ));
          for (const aiName of meta.participants) {
            const name = typeof aiName === 'string' ? aiName : '';
            if (name && !existingNames.has(name.toLowerCase())) {
              participants.push(typeof participants[0] === 'string' ? aiName : { name: aiName, isHost: false });
            }
          }
        }

        thisBackfilled = true;
        backfilled++;

        // Rate limit between Gemini calls
        await new Promise(r => setTimeout(r, 1000));
      } catch (err) {
        logger.warn(`    Backfill failed: ${err.message}`);
        failed.push(`${path}: backfill failed - ${err.message}`);
      }
    } else {
      logger.info(`  [${i + 1}/${paths.length}] Indexing: ${path} (${topics.length} topics)`);
    }

    // Extract participant names
    let participantNames = participants.map(p => typeof p === 'string' ? p : p.name || '');

    // Apply participant normalization
    let participantsChanged = false;
    if (normMap) {
      const normalizedNames = applyNormalizationMap(participantNames, normMap);
      if (normalizedNames.length !== participantNames.length ||
          normalizedNames.some((n, idx) => n !== participantNames[idx])) {
        participantsChanged = true;
        participantsNormalized += participantNames.filter((raw, idx) => {
          const canonical = normMap.get(raw);
          return canonical !== undefined && canonical !== raw;
        }).length;
        participantsFiltered += participantNames.filter(raw => normMap.get(raw) === null).length;
        participantNames = normalizedNames;
        // Rebuild participants array as objects for frontmatter
        participants = normalizedNames.map(name => ({ name, isHost: false }));
      }
    }

    // Update transcript.txt frontmatter when topics backfilled OR participants changed
    if (!dryRun && ((thisBackfilled && topics.length > 0) || participantsChanged)) {
      try {
        const participantObjs = participants.map(p =>
          typeof p === 'string' ? { name: p, isHost: false } : p
        );
        const updatedFrontmatter = buildFrontmatter({
          ...fm,
          topics,
          participants: participantObjs,
        });
        const updatedTxt = updatedFrontmatter + '\n\n' + (parsed.body || '');
        await bucket.file(`${recPrefix}transcript.txt`).save(updatedTxt, {
          contentType: 'text/plain; charset=utf-8',
        });
        const reasons = [];
        if (thisBackfilled) reasons.push(`${topics.length} topics`);
        if (participantsChanged) reasons.push('participants normalized');
        logger.info(`    Updated frontmatter: ${reasons.join(', ')}`);
      } catch (err) {
        logger.warn(`    Frontmatter update failed: ${err.message}`);
      }
    }

    // Accumulate vocabulary for subsequent meetings (use normalized names)
    for (const t of topics) if (t && !knownTopics.includes(t)) knownTopics.push(t);
    for (const name of participantNames) {
      if (name && !knownParticipants.includes(name)) knownParticipants.push(name);
    }

    // Index via indexMeeting() — generates embedding + upserts with optimistic concurrency
    const distilledNotes = await readGcsText(bucket, `${recPrefix}notes-distilled.md`);

    if (!dryRun) {
      const result = await indexMeeting(bucket, tenant, {
        path,
        title: fm.title || 'Unknown',
        date: fm.date || dateFromPath(path),
        duration: fm.duration || '',
        summary: fm.summary || '',
        participants: participantNames.filter(Boolean),
        topics,
        languages: fm.languages || [],
        distilledNotes: distilledNotes || '',
      }, geminiApiKey);

      if (result.success) {
        indexed++;
        processedPaths.add(path);
      } else {
        logger.warn(`    Index failed: ${result.error}`);
        failed.push(`${path}: index failed - ${result.error}`);
      }
    } else {
      indexed++;
      processedPaths.add(path);
    }

    // Rate limit between embedding calls
    await new Promise(r => setTimeout(r, 500));
  }

  // 5. Cleanup pass — remove stale entries for deleted/skipped recordings
  // Keep entries that we successfully processed OR that weren't in our scan
  // (i.e., added by concurrent writers during reindex). Only remove entries
  // that were in our recording list but failed/were skipped.
  if (!dryRun) {
    try {
      const { index, generation } = await readIndex(bucket, tenant);
      const before = index.entries.length;
      index.entries = index.entries.filter(e =>
        processedPaths.has(e.path) || !allRecordingPaths.has(e.path)
      );
      const removed = before - index.entries.length;
      if (removed > 0) {
        await writeIndex(bucket, tenant, index, generation);
        logger.info(`Cleanup: removed ${removed} stale entries`);
      }
    } catch (err) {
      logger.warn(`Cleanup pass failed (non-fatal): ${err.message}`);
    }
  }

  return {
    indexed,
    backfilled,
    skipped,
    failed,
    topicsVocabulary: knownTopics.length,
    total: paths.length,
    participantsNormalized,
    participantsFiltered,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export { reindexTenant };
