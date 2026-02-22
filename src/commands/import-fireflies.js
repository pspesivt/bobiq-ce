/**
 * Import Fireflies Command Handler
 *
 * Batch import meetings from Fireflies.ai into Schrodinger.
 * Per meeting: fetch → format → import → media download → distilled notes + index.
 *
 * Usage:
 *   shrod import-fireflies --api-key <key> --tenant myco
 *   shrod import-fireflies --api-key <key> --owner alex@myco.dev --limit 5
 *   shrod import-fireflies --api-key <key> --dry-run
 *   shrod import-fireflies --api-key <key> --no-media --from-date 2025-01-01
 */

const { createStorageClient, getBucket } = require('../utils/gcs');
const { getGcsBucket, getGeminiApiKey } = require('../utils/config');

/**
 * Execute import-fireflies command
 * @param {Object} options - Command options
 */
async function execute(options) {
  const {
    tenant,
    apiKey,
    owner,
    concurrency: concurrencyStr,
    media,
    dryRun,
    limit: limitStr,
    fromDate,
    toDate,
    bucket: bucketOverride,
    verbose,
  } = options;

  // --- Validate required options ---
  if (!apiKey) {
    console.error('Error: --api-key is required');
    console.error('Get your API key from https://app.fireflies.ai/integrations/custom/fireflies');
    process.exit(1);
  }

  const bucketName = bucketOverride || getGcsBucket();
  if (!bucketName) {
    console.error('Error: GCS bucket name required');
    console.error('Set GCS_BUCKET_NAME in .env or use --bucket flag');
    process.exit(1);
  }

  const geminiApiKey = getGeminiApiKey();
  if (!geminiApiKey) {
    console.error('Error: GEMINI_API_KEY required for distilled notes generation');
    console.error('Set GEMINI_API_KEY in .env');
    process.exit(1);
  }

  const concurrency = parseInt(concurrencyStr, 10) || 3;
  const limit = limitStr ? parseInt(limitStr, 10) : null;
  const downloadMedia = media !== false; // default true, --no-media sets to false

  const storage = createStorageClient();
  const bucket = getBucket(storage, bucketName);

  // Dynamic imports for ESM modules
  const { importRecording, uploadMediaFromUrl } = await import('../core/import.mjs');
  const { generateNotes } = await import('../core/notes.mjs');
  const {
    fetchAllFirefliesMeetings,
    fetchFirefliesTranscript,
    normalizeFirefliesData,
  } = await import('../providers/fireflies.mjs');

  /** Read text file from GCS, return string or null. */
  async function readGcsText(path) {
    try {
      const [content] = await bucket.file(path).download();
      return content.toString();
    } catch {
      return null;
    }
  }

  // --- Phase 1: Discovery ---
  console.log(`Fireflies Import`);
  console.log(`  Tenant: ${tenant}`);
  console.log(`  Media download: ${downloadMedia ? 'ON' : 'OFF'}`);
  console.log(`  Concurrency: ${concurrency}`);
  if (owner) console.log(`  Owner filter: ${owner}`);
  if (fromDate) console.log(`  From: ${fromDate}`);
  if (toDate) console.log(`  To: ${toDate}`);
  if (limit) console.log(`  Limit: ${limit}`);
  if (dryRun) console.log(`  [DRY RUN]`);
  console.log('');

  console.log('Fetching meeting inventory from Fireflies...');

  let meetings;
  try {
    meetings = await fetchAllFirefliesMeetings(apiKey, {
      ownerEmail: owner,
      fromDate,
      toDate,
      maxResults: limit,
      onPage: (count) => {
        process.stdout.write(`\r  Found ${count} meetings so far...`);
      },
    });
    console.log(`\r  Found ${meetings.length} meetings total.      `);
  } catch (err) {
    console.error(`\nError fetching meeting list: ${err.message}`);
    if (verbose) console.error(err.stack);
    process.exit(1);
  }

  if (meetings.length === 0) {
    console.log('No meetings found matching filters. Nothing to import.');
    process.exit(0);
  }

  // Sort by date ascending (oldest first)
  meetings.sort((a, b) => {
    const dateA = a.dateString ? new Date(a.dateString).getTime() : parseInt(a.date, 10);
    const dateB = b.dateString ? new Date(b.dateString).getTime() : parseInt(b.date, 10);
    return dateA - dateB;
  });

  console.log('');

  if (dryRun) {
    console.log('Meetings that would be imported:');
    console.log('');
    for (let i = 0; i < meetings.length; i++) {
      const m = meetings[i];
      const dateStr = m.dateString
        ? new Date(m.dateString).toISOString().slice(0, 10)
        : new Date(parseInt(m.date, 10)).toISOString().slice(0, 10);
      const dur = m.duration ? `${Math.round(m.duration / 60)} min` : '?';
      const hasAudio = m.audio_url ? 'audio' : '';
      const hasVideo = m.video_url ? 'video' : '';
      const mediaInfo = [hasAudio, hasVideo].filter(Boolean).join('+') || 'no media';
      console.log(`  [${String(i + 1).padStart(4)}] ${dateStr}  "${m.title || 'Untitled'}"  (${dur}, ${mediaInfo})`);
    }
    console.log('');
    console.log(`Total: ${meetings.length} meetings`);
    process.exit(0);
  }

  // --- Phase 2: Import with concurrency ---
  const stats = {
    imported: 0,
    skipped: 0,
    failed: 0,
    distilled: 0,
    indexed: 0,
    audioDownloaded: 0,
    videoDownloaded: 0,
    audioFailed: 0,
    videoFailed: 0,
  };
  const failures = [];
  const total = meetings.length;

  // Worker pool
  let nextIndex = 0;

  async function worker(workerId) {
    while (true) {
      const idx = nextIndex++;
      if (idx >= total) break;

      const meeting = meetings[idx];
      const num = String(idx + 1).padStart(String(total).length);
      const dateStr = meeting.dateString
        ? new Date(meeting.dateString).toISOString().slice(0, 10)
        : new Date(parseInt(meeting.date, 10)).toISOString().slice(0, 10);
      const titleShort = (meeting.title || 'Untitled').slice(0, 50);

      const startTime = Date.now();
      const statusParts = [];

      try {
        // Step 1: Fetch full transcript from Fireflies
        const raw = await fetchFirefliesTranscript(apiKey, meeting.id);

        // Rate limit: 500ms gap between Fireflies API calls
        await sleep(500);

        // Step 2: Normalize data
        const normalized = normalizeFirefliesData(raw);

        if (!normalized.transcript || normalized.transcript.trim().length === 0) {
          statusParts.push('empty transcript');
          stats.skipped++;
          logProgress(num, total, dateStr, titleShort, statusParts.join(', '), startTime);
          continue;
        }

        // Step 3: Import recording (transcript.txt + metadata.json + notes-fireflies.md)
        const result = await importRecording({
          bucket,
          tenant,
          transcript: normalized.transcript,
          geminiApiKey,
          title: normalized.title,
          summary: normalized.summary,
          date: normalized.date,
          duration: normalized.duration,
          participants: normalized.participants,
          topics: normalized.topics,
          meetingUrl: normalized.meetingUrl,
          source: normalized.source,
          language: 'en-US',
          idSuffix: normalized.idSuffix,
          providerNotes: normalized.providerNotes,
        });

        if (result.status === 'error') {
          throw new Error(result.error);
        }

        if (result.status === 'already_exists') {
          statusParts.push('exists');
          stats.skipped++;
          logProgress(num, total, dateStr, titleShort, statusParts.join(', '), startTime);
          continue;
        }

        statusParts.push('imported');
        stats.imported++;

        // Step 4: Media downloads (parallel)
        if (downloadMedia && result.gcsPath) {
          const mediaPromises = [];

          if (normalized.audioUrl) {
            mediaPromises.push(
              uploadMediaFromUrl(bucket, result.gcsPath, normalized.audioUrl, 'audio.mp3')
                .then(r => {
                  if (r.success) {
                    stats.audioDownloaded++;
                    statusParts.push(`audio ${formatSize(r.size)}`);
                  } else {
                    stats.audioFailed++;
                    statusParts.push(`audio failed: ${r.error}`);
                  }
                }),
            );
          }

          if (normalized.videoUrl) {
            mediaPromises.push(
              uploadMediaFromUrl(bucket, result.gcsPath, normalized.videoUrl, 'video.mp4')
                .then(r => {
                  if (r.success) {
                    stats.videoDownloaded++;
                    statusParts.push(`video ${formatSize(r.size)}`);
                  } else {
                    stats.videoFailed++;
                    statusParts.push(`video failed: ${r.error}`);
                  }
                }),
            );
          }

          if (mediaPromises.length > 0) {
            await Promise.all(mediaPromises);
          }
        }

        // Step 5: Generate distilled notes + index
        try {
          const notesResult = await generateNotes({
            bucket,
            tenant,
            recordingPath: result.recording_path,
            geminiApiKey,
            protocol: 'distilled',
            readGcsText,
          });

          if (notesResult.error) {
            statusParts.push(`distilled failed: ${notesResult.error}`);
          } else {
            stats.distilled++;
            stats.indexed++;
            statusParts.push('distilled+indexed');
          }
        } catch (notesErr) {
          statusParts.push(`distilled failed: ${notesErr.message}`);
        }

        logProgress(num, total, dateStr, titleShort, statusParts.join(' | '), startTime);
      } catch (err) {
        stats.failed++;
        failures.push({ id: meeting.id, title: titleShort, error: err.message });
        statusParts.push(`FAILED: ${err.message}`);
        logProgress(num, total, dateStr, titleShort, statusParts.join(' | '), startTime);
      }
    }
  }

  // Launch workers
  const workers = [];
  for (let i = 0; i < concurrency; i++) {
    workers.push(worker(i));
  }
  await Promise.all(workers);

  // --- Summary ---
  console.log('');
  console.log('='.repeat(60));
  console.log('IMPORT SUMMARY');
  console.log('='.repeat(60));
  console.log(`Imported: ${stats.imported} | Skipped: ${stats.skipped} | Failed: ${stats.failed}`);
  console.log(`Distilled: ${stats.distilled} | Indexed: ${stats.indexed}`);
  console.log(`Audio: ${stats.audioDownloaded} downloaded${stats.audioFailed ? ` | ${stats.audioFailed} failed` : ''}`);
  console.log(`Video: ${stats.videoDownloaded} downloaded${stats.videoFailed ? ` | ${stats.videoFailed} failed` : ''}`);

  if (failures.length > 0) {
    console.log('');
    console.log('Failures:');
    for (const f of failures) {
      console.log(`  - [${f.id}] "${f.title}": ${f.error}`);
    }
  }

  process.exit(failures.length > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function logProgress(num, total, dateStr, title, status, startTime) {
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[${num}/${total}] ${dateStr} "${title}"  ${status}  [${elapsed}s]`);
}

function formatSize(bytes) {
  if (!bytes || bytes === 0) return '0B';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = { execute };
