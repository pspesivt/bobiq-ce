/**
 * Meeting Notes Generation Pipeline
 *
 * Extracted from server.mjs so both MCP tool and CLI can call the same code.
 * Zero pipeline duplication.
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { GoogleGenAI } from '@google/genai';
import { createRequire } from 'node:module';
import { renderProtocol, getProtocol, listProtocols } from './protocols.mjs';
import {
  indexMeeting,
  queryRelevantMeetings,
  fetchSoul,
  fetchKnowledgeBase,
  parseTopicsFromOutput,
  formatPreviousMeetings,
  parseFrontmatterFull,
} from './rag.mjs';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// generateNotesInternal — single protocol execution
// ---------------------------------------------------------------------------

/**
 * Internal notes generation pipeline. Handles a single protocol execution.
 * Used by generateNotes() and recursively for distilled prerequisite.
 *
 * @param {Object} opts
 * @param {Bucket} opts.bucket - GCS bucket
 * @param {string} opts.tenant - Tenant ID
 * @param {string} opts.recordingPath - Recording path (YYYY/MM/DD/HHmmss-{id})
 * @param {string} opts.prefix - Full GCS prefix ({tenant}/recordings/{path}/)
 * @param {string} opts.protocol - Protocol name
 * @param {string} opts.transcriptTxt - transcript.txt content
 * @param {Object} opts.parsed - Parsed frontmatter result from parseFrontmatterFull
 * @param {string} opts.geminiApiKey - Gemini API key
 * @param {string} [opts.context] - Additional context for prompt
 * @returns {Promise<{ notes?: string, topics?: string[], log?: string[], error?: string }>}
 */
