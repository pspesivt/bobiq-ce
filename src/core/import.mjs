/**
 * Core Import Pipeline
 *
 * Transport-agnostic recording import logic. Used by:
 * - MCP server (import_recording tool)
 * - CLI commands (import-fireflies, future providers)
 * - Cloud Functions (potential webhook-triggered imports)
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { getKnownVocabulary } from './rag.mjs';

const require = createRequire(import.meta.url);
const { buildGcsPath } = require('../transcript/recall-downloader.js');
const {
  generateMetadata,
  buildFrontmatter,
  slugify,
  parseMeetingPlatform,
} = require('../transcript/transcript-formatter.js');
const { getGeminiModelName } = require('../utils/config.js');

// ---------------------------------------------------------------------------
// importRecording — core import pipeline
// ---------------------------------------------------------------------------

/**
 * Import a meeting with a pre-existing transcript.
 *
 * Creates recording folder at the correct meeting date path, writes
 * transcript.txt + metadata.json. Optionally saves provider notes.
 *
 * @param {Object} opts
 * @param {Bucket} opts.bucket - GCS bucket
 * @param {string} opts.tenant - Tenant ID
 * @param {string} opts.transcript - Pre-formatted transcript text with speaker labels
 * @param {string} [opts.geminiApiKey] - Gemini API key (for AI metadata when title/summary missing)
 * @param {string} [opts.title] - Meeting title (skip Gemini if provided with summary)
 * @param {string} [opts.summary] - Meeting summary (skip Gemini if provided with title)
 * @param {string} [opts.date] - Meeting date ISO 8601 (default: now)
 * @param {string} [opts.duration] - Duration string (e.g. "45 min")
 * @param {string[]} [opts.participants] - Participant names
 * @param {string[]} [opts.topics] - Topic slugs (skip Gemini topic extraction if provided)
 * @param {string} [opts.meetingUrl] - Original meeting URL
 * @param {string} [opts.source] - Import source (e.g. "fireflies", "otter.ai")
 * @param {string} [opts.language='en-US'] - BCP-47 language code
 * @param {string} [opts.idSuffix] - Deterministic recording ID suffix (for idempotent re-runs)
 * @param {Object} [opts.providerNotes] - Provider-specific notes to save
 * @param {string} opts.providerNotes.filename - e.g. "notes-fireflies.md"
 * @param {string} opts.providerNotes.content - Formatted markdown content
 * @returns {Promise<Object>} { status, recording_path, title, artifacts, ai_metadata, gcsPath }
 */
