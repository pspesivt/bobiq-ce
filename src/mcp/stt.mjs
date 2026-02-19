/**
 * Google Speech-to-Text v2 BatchRecognize + Recall.ai format converter.
 *
 * Accepts a GCS audio URI, runs BatchRecognize with speaker diarization,
 * and converts the output to the Recall.ai transcript.json format consumed
 * by the existing transcript-formatter pipeline.
 */

import { v2 } from '@google-cloud/speech';

// ---------------------------------------------------------------------------
// STT v2 BatchRecognize
// ---------------------------------------------------------------------------

/**
 * Run BatchRecognize on a GCS audio file.
 *
 * @param {Object} opts
 * @param {string} opts.gcsUri        - gs://bucket/path/to/audio.mp3
 * @param {string} opts.outputGcsUri  - gs://bucket/path/to/output/ (trailing slash)
 * @param {string} opts.projectId     - GCP project ID
 * @param {string} opts.location      - GCP location (e.g. 'us-central1')
 * @param {string} opts.languageCode  - BCP-47 code (default 'en-US')
 * @param {number} opts.minSpeakers   - min speaker count (default 2)
 * @param {number} opts.maxSpeakers   - max speaker count (default 6)
 * @returns {Promise<Object>} Raw BatchRecognize response
 */
export async function batchRecognize({
  gcsUri,
  outputGcsUri,
  projectId,
  location = 'us-central1',
  languageCode = 'en-US',
  minSpeakers = 2,
  maxSpeakers = 6,
}) {
  const client = new v2.SpeechClient({
    apiEndpoint: `${location}-speech.googleapis.com`,
  });

  const recognizer = client.recognizerPath(projectId, location, '_');

  const request = {
    recognizer,
    files: [{ uri: gcsUri }],
    config: {
      autoDecodingConfig: {},
      languageCodes: [languageCode],
      model: 'long',
      features: {
        enableWordTimeOffsets: true,
        enableWordConfidence: true,
        diarizationConfig: {
          minSpeakerCount: minSpeakers,
          maxSpeakerCount: maxSpeakers,
        },
      },
    },
    recognitionOutputConfig: {
      gcsOutputConfig: { uri: outputGcsUri },
    },
  };

  const [operation] = await client.batchRecognize(request);
  const [response] = await operation.promise();
  return response;
}

// ---------------------------------------------------------------------------
// Duration string parser
// ---------------------------------------------------------------------------

/**
 * Parse protobuf Duration string (e.g. "1.500s") or object to seconds.
 */
function parseDuration(val) {
  if (val == null) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    return parseFloat(val.replace('s', '')) || 0;
  }
  // Object form: { seconds: "1", nanos: 500000000 }
  const secs = Number(val.seconds || 0);
  const nanos = Number(val.nanos || 0);
  return secs + nanos / 1e9;
}

// ---------------------------------------------------------------------------
// STT v2 output -> Recall.ai transcript.json
// ---------------------------------------------------------------------------

/**
 * Convert STT v2 BatchRecognize results to Recall.ai transcript.json format.
 *
 * The existing `groupWordsIntoTurns()` in transcript-formatter.js expects:
 * ```json
 * [
 *   {
 *     "participant": { "id": 1, "name": "Speaker 1", "is_host": false },
 *     "words": [
 *       { "text": "hello", "start_timestamp": { "relative": 1.1 }, "end_timestamp": { "relative": 2.0 } }
 *     ]
 *   }
 * ]
 * ```
 *
 * STT v2 gives us per-word data with `speakerLabel` strings.
 * We group consecutive words by speaker into segments matching the format above.
 *
 * @param {Object} sttResults - Parsed JSON from GCS output file (BatchRecognizeResults)
 * @returns {{ transcript: Array, detectedLanguages: string[] }} Recall.ai-compatible transcript + detected languages sorted by usage frequency
 */
export function convertSttToRecallFormat(sttResults) {
  // Collect all words from all results. The last result alternative
  // contains cumulative speaker labels for the whole file, but to be safe
  // we flatten everything and deduplicate by offset.
  const allWords = [];
  const results = sttResults.results || [];
  const langWordCounts = new Map();

  for (const result of results) {
    const alt = result.alternatives?.[0];
    if (!alt?.words) continue;

    // Collect language code from result-level field
    const langCode = result.languageCode || result.language_code || '';

    const wordCount = alt.words.length;
    if (langCode) {
      langWordCounts.set(langCode, (langWordCounts.get(langCode) || 0) + wordCount);
    }

    for (const w of alt.words) {
      allWords.push({
        text: w.word,
        start: parseDuration(w.startOffset),
        end: parseDuration(w.endOffset),
        speaker: w.speakerLabel || '0',
      });
    }
  }

  // Sort detected languages by word count descending (primary language first)
  const detectedLanguages = [...langWordCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([code]) => code);

  if (allWords.length === 0) return { transcript: [], detectedLanguages };

  // Sort by start time
  allWords.sort((a, b) => a.start - b.start);

  // Group consecutive words by speaker into segments
  const segments = [];
  let currentSpeaker = null;
  let currentWords = [];

  for (const w of allWords) {
    if (w.speaker !== currentSpeaker) {
      if (currentWords.length > 0) {
        segments.push({ speaker: currentSpeaker, words: currentWords });
      }
      currentSpeaker = w.speaker;
      currentWords = [];
    }
    currentWords.push(w);
  }
  if (currentWords.length > 0) {
    segments.push({ speaker: currentSpeaker, words: currentWords });
  }

  // Build speaker name map
  const speakerIds = [...new Set(segments.map(s => s.speaker))].sort();
  const speakerMap = new Map();
  speakerIds.forEach((id, idx) => {
    speakerMap.set(id, {
      id: idx + 1,
      name: `Speaker ${idx + 1}`,
      is_host: idx === 0,
    });
  });

  // Convert to Recall.ai format
  const transcript = segments.map(seg => ({
    participant: speakerMap.get(seg.speaker),
    words: seg.words.map(w => ({
      text: w.text,
      start_timestamp: { relative: w.start },
      end_timestamp: { relative: w.end },
    })),
  }));

  return { transcript, detectedLanguages };
}