async function generateNotesInternal({
  bucket, tenant, recordingPath, prefix,
  protocol, transcriptTxt, parsed, geminiApiKey,
  context, force,
}) {
  const log = [];
  const fm = parsed?.frontmatter || {};
  const meetingTitle = fm.title || 'Unknown';
  const meetingDate = fm.date || recordingPath.slice(0, 10).replace(/\//g, '-');
  const duration = fm.duration || '';
  const meetingType = fm.type || '';
  const participants = fm.participants || [];
  const summary = fm.summary || '';
  const languages = fm.languages || [];

  // Get protocol definition
  const protocolDef = await getProtocol(protocol, bucket, tenant);
  if (!protocolDef) {
    const available = await listProtocols(bucket, tenant);
    const names = available.map(p => p.name).join(', ');
    return { error: `Unknown protocol: "${protocol}". Available: ${names}` };
  }
  const meta = protocolDef.meta;

  // Fetch soul (AI personality) — applies to all protocols as systemInstruction
  const soul = await fetchSoul(bucket, tenant);
  if (soul) {
    log.push('[soul] Loaded AI personality for systemInstruction');
  }

  // RAG retrieval — gated on protocol frontmatter `rag: true`
  let previousMeetings = '';
  let kbContent = '';

  if (meta.rag) {
    const ragResult = await queryRelevantMeetings(bucket, tenant, {
      text: [meetingTitle, summary].filter(Boolean).join('\n\n'),
      participants,
      topics: [],
      currentPath: recordingPath,
      date: meetingDate,
    }, {
      topK: meta.top_k || 10,
      weights: meta.weights,
      maxContextTokens: meta.max_context_tokens || 30000,
      minScore: meta.min_score || 0,
      requireOverlap: meta.require_overlap || false,
    }, geminiApiKey);

    log.push(ragResult.log);
    previousMeetings = formatPreviousMeetings(ragResult.results);

    const kb = await fetchKnowledgeBase(bucket, tenant);
    if (kb.warning) {
      log.push(`[warning] ${kb.warning}`);
    }
    kbContent = kb.content;
  } else {
    log.push(`[rag] Skipped (protocol "${protocol}" has rag: false)`);
  }

  // Render protocol template
  const templateVars = {
    transcript: transcriptTxt,
    participants: participants.join(', '),
    meeting_title: meetingTitle,
    meeting_date: meetingDate,
    duration,
    meeting_type: meetingType,
    knowledge_base: kbContent,
    previous_meetings: previousMeetings,
    context: context || '',
    languages: languages.join(', '),
  };

  const rendered = await renderProtocol(protocol, templateVars, bucket, tenant);
  if (!rendered) {
    return { error: `Failed to render protocol template: ${protocol}` };
  }

  // Call Gemini
  const modelName = process.env.GEMINI_NOTES_MODEL || meta.model || 'gemini-3-flash-preview';
  const ai = new GoogleGenAI({ apiKey: geminiApiKey });

  const config = {};
  if (meta.thinking_level) {
    config.thinkingConfig = { thinkingLevel: meta.thinking_level };
  }
  if (soul) {
    config.systemInstruction = soul;
  }

  let geminiOutput;
  try {
    const response = await ai.models.generateContent({
      model: modelName,
      contents: rendered.rendered,
      config,
    });
    geminiOutput = response.text;
  } catch (err) {
    // Retry once with backoff
    log.push(`[retry] Gemini call failed: ${err.message}. Retrying in 3s...`);
    await new Promise(r => setTimeout(r, 3000));
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: rendered.rendered,
        config,
      });
      geminiOutput = response.text;
    } catch (retryErr) {
      return { error: `Gemini generation failed: ${retryErr.message}`, log };
    }
  }

  // Parse topics if distilled protocol
  let topics = [];
  let notesContent = geminiOutput;
  if (protocol === 'distilled') {
    const topicResult = parseTopicsFromOutput(geminiOutput);
    topics = topicResult.topics;
    notesContent = geminiOutput;
    log.push(`[topics] Extracted ${topics.length} topics: ${topics.join(', ')}`);
  }

  // Prepend YAML metadata frontmatter
  const metaHeader = [
    '---',
    `title: "${meetingTitle}"`,
    `date: ${meetingDate}`,
    duration ? `duration: ${duration}` : null,
    meetingType ? `type: ${meetingType}` : null,
    ...(languages.length > 0 ? ['languages:', ...languages.map(l => `  - ${l}`)] : []),
    participants.length > 0 ? 'participants:' : null,
    ...participants.map(p => `  - ${p}`),
    `protocol: ${protocol}`,
    `model: ${modelName}`,
    `generated: ${new Date().toISOString()}`,
    '---',
    '',
  ].filter(l => l !== null).join('\n');

  notesContent = metaHeader + notesContent;

  // Save notes to GCS
  const notesFilename = `notes-${protocol}.md`;
  try {
    await bucket.file(`${prefix}${notesFilename}`).save(notesContent, {
      contentType: 'text/markdown; charset=utf-8',
    });
    log.push(`[saved] ${notesFilename} → ${prefix}${notesFilename}`);
  } catch (err) {
    log.push(`[error] Failed to save ${notesFilename}: ${err.message}`);
    // Return notes even if save failed — user can still see them
    return { notes: notesContent, topics, log, error: `Save failed: ${err.message} (notes included in response)` };
  }

  return { notes: notesContent, topics, log };
}

// ---------------------------------------------------------------------------
// generateNotes — full pipeline wrapper
// ---------------------------------------------------------------------------

/**
 * Full notes generation pipeline: prerequisite generation, idempotency, indexing.
 * Called by both MCP tool handler and CLI command.
 *
 * @param {Object} opts
 * @param {Bucket} opts.bucket - GCS bucket
 * @param {string} opts.tenant - Tenant ID
 * @param {string} opts.recordingPath - Recording path (YYYY/MM/DD/HHmmss-{id})
 * @param {string} opts.geminiApiKey - Gemini API key
 * @param {string} [opts.protocol='detailed-notes'] - Protocol name
 * @param {string} [opts.context] - Additional context for prompt
 * @param {Function} opts.readGcsText - async (path) => string|null
 * @returns {Promise<{ notes?: string, log: string[], error?: string, topics?: string[] }>}
 */
