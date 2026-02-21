/**
 * Transcript Formatter
 *
 * Converts Recall.ai transcript JSON to human-readable text format
 * with YAML frontmatter and Gemini-generated title/summary.
 *
 * Modified from project codebase to accept injected storage client.
 */

// @google/genai loaded via dynamic import() inside async functions (CJS compat)
const fs = require('fs');
const path = require('path');

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Slugify a string for use in filenames
 */
function slugify(str) {
  return str
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50);
}

/**
 * Generate filename from date and title
 * Format: YYYYMMDD-HHMMSS-slugified-title.txt
 */
function generateFilename(dateStr, title) {
  const date = new Date(dateStr);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');

  const timestamp = `${year}${month}${day}-${hours}${minutes}${seconds}`;
  const slug = slugify(title);

  return `${timestamp}-${slug}.txt`;
}

/**
 * Parse meeting platform from URL
 */
function parseMeetingPlatform(url) {
  if (!url) return 'Video Conference';

  let urlStr = url;
  if (typeof url === 'object') {
    urlStr = url.url || url.meeting_url || '';
  }

  if (typeof urlStr !== 'string' || !urlStr) {
    return 'Video Conference';
  }

  const urlLower = urlStr.toLowerCase();

  if (urlLower.includes('zoom.us') || urlLower.includes('zoomgov.com')) {
    return 'Zoom Meeting';
  }
  if (urlLower.includes('meet.google.com')) {
    return 'Google Meet';
  }
  if (urlLower.includes('teams.microsoft.com') || urlLower.includes('teams.live.com')) {
    return 'Microsoft Teams';
  }
  if (urlLower.includes('webex.com')) {
    return 'Webex Meeting';
  }
  if (urlLower.includes('gotomeeting.com')) {
    return 'GoToMeeting';
  }
  if (urlLower.includes('bluejeans.com')) {
    return 'BlueJeans';
  }

  return 'Video Conference';
}

/**
 * Format seconds as timestamp string [HH:MM:SS] or [MM:SS]
 */
