/**
 * Transcript Formatter
 *
 * Converts Recall.ai transcript JSON to human-readable text format
 * with YAML frontmatter and Gemini-generated title/summary.
 *
 * Modified from project codebase to accept injected storage client.
 */

const { GoogleGenerativeAI } = require('@google/generative-ai');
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
 * Generate title and summary using Gemini API
 */
async function generateMetadata(transcriptText, gemini, logger) {
  const defaultResult = {
    title: 'Meeting Recording',
    summary: 'Transcript of recorded meeting.'
  };

  if (!gemini || !transcriptText || transcriptText.trim().length < 50) {
    return defaultResult;
  }

  const maxChars = 30000;
  const truncatedText = transcriptText.length > maxChars
    ? transcriptText.substring(0, maxChars) + '\n\n[Transcript truncated...]'
    : transcriptText;

  const prompt = `Analyze this meeting transcript and provide:
1. A concise, descriptive title (5 words maximum)
2. An ultra-concise summary (2 sentences maximum, focus on key topics discussed and any decisions made)

Transcript:
${truncatedText}

Respond ONLY with valid JSON in this exact format (no markdown, no code blocks):
{"title": "Your Title Here", "summary": "Your summary here."}`;

  try {
    const result = await gemini.generateContent(prompt);
    const responseText = result.response.text().trim();

    let jsonStr = responseText;

    const jsonMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1].trim();
    }

    const parsed = JSON.parse(jsonStr);

    return {
      title: parsed.title || defaultResult.title,
      summary: parsed.summary || defaultResult.summary
    };
  } catch (error) {
    logger?.warn?.(`Gemini API failed: ${error.message}, using defaults`);
    return defaultResult;
  }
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
    logger = console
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

    // Generate title and summary using Gemini
    let generatedMeta = { title: 'Meeting Recording', summary: 'Transcript of recorded meeting.' };

    if (geminiApiKey) {
      const genAI = new GoogleGenerativeAI(geminiApiKey);
      const model = genAI.getGenerativeModel({ model: geminiModelName });

      const plainText = turnsToPlainText(turns);
      generatedMeta = await generateMetadata(plainText, model, logger);

      // Rate limit
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    // Build output
    const slug = slugify(generatedMeta.title);
    const frontmatter = buildFrontmatter({
      title: generatedMeta.title,
      slug,
      type: meetingType,
      date: meetingDate,
      duration: formatDuration(duration),
      participants,
      summary: generatedMeta.summary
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
    }

    return { success: true, gcsPath: gcsOutputPath, localPath: localOutputPath };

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

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  formatSingleTranscript,
  formatAllTranscripts,
  slugify,
  generateFilename,
  parseMeetingPlatform,
  formatTimestamp,
  formatDuration,
  groupWordsIntoTurns,
  calculateDuration,
  extractParticipants,
  buildFrontmatter,
  buildTranscriptBody
};