async function generateNotes({
  bucket, tenant, recordingPath, geminiApiKey,
  protocol = 'detailed-notes', context, readGcsText, force,
}) {
  const prefix = `${tenant}/recordings/${recordingPath}/`;
  const output = [];

  // Validate protocol exists
  const protocolDef = await getProtocol(protocol, bucket, tenant);
  if (!protocolDef) {
    const available = (await listProtocols(bucket, tenant)).map(p => p.name).join(', ');
    return { log: [], error: `Unknown protocol: "${protocol}". Available: ${available}` };
  }

  // Validate Gemini API key
  if (!geminiApiKey) {
    return { log: [], error: 'GEMINI_API_KEY not configured.' };
  }

  // Fetch transcript.txt and parse frontmatter
  const transcriptTxt = await readGcsText(`${prefix}transcript.txt`);
  if (!transcriptTxt) {
    return { log: [], error: 'No transcript found. Generate transcript.txt first.' };
  }

  const parsed = parseFrontmatterFull(transcriptTxt);
  const fm = parsed?.frontmatter || {};
  const meetingTitle = fm.title || 'Unknown';
  const meetingDate = fm.date || recordingPath.slice(0, 10).replace(/\//g, '-');
  const duration = fm.duration || '';
  const participants = fm.participants || [];
  const summary = fm.summary || '';
  const languages = fm.languages || [];

  // PREREQUISITE: if protocol != "distilled", ensure distilled notes exist
  let distilledNotes = null;
  let topics = [];

  if (protocol !== 'distilled') {
    distilledNotes = await readGcsText(`${prefix}notes-distilled.md`);

    if (!distilledNotes) {
      // Note: force only applies to the requested protocol, not the prerequisite
      output.push('[auto-generating distilled notes as prerequisite...]');

      // Generate distilled first
      const distilledResult = await generateNotesInternal({
        bucket, tenant, recordingPath, prefix,
        protocol: 'distilled', transcriptTxt, parsed, geminiApiKey,
        context,
      });

      if (distilledResult.error) {
        return { log: output, error: `Error generating prerequisite distilled notes: ${distilledResult.error}` };
      }

      distilledNotes = distilledResult.notes;
      topics = distilledResult.topics || [];
      output.push(...(distilledResult.log || []));
      output.push('[distilled notes generated successfully]');
      output.push('');
    } else {
      // Parse topics from existing distilled notes
      const topicResult = parseTopicsFromOutput(distilledNotes);
      topics = topicResult.topics;
    }

    // Index meeting (embedding + upsert)
    const indexResult = await indexMeeting(bucket, tenant, {
      path: recordingPath,
      title: meetingTitle,
      date: meetingDate,
      duration,
      summary,
      participants,
      topics,
      languages,
      distilledNotes,
    }, geminiApiKey);

    if (!indexResult.success) {
      output.push(`[warning] Index upsert failed: ${indexResult.error}`);
    }
  }

  // Check idempotency: skip if notes already exist for requested protocol
  const notesFilename = `notes-${protocol}.md`;
  const existingNotes = await readGcsText(`${prefix}${notesFilename}`);
  if (existingNotes && !force) {
    // For distilled protocol: ensure meeting is indexed even when skipping
    if (protocol === 'distilled') {
      const topicResult = parseTopicsFromOutput(existingNotes);
      const indexResult = await indexMeeting(bucket, tenant, {
        path: recordingPath,
        title: meetingTitle,
        date: meetingDate,
        duration,
        summary,
        participants,
        topics: topicResult.topics,
        languages,
        distilledNotes: existingNotes,
      }, geminiApiKey);

      if (!indexResult.success) {
        output.push(`[warning] Index upsert failed: ${indexResult.error}`);
      } else {
        output.push(`[indexed] Embedding upserted for ${recordingPath}`);
      }
    }

    return {
      notes: existingNotes,
      log: output,
      error: null,
      skipped: true,
    };
  }

  // Generate notes for the requested protocol
  const result = await generateNotesInternal({
    bucket, tenant, recordingPath, prefix,
    protocol, transcriptTxt, parsed, geminiApiKey,
    context, force,
  });

  if (result.error) {
    return { log: [...output, ...(result.log || [])], error: `Error generating notes: ${result.error}` };
  }

  output.push(...(result.log || []));

  // If distilled: also index the meeting
  if (protocol === 'distilled') {
    const indexResult = await indexMeeting(bucket, tenant, {
      path: recordingPath,
      title: meetingTitle,
      date: meetingDate,
      duration,
      summary,
      participants,
      topics: result.topics || [],
      languages,
      distilledNotes: result.notes,
    }, geminiApiKey);

    if (!indexResult.success) {
      output.push(`[warning] Index upsert failed: ${indexResult.error}`);
    } else {
      output.push(`[indexed] Embedding upserted for ${recordingPath}`);
    }
  }

  return {
    notes: result.notes,
    topics: result.topics || [],
    log: output,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  generateNotesInternal,
  generateNotes,
};