function formatTimestamp(seconds) {
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  if (hours > 0) {
    return `[${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
  }
  return `[${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
}

/**
 * Format duration in human readable form
 */
function formatDuration(seconds) {
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);

  return parts.join(' ');
}

/**
 * Group transcript words into speaker turns
 */
function groupWordsIntoTurns(transcriptJson) {
  if (!Array.isArray(transcriptJson) || transcriptJson.length === 0) {
    return [];
  }

  const speakerSegments = new Map();

  for (const entry of transcriptJson) {
    const speaker = entry.participant?.name || 'Unknown Speaker';
    const isHost = entry.participant?.is_host || false;
    const speakerId = entry.participant?.id ?? speaker;
    const words = entry.words || [];

    if (words.length === 0) continue;

    const startTime = words[0]?.start_timestamp?.relative || 0;
    const endTime = words[words.length - 1]?.end_timestamp?.relative || startTime;
    const text = words.map(w => w.text).join(' ');

    if (!speakerSegments.has(speakerId)) {
      speakerSegments.set(speakerId, {
        speaker,
        isHost,
        speakerId,
        segments: []
      });
    }

    speakerSegments.get(speakerId).segments.push({
      startTime,
      endTime,
      text
    });
  }

  const GAP_THRESHOLD = 10;
  const allTurns = [];

  for (const speakerData of speakerSegments.values()) {
    speakerData.segments.sort((a, b) => a.startTime - b.startTime);

    let currentTurn = null;

    for (const seg of speakerData.segments) {
      const shouldMerge = currentTurn &&
        (seg.startTime - currentTurn.endTime) < GAP_THRESHOLD;

      if (shouldMerge) {
        currentTurn.text += ' ' + seg.text;
        currentTurn.endTime = seg.endTime;
      } else {
        if (currentTurn) {
          allTurns.push({
            speaker: speakerData.speaker,
            isHost: speakerData.isHost,
            startTime: currentTurn.startTime,
            text: currentTurn.text
          });
        }
        currentTurn = {
          startTime: seg.startTime,
          endTime: seg.endTime,
          text: seg.text
        };
      }
    }

    if (currentTurn) {
      allTurns.push({
        speaker: speakerData.speaker,
        isHost: speakerData.isHost,
        startTime: currentTurn.startTime,
        text: currentTurn.text
      });
    }
  }

  allTurns.sort((a, b) => a.startTime - b.startTime);

  return allTurns;
}

/**
 * Calculate total duration from transcript
 */
function calculateDuration(transcriptJson) {
  let maxTime = 0;

  for (const entry of transcriptJson || []) {
    for (const word of entry.words || []) {
      const endTime = word.end_timestamp?.relative || 0;
      if (endTime > maxTime) {
        maxTime = endTime;
      }
    }
  }

  return maxTime;
}

/**
 * Extract unique participants from transcript
 */
function extractParticipants(transcriptJson, participantsJson) {
  const participantMap = new Map();

  if (Array.isArray(participantsJson)) {
    for (const p of participantsJson) {
      if (p.name) {
        participantMap.set(p.id, {
          name: p.name,
          isHost: p.is_host || false
        });
      }
    }
  }

  for (const entry of transcriptJson || []) {
    const p = entry.participant;
    if (p && p.name && !participantMap.has(p.id)) {
      participantMap.set(p.id, {
        name: p.name,
        isHost: p.is_host || false
      });
    }
  }

  const nameMap = new Map();
  for (const p of participantMap.values()) {
    const existing = nameMap.get(p.name);
    if (!existing || p.isHost) {
      nameMap.set(p.name, p);
    }
  }

  const participants = Array.from(nameMap.values());
  participants.sort((a, b) => {
    if (a.isHost && !b.isHost) return -1;
    if (!a.isHost && b.isHost) return 1;
    return a.name.localeCompare(b.name);
  });

  return participants;
}

/**
 * Build plain text from speaker turns (for Gemini input)
 */
function turnsToPlainText(turns) {
  return turns.map(turn => `${turn.speaker}: ${turn.text}`).join('\n\n');
}

/**
 * Check if an error is transient and worth retrying
 */
function isTransientError(error) {
  const msg = error.message || '';
  const transientPatterns = [
    '503', '429', '500',
    'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
    'socket hang up', 'network error',
    'high demand', 'overloaded', 'unavailable'
  ];
  return transientPatterns.some(p => msg.toLowerCase().includes(p.toLowerCase()));
}

/**
 * Generate title and summary using Gemini API
 * Returns { title, summary, aiGenerated } where aiGenerated=false means Gemini failed.
 */
async function generateMetadata(transcriptText, ai, modelName, logger, {
  knownTopics = [],
  knownParticipants = [],
} = {}) {
  const defaultResult = {
    title: 'Meeting Recording',
    summary: 'Transcript of recorded meeting.',
    aiGenerated: false,
    languages: [],
    topics: [],
    participants: [],
  };

  if (!ai || !transcriptText || transcriptText.trim().length < 50) {
    return defaultResult;
  }

  const topicsSection = knownTopics.length > 0
    ? `\nKNOWN TOPIC VOCABULARY (ALWAYS prefer reusing these when applicable, create new slugs only for genuinely new themes):\n${knownTopics.join(', ')}\n`
    : '';

  const participantsSection = knownParticipants.length > 0
    ? `\nKNOWN PARTICIPANTS (map identified speakers to these when names match):\n${knownParticipants.join(', ')}\n`
    : '';

  const prompt = `Analyze this meeting transcript and provide:
1. A concise, descriptive title (5 words maximum)
2. An ultra-concise summary (2 sentences maximum, focus on key topics discussed and any decisions made)
3. Languages spoken in the meeting as BCP-47 codes (e.g. "en-US", "es-ES", "ru-RU"). Order by predominance — most spoken language first. If unsure about regional variant, use the base region (e.g. "en-US" for English).
4. 3-8 kebab-case topic slugs capturing key themes, projects, or workstreams discussed.
   Rules: be specific ("auth-migration" not "backend"), no filler ("general-discussion", "updates")
5. Identified participants: analyze the conversation to identify who is speaking. Look for:
   - Self-introductions ("Hi, I'm Alice")
   - Name references in conversation ("Beacon, what do you think?")
   - Sign-offs, greetings, or any name mentions
   Map identified names to known participants when there's a match.
${topicsSection}${participantsSection}
Transcript:
${transcriptText}

Respond ONLY with valid JSON:
{"title": "Short Title Here", "summary": "Two sentence summary.", "languages": ["en-US"], "topics": ["topic-one", "topic-two"], "participants": ["Alice Johnson", "Beacon Smith"]}`;

  const MAX_RETRIES = 3;
  const BASE_DELAY_MS = 2000;
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          temperature: 0.5,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingBudget: 24576 },
        },
      });
      const responseText = result.text.trim();

      let jsonStr = responseText;

      const jsonMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (jsonMatch) {
        jsonStr = jsonMatch[1].trim();
      }

      const parsed = JSON.parse(jsonStr);

      return {
        title: parsed.title || defaultResult.title,
        summary: parsed.summary || defaultResult.summary,
        aiGenerated: true,
        languages: Array.isArray(parsed.languages) ? parsed.languages : [],
        topics: Array.isArray(parsed.topics) ? parsed.topics.slice(0, 8).map(String) : [],
        participants: Array.isArray(parsed.participants) ? parsed.participants.filter(p => typeof p === 'string') : [],
      };
    } catch (error) {
      lastError = error;

      if (!isTransientError(error) || attempt === MAX_RETRIES) {
        break;
      }

      const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
      logger?.warn?.(`Gemini API attempt ${attempt}/${MAX_RETRIES} failed: ${error.message}, retrying in ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  logger?.warn?.(`Gemini API failed after ${MAX_RETRIES} attempts: ${lastError.message}, using defaults`);
  return defaultResult;
}

/**
 * Build YAML frontmatter string
 */
function buildFrontmatter(data) {
  const lines = ['---'];

  lines.push(`title: ${data.title}`);
  if (data.slug) {
    lines.push(`slug: ${data.slug}`);
  }
  lines.push(`type: ${data.type}`);
  lines.push(`date: ${data.date}`);
  lines.push(`duration: ${data.duration}`);

  if (data.languages && data.languages.length > 0) {
    lines.push('languages:');
    for (const lang of data.languages) {
      lines.push(`  - ${lang}`);
    }
  }

  if (data.topics && data.topics.length > 0) {
    lines.push('topics:');
    for (const t of data.topics) {
      lines.push(`  - ${t}`);
    }
  }

  if (data.participants && data.participants.length > 0) {
    lines.push('participants:');
    for (const p of data.participants) {
      const hostMarker = p.isHost ? ' (host)' : '';
      lines.push(`  - ${p.name}${hostMarker}`);
    }
  }

  const escapedSummary = data.summary
    .replace(/\n/g, ' ')
    .replace(/"/g, '\\"');
  lines.push(`summary: "${escapedSummary}"`);

  if (data.aiGenerated !== undefined) {
    lines.push(`ai_generated: ${data.aiGenerated}`);
  }

  lines.push('---');

  return lines.join('\n');
}

/**
 * Build formatted transcript body
 */
function buildTranscriptBody(turns) {
  return turns.map(turn => {
    const timestamp = formatTimestamp(turn.startTime);
    return `${timestamp} ${turn.speaker}: ${turn.text}`;
  }).join('\n\n');
}

// ============================================================================
// MAIN FUNCTIONS
// ============================================================================

/**
 * Format a single transcript from GCS
 *
 * @param {Object} options
 * @param {string} options.gcsPath - Full GCS path to recording folder
 * @param {Bucket} options.bucket - GCS bucket instance (pre-configured)
 * @param {string} options.geminiApiKey - Gemini API key
 * @param {string} options.geminiModelName - Gemini model name
 * @param {string} options.localOutputDir - Local directory to save transcripts
 * @param {boolean} options.dryRun - If true, don't write result
 * @param {Object} options.logger - Logger instance
 * @returns {Promise<{success: boolean, gcsPath?: string, localPath?: string, error?: string}>}
 */
async function formatSingleTranscript(options) {
  const {
    gcsPath,
    bucket,
    geminiApiKey,
    geminiModelName = 'gemini-2.5-flash-lite',
    localOutputDir = path.join(process.cwd(), 'transcripts'),
    dryRun = false,
    logger = console,
    languages: preDetectedLanguages,
  } = options;

  const bucketName = bucket.name;
  const folderPath = gcsPath.replace(/\/$/, '');

  try {
    // Download transcript.json
    const transcriptFile = bucket.file(`${folderPath}/transcript.json`);
    const [transcriptExists] = await transcriptFile.exists();

    if (!transcriptExists) {
      return { success: false, error: 'transcript.json not found' };
    }

    const [transcriptBuffer] = await transcriptFile.download();
    const transcriptJson = JSON.parse(transcriptBuffer.toString());

    // Download metadata.json (optional)
    let metadata = {};
    const metadataFile = bucket.file(`${folderPath}/metadata.json`);
    const [metadataExists] = await metadataFile.exists();

    if (metadataExists) {
      const [metadataBuffer] = await metadataFile.download();
      metadata = JSON.parse(metadataBuffer.toString());
    }

    // Download participants.json (optional)
    let participantsJson = null;
    const participantsFile = bucket.file(`${folderPath}/participants.json`);
    const [participantsExists] = await participantsFile.exists();

    if (participantsExists) {
      const [participantsBuffer] = await participantsFile.download();
      participantsJson = JSON.parse(participantsBuffer.toString());
    }

    // Process transcript
    const turns = groupWordsIntoTurns(transcriptJson);
    const duration = calculateDuration(transcriptJson);
    const participants = extractParticipants(transcriptJson, participantsJson);

    // Get meeting info from metadata
    const meetingUrl = metadata.bot?.meeting_url || '';
    const meetingType = parseMeetingPlatform(meetingUrl);
    const meetingDate = metadata.recording?.started_at || new Date().toISOString();

    // Generate title, summary, topics, and participant inference using Gemini
    let generatedMeta = { title: 'Meeting Recording', summary: 'Transcript of recorded meeting.', aiGenerated: false, topics: [], participants: [] };

    if (geminiApiKey) {
      const { GoogleGenAI } = await import('@google/genai');
      const ai = new GoogleGenAI({ apiKey: geminiApiKey });

      // Load vocabulary from embeddings index for topic/participant coherence
      let vocab = { topics: [], participants: [] };
      try {
        const tenant = folderPath.split('/')[0]; // e.g. "myco/recordings/..." -> "myco"
        if (tenant) {
          const { getKnownVocabulary } = await import('../core/rag.mjs');
          vocab = await getKnownVocabulary(bucket, tenant);
        }
      } catch (err) {
        logger?.warn?.(`Failed to load vocabulary: ${err.message}`);
      }

      const plainText = turnsToPlainText(turns);
      generatedMeta = await generateMetadata(plainText, ai, geminiModelName, logger, {
        knownTopics: vocab.topics,
        knownParticipants: vocab.participants,
      });

      // Rate limit
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    // Resolve languages: prefer pre-detected (STT v2), fall back to Gemini-detected
    const languages = (preDetectedLanguages && preDetectedLanguages.length > 0)
      ? preDetectedLanguages
      : (generatedMeta.languages || []);

    // Merge AI-detected participants with transcript speaker labels
    // AI participants fill gaps when speaker labels are generic ("Speaker 1")
    let mergedParticipants = participants;
    if (generatedMeta.participants && generatedMeta.participants.length > 0) {
      const existingNames = new Set(participants.map(p => p.name.toLowerCase()));
      for (const aiName of generatedMeta.participants) {
        const name = typeof aiName === 'string' ? aiName : '';
        if (name && !existingNames.has(name.toLowerCase())) {
          mergedParticipants.push({ name: aiName, isHost: false });
        }
      }
    }

    // Build output
    const slug = slugify(generatedMeta.title);
    const frontmatter = buildFrontmatter({
      title: generatedMeta.title,
      slug,
      type: meetingType,
      date: meetingDate,
      duration: formatDuration(duration),
      languages,
      topics: generatedMeta.topics || [],
      participants: mergedParticipants,
      summary: generatedMeta.summary,
      aiGenerated: generatedMeta.aiGenerated
    });

    const body = buildTranscriptBody(turns);
    const output = `${frontmatter}\n\n${body}\n`;

    // Generate paths
    const gcsOutputPath = `${folderPath}/transcript.txt`;
    const localFilename = generateFilename(meetingDate, generatedMeta.title);
    const localOutputPath = path.join(localOutputDir, localFilename);

    if (dryRun) {
      logger.log(`[DRY RUN] Would write to GCS: gs://${bucketName}/${gcsOutputPath}`);
      logger.log(`[DRY RUN] Would write locally: ${localOutputPath}`);
      logger.log(`[DRY RUN] Preview (first 500 chars):\n${output.substring(0, 500)}...`);
    } else {
      // 1. Upload to GCS
      const outputFile = bucket.file(gcsOutputPath);
      await outputFile.save(output, {
        contentType: 'text/plain; charset=utf-8',
        metadata: {
          contentDisposition: 'inline'
        }
      });
      logger.log(`GCS: gs://${bucketName}/${gcsOutputPath}`);

      // 2. Save locally (skip in gcsOnly mode, e.g. Cloud Functions)
      if (!options.gcsOnly) {
        fs.mkdirSync(localOutputDir, { recursive: true });
        fs.writeFileSync(localOutputPath, output, 'utf-8');
        logger.log(`Local: ${localOutputPath}`);
      }

      // 3. Patch metadata.json with detected languages if it exists and lacks them
      if (languages.length > 0) {
        try {
          const metaFile = bucket.file(`${folderPath}/metadata.json`);
          const [metaExists] = await metaFile.exists();
          if (metaExists) {
            const [metaBuf] = await metaFile.download();
            const metaObj = JSON.parse(metaBuf.toString());
            if (!metaObj.languages || metaObj.languages.length === 0) {
              metaObj.languages = languages;
              await metaFile.save(JSON.stringify(metaObj, null, 2), {
                contentType: 'application/json',
              });
              logger.log(`Patched metadata.json with languages: ${languages.join(', ')}`);
            }
          }
        } catch (patchErr) {
          logger.warn?.(`Failed to patch metadata.json with languages: ${patchErr.message}`);
        }
      }
    }

    return { success: true, gcsPath: gcsOutputPath, localPath: localOutputPath, languages };

  } catch (error) {
    logger.error(`Error processing ${folderPath}: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Format all transcripts in GCS bucket
 *
 * @param {Object} options
 * @param {Bucket} options.bucket - GCS bucket instance (pre-configured)
 * @param {string} options.geminiApiKey - Gemini API key
 * @param {string} options.geminiModelName - Gemini model name
 * @param {string} options.localOutputDir - Local directory to save transcripts
 * @param {boolean} options.dryRun - If true, don't write results
 * @param {boolean} options.force - If true, overwrite existing files
 * @param {string} options.pathFilter - Only process folders matching this prefix
 * @param {Object} options.logger - Logger instance
 * @returns {Promise<{processed: number, skipped: number, failed: string[]}>}
 */
async function formatAllTranscripts(options) {
  const {
    bucket,
    geminiApiKey,
    geminiModelName = 'gemini-2.5-flash-lite',
    localOutputDir = path.join(process.cwd(), 'transcripts'),
    dryRun = false,
    force = false,
    pathFilter = 'recordings/',
    logger = console
  } = options;

  const result = {
    processed: 0,
    skipped: 0,
    failed: []
  };

  try {
    const [files] = await bucket.getFiles({ prefix: pathFilter });

    const folderSet = new Set();
    const hasTranscriptTxt = new Set();

    for (const file of files) {
      const name = file.name;

      if (name.endsWith('/transcript.json')) {
        const folder = name.replace('/transcript.json', '');
        folderSet.add(folder);
      }

      if (name.endsWith('/transcript.txt')) {
        const folder = name.replace('/transcript.txt', '');
        hasTranscriptTxt.add(folder);
      }
    }

    const folders = Array.from(folderSet).sort();
    logger.log(`Found ${folders.length} folders with transcript.json`);

    for (const folder of folders) {
      if (hasTranscriptTxt.has(folder) && !force) {
        logger.log(`Skipping (already has transcript.txt): ${folder}`);
        result.skipped++;
        continue;
      }

      logger.log(`Processing: ${folder}`);

      const formatResult = await formatSingleTranscript({
        gcsPath: folder,
        bucket,
        geminiApiKey,
        geminiModelName,
        localOutputDir,
        dryRun,
        logger
      });

      if (formatResult.success) {
        result.processed++;
      } else {
        result.failed.push(`${folder}: ${formatResult.error}`);
      }
    }

  } catch (error) {
    logger.error(`Fatal error: ${error.message}`);
    throw error;
  }

  return result;
}

/**
 * Parse YAML frontmatter from transcript.txt content.
 * Returns { frontmatter: Object, body: string } or null if no frontmatter found.
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;

  const yamlBlock = match[1];
  const body = match[2];
  const frontmatter = {};

  for (const line of yamlBlock.split('\n')) {
    // Skip participant list items
    if (line.trim().startsWith('- ')) continue;
    // Skip section headers like "participants:"
    const kvMatch = line.match(/^(\w[\w_]*?):\s*(.+)$/);
    if (kvMatch) {
      let val = kvMatch[2].trim();
      // Strip surrounding quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      // Parse booleans
      if (val === 'true') val = true;
      else if (val === 'false') val = false;

      frontmatter[kvMatch[1]] = val;
    }
  }

  return { frontmatter, body };
}

/**
 * Patch a transcript.txt file in GCS to add fields to frontmatter.
 * Does NOT call Gemini — just inserts fields before the closing ---.
 *
 * @param {Bucket} bucket - GCS bucket
 * @param {string} gcsFilePath - Path to transcript.txt in bucket
 * @param {Object} fieldsToAdd - Key-value map of fields to insert (e.g. { ai_generated: true, slug: 'my-slug' })
 * @param {Object} logger
 * @returns {Promise<boolean>}
 */
async function patchFrontmatter(bucket, gcsFilePath, fieldsToAdd, logger) {
  const file = bucket.file(gcsFilePath);
  const [buffer] = await file.download();
  const content = buffer.toString('utf-8');

  // Find the closing --- and insert fields before it
  const closingIdx = content.indexOf('\n---\n', 4); // skip opening ---
  if (closingIdx === -1) {
    logger?.warn?.(`Cannot patch ${gcsFilePath}: no closing frontmatter delimiter`);
    return false;
  }

  const fieldLines = Object.entries(fieldsToAdd)
    .map(([key, value]) => `\n${key}: ${value}`)
    .join('');

  const patched = content.slice(0, closingIdx) +
    fieldLines +
    content.slice(closingIdx);

  await file.save(patched, {
    contentType: 'text/plain; charset=utf-8',
    metadata: { contentDisposition: 'inline' }
  });

  return true;
}

const DEFAULT_TITLE = 'Meeting Recording';

/**
 * Backfill ai_generated flag, missing slugs, and reformat default-title transcripts.
 *
 * For each transcript.txt across all specified tenant prefixes:
 * - Has ai_generated field AND slug already → skip
 * - Has non-default title, missing flag/slug → patch missing fields
 * - Has default "Meeting Recording" title → full reformat via Gemini
 *
 * @param {Object} options
 * @param {Bucket} options.bucket - GCS bucket
 * @param {string[]} options.tenantPrefixes - e.g. ['myco/recordings/', 'globex/recordings/']
 * @param {string} options.geminiApiKey
 * @param {string} options.geminiModelName
 * @param {boolean} options.dryRun
 * @param {Object} options.logger
 * @returns {Promise<{patched: number, slugPatched: number, reformatted: number, skipped: number, failed: string[]}>}
 */
async function backfillTranscripts(options) {
  const {
    bucket,
    tenantPrefixes,
    geminiApiKey,
    geminiModelName = 'gemini-2.5-flash-lite',
    dryRun = false,
    logger = console
  } = options;

  const result = { patched: 0, slugPatched: 0, reformatted: 0, skipped: 0, failed: [] };

  for (const prefix of tenantPrefixes) {
    logger.log(`\nScanning: ${prefix}`);

    const [files] = await bucket.getFiles({ prefix });
    const transcriptTxtFiles = files
      .filter(f => f.name.endsWith('/transcript.txt'))
      .map(f => f.name);

    logger.log(`  Found ${transcriptTxtFiles.length} transcript.txt files`);

    for (const filePath of transcriptTxtFiles) {
      const folderPath = filePath.replace('/transcript.txt', '');

      try {
        const [buffer] = await bucket.file(filePath).download();
        const content = buffer.toString('utf-8');
        const parsed = parseFrontmatter(content);

        if (!parsed) {
          logger.warn(`  [SKIP] ${folderPath}: no frontmatter found`);
          result.skipped++;
          continue;
        }

        const { frontmatter } = parsed;
        const hasFlag = frontmatter.ai_generated !== undefined;
        const hasDefaultTitle = frontmatter.title === DEFAULT_TITLE;
        const hasSlug = !!frontmatter.slug;

        if (hasFlag && !hasDefaultTitle && hasSlug) {
          // Already good
          result.skipped++;
          continue;
        }

        if (hasDefaultTitle) {
          // Needs full Gemini reformat (will also generate slug)
          logger.log(`  [REFORMAT] ${folderPath} (default title)`);
          if (!dryRun) {
            const formatResult = await formatSingleTranscript({
              gcsPath: folderPath,
              bucket,
              geminiApiKey,
              geminiModelName,
              dryRun: false,
              gcsOnly: true,
              logger
            });
            if (formatResult.success) {
              result.reformatted++;
            } else {
              result.failed.push(`${folderPath}: ${formatResult.error}`);
            }
            // Rate limit between Gemini calls
            await new Promise(resolve => setTimeout(resolve, 1500));
          } else {
            result.reformatted++;
          }
        } else {
          // Non-default title — patch missing fields (flag and/or slug)
          const fieldsToAdd = {};
          const reasons = [];

          if (!hasFlag) {
            fieldsToAdd.ai_generated = true;
            reasons.push('ai_generated: true');
          }
          if (!hasSlug && frontmatter.title) {
            fieldsToAdd.slug = slugify(frontmatter.title);
            reasons.push(`slug: ${fieldsToAdd.slug}`);
          }

          if (Object.keys(fieldsToAdd).length === 0) {
            result.skipped++;
            continue;
          }

          logger.log(`  [PATCH] ${folderPath} (add ${reasons.join(', ')})`);
          if (!dryRun) {
            const ok = await patchFrontmatter(bucket, filePath, fieldsToAdd, logger);
            if (ok) {
              if (fieldsToAdd.ai_generated !== undefined) result.patched++;
              if (fieldsToAdd.slug) result.slugPatched++;
            } else {
              result.failed.push(`${folderPath}: patch failed`);
            }
          } else {
            if (fieldsToAdd.ai_generated !== undefined) result.patched++;
            if (fieldsToAdd.slug) result.slugPatched++;
          }
        }

      } catch (error) {
        logger.error(`  [ERROR] ${folderPath}: ${error.message}`);
        result.failed.push(`${folderPath}: ${error.message}`);
      }
    }
  }

  return result;
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  formatSingleTranscript,
  formatAllTranscripts,
  backfillTranscripts,
  slugify,
  generateFilename,
  generateMetadata,
  parseMeetingPlatform,
  formatTimestamp,
  formatDuration,
  groupWordsIntoTurns,
  calculateDuration,
  extractParticipants,
  buildFrontmatter,
  buildTranscriptBody,
  parseFrontmatter,
  isTransientError
};