export async function importRecording({
  bucket, tenant, transcript, geminiApiKey,
  title, summary, date, duration, participants, topics,
  meetingUrl, source, language = 'en-US',
  idSuffix,
  providerNotes,
}) {
  // --- Validate ---
  if (!transcript || transcript.trim().length === 0) {
    return { status: 'error', error: 'transcript is required and must not be empty.' };
  }

  let meetingDate;
  if (date) {
    meetingDate = new Date(date);
    if (isNaN(meetingDate.getTime())) {
      return { status: 'error', error: `invalid date format "${date}". Use ISO 8601.` };
    }
  } else {
    meetingDate = new Date();
  }

  // --- Generate recording ID & GCS path ---
  const recordingId = idSuffix
    ? `import-${idSuffix}`
    : `import-${meetingDate.getTime()}-${randomBytes(4).toString('hex')}`;
  const gcsPath = buildGcsPath(meetingDate.toISOString(), recordingId, tenant);

  // --- Idempotency: check if transcript.txt already exists ---
  let existingTxt = null;
  try {
    const [content] = await bucket.file(`${gcsPath}transcript.txt`).download();
    existingTxt = content.toString();
  } catch {
    // File doesn't exist — proceed with import
  }

  if (existingTxt) {
    const recordingPath = gcsPath.replace(`${tenant}/recordings/`, '').replace(/\/$/, '');
    return {
      status: 'already_exists',
      recording_path: recordingPath,
      title: title || 'Unknown',
      gcsPath,
    };
  }

  // --- Gemini metadata extraction (if title/summary not provided) ---
  let aiGenerated = false;
  let detectedLanguages = [];
  let aiTopics = [];
  let aiParticipants = [];

  const needsAi = !title || !summary;
  if (needsAi && geminiApiKey) {
    try {
      const { GoogleGenAI } = require('@google/genai');
      const ai = new GoogleGenAI({ apiKey: geminiApiKey });
      const modelName = getGeminiModelName();

      // Load vocabulary for topic/participant coherence
      let vocab = { topics: [], participants: [] };
      try {
        vocab = await getKnownVocabulary(bucket, tenant);
      } catch (vocabErr) {
        console.warn('Failed to load vocabulary:', vocabErr.message);
      }

      const meta = await generateMetadata(transcript, ai, modelName, console, {
        knownTopics: vocab.topics,
        knownParticipants: vocab.participants,
      });
      if (!title) title = meta.title;
      if (!summary) summary = meta.summary;
      aiGenerated = meta.aiGenerated;
      detectedLanguages = meta.languages || [];
      aiTopics = meta.topics || [];
      aiParticipants = meta.participants || [];
    } catch (err) {
      console.warn('Gemini metadata extraction failed:', err.message);
    }
  }

  // Fallbacks
  if (!title) title = 'Meeting Recording';
  if (!summary) summary = 'Transcript of recorded meeting.';

  // Topics: prefer caller-supplied, fall back to AI-extracted
  const finalTopics = (topics && topics.length > 0) ? topics : aiTopics;

  const languages = detectedLanguages.length > 0
    ? detectedLanguages
    : [language];

  // --- Build transcript.txt ---
  const platform = parseMeetingPlatform(meetingUrl);
  const participantList = (participants || []).map(name => ({ name, isHost: false }));

  // Merge AI-detected participants with user-provided list
  if (aiParticipants.length > 0) {
    const existingNames = new Set(participantList.map(p => p.name.toLowerCase()));
    for (const aiName of aiParticipants) {
      if (!existingNames.has(aiName.toLowerCase())) {
        participantList.push({ name: aiName, isHost: false });
      }
    }
  }

  const frontmatter = buildFrontmatter({
    title,
    slug: slugify(title),
    type: platform,
    date: meetingDate.toISOString(),
    duration: duration || 'Unknown',
    languages,
    topics: finalTopics,
    participants: participantList,
    summary,
    aiGenerated,
  });

  const transcriptTxt = frontmatter + '\n\n' + transcript;

  // --- Build metadata.json ---
  const artifacts = ['transcript.txt'];
  const metadata = {
    recording: {
      id: recordingId,
      started_at: meetingDate.toISOString(),
      created_at: new Date().toISOString(),
    },
    bot: null,
    languages,
    import: {
      source: source || 'external',
      meeting_url: meetingUrl || null,
      title_provided: !!title,
      summary_provided: !!summary,
      participants_provided: !!(participants && participants.length > 0),
      ai_metadata: aiGenerated,
    },
    download_info: {
      downloaded_at: new Date().toISOString(),
      gcs_path: gcsPath,
      artifacts,
    },
  };

  // --- Save to GCS ---
  const savePromises = [
    bucket.file(`${gcsPath}transcript.txt`).save(transcriptTxt, { contentType: 'text/plain' }),
    bucket.file(`${gcsPath}metadata.json`).save(JSON.stringify(metadata, null, 2), { contentType: 'application/json' }),
  ];

  // Save provider notes if supplied
  if (providerNotes && providerNotes.filename && providerNotes.content) {
    savePromises.push(
      bucket.file(`${gcsPath}${providerNotes.filename}`).save(providerNotes.content, {
        contentType: 'text/markdown; charset=utf-8',
      }),
    );
    artifacts.push(providerNotes.filename);
  }

  await Promise.all(savePromises);

  // --- Build response ---
  const recordingPath = gcsPath.replace(`${tenant}/recordings/`, '').replace(/\/$/, '');

  return {
    status: 'imported',
    recording_path: recordingPath,
    title,
    artifacts,
    ai_metadata: aiGenerated,
    gcsPath,
  };
}

// ---------------------------------------------------------------------------
// uploadMediaFromUrl — stream media from URL to GCS
// ---------------------------------------------------------------------------

/**
 * Stream a media file from a URL directly to GCS.
 * Used by import providers for audio/video downloads.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} gcsPath - GCS folder path (with trailing slash)
 * @param {string} sourceUrl - HTTP(S) URL to download from
 * @param {string} targetFilename - Target filename in GCS (e.g. "audio.mp3", "video.mp4")
 * @returns {Promise<{ success: boolean, size?: number, error?: string }>}
 */
export async function uploadMediaFromUrl(bucket, gcsPath, sourceUrl, targetFilename) {
  if (!sourceUrl) {
    return { success: false, error: 'No source URL provided' };
  }

  try {
    const response = await fetch(sourceUrl, {
      signal: AbortSignal.timeout(10 * 60 * 1000), // 10 min timeout
    });

    if (!response.ok) {
      return { success: false, error: `HTTP ${response.status}: ${response.statusText}` };
    }

    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    const gcsFile = bucket.file(`${gcsPath}${targetFilename}`);
    const writeStream = gcsFile.createWriteStream({
      contentType,
      resumable: true,
    });

    await pipeline(response.body, writeStream);

    // Get file size
    const [metadata] = await gcsFile.getMetadata();
    const size = parseInt(metadata.size, 10) || 0;

    return { success: true, size };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
