/**
 * Fireflies.ai Provider
 *
 * GraphQL client + data normalization for Fireflies transcript import.
 * Converts Fireflies data → normalized shape consumed by importRecording().
 *
 * ESM module — uses createRequire for CJS dependencies.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { canonicalizeTopic } = require('../utils/embeddings.js');

// ---------------------------------------------------------------------------
// GraphQL queries
// ---------------------------------------------------------------------------

const TRANSCRIPT_QUERY = `
query Transcript($id: String!) {
  transcript(id: $id) {
    id
    title
    date
    dateString
    duration
    meeting_link
    speakers { id name }
    meeting_attendees { displayName email name }
    sentences { index speaker_name text raw_text start_time end_time }
    audio_url
    video_url
    summary {
      overview
      short_summary
      action_items
      keywords
      topics_discussed
      meeting_type
      outline
    }
  }
}`;

const TRANSCRIPTS_LIST_QUERY = `
query Transcripts($limit: Int, $skip: Int) {
  transcripts(limit: $limit, skip: $skip) {
    id
    title
    date
    dateString
    duration
    organizer_email
    meeting_attendees { displayName email name }
    speakers { id name }
    audio_url
    video_url
  }
}`;

// ---------------------------------------------------------------------------
// GraphQL client
// ---------------------------------------------------------------------------

/**
 * Execute a Fireflies GraphQL query.
 * @param {string} apiKey - Fireflies API key
 * @param {string} query - GraphQL query string
 * @param {Object} variables - Query variables
 * @returns {Promise<Object>} Parsed response data
 */
async function graphql(apiKey, query, variables = {}) {
  const response = await fetch('https://api.fireflies.ai/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Fireflies API HTTP ${response.status}: ${text.slice(0, 200)}`);
  }

  const json = await response.json();

  if (json.errors && json.errors.length > 0) {
    const msg = json.errors.map(e => e.message).join('; ');
    throw new Error(`Fireflies GraphQL error: ${msg}`);
  }

  return json.data;
}

// ---------------------------------------------------------------------------
// Data fetching
// ---------------------------------------------------------------------------

/**
 * Fetch a single transcript with all fields (sentences, summary, audio, video).
 * One API call returns everything needed for import.
 *
 * @param {string} apiKey - Fireflies API key
 * @param {string} transcriptId - Fireflies transcript ID
 * @returns {Promise<Object>} Raw Fireflies transcript object
 */
export async function fetchFirefliesTranscript(apiKey, transcriptId) {
  const data = await graphql(apiKey, TRANSCRIPT_QUERY, { id: transcriptId });
  if (!data.transcript) {
    throw new Error(`Transcript ${transcriptId} not found`);
  }
  return data.transcript;
}

/**
 * List meeting transcripts with pagination.
 *
 * @param {string} apiKey - Fireflies API key
 * @param {Object} [opts]
 * @param {number} [opts.limit=50] - Max per page (Fireflies max: 50)
 * @param {number} [opts.skip=0] - Offset
 * @returns {Promise<Object[]>} Array of transcript summaries
 */
export async function listFirefliesMeetings(apiKey, { limit = 50, skip = 0 } = {}) {
  const data = await graphql(apiKey, TRANSCRIPTS_LIST_QUERY, {
    limit: Math.min(limit, 50),
    skip,
  });
  return data.transcripts || [];
}

/**
 * Paginate through all accessible Fireflies meetings.
 * Applies optional filters client-side.
 *
 * @param {string} apiKey - Fireflies API key
 * @param {Object} [opts]
 * @param {string} [opts.ownerEmail] - Filter by organizer email
 * @param {string} [opts.fromDate] - ISO date string, inclusive
 * @param {string} [opts.toDate] - ISO date string, inclusive
 * @param {number} [opts.maxResults] - Stop after this many matches
 * @param {Function} [opts.onPage] - Callback per page for progress: (fetched, total) => void
 * @returns {Promise<Object[]>} Filtered meeting list
 */
export async function fetchAllFirefliesMeetings(apiKey, {
  ownerEmail,
  fromDate,
  toDate,
  maxResults,
  onPage,
} = {}) {
  const PAGE_SIZE = 50;
  const results = [];
  let skip = 0;

  const fromTs = fromDate ? new Date(fromDate).getTime() : null;
  const toTs = toDate ? new Date(toDate).getTime() + 86400_000 : null; // end of day

  while (true) {
    const page = await listFirefliesMeetings(apiKey, { limit: PAGE_SIZE, skip });

    if (page.length === 0) break;

    for (const meeting of page) {
      // Date filter
      const meetingTs = parseDateField(meeting);
      if (fromTs && meetingTs < fromTs) continue;
      if (toTs && meetingTs >= toTs) continue;

      // Owner filter
      if (ownerEmail && meeting.organizer_email !== ownerEmail) continue;

      results.push(meeting);

      if (maxResults && results.length >= maxResults) {
        onPage?.(results.length, '?');
        return results;
      }
    }

    onPage?.(results.length, '...');
    skip += PAGE_SIZE;

    // If page was less than full, we're done
    if (page.length < PAGE_SIZE) break;

    // Rate limit: 500ms gap between pages
    await sleep(500);
  }

  return results;
}

// ---------------------------------------------------------------------------
// Data formatting
// ---------------------------------------------------------------------------

/**
 * Convert Fireflies sentences to speaker-labeled transcript text.
 * Format: "[MM:SS] Speaker: text"
 *
 * @param {Object[]} sentences - Fireflies sentences array
 * @returns {string} Formatted transcript text
 */
export function formatFirefliesTranscript(sentences) {
  if (!sentences || sentences.length === 0) return '';

  return sentences.map(s => {
    const ts = formatTimestamp(s.start_time);
    const speaker = s.speaker_name || 'Unknown';
    const text = (s.text || s.raw_text || '').trim();
    return `${ts} ${speaker}: ${text}`;
  }).filter(line => line.length > 10).join('\n\n');
}

/**
 * Convert Fireflies summary object to markdown for notes-fireflies.md.
 *
 * @param {Object} summary - Fireflies summary object
 * @param {string} title - Meeting title
 * @param {string} date - Meeting date ISO string
 * @returns {string} Formatted markdown with YAML frontmatter
 */
export function formatFirefliesSummary(summary, title, date) {
  if (!summary) return '';

  const lines = [
    '---',
    `title: "${(title || 'Meeting').replace(/"/g, '\\"')}"`,
    `date: ${date || new Date().toISOString()}`,
    'source: fireflies',
    `generated: ${new Date().toISOString()}`,
    '---',
    '',
  ];

  if (summary.overview) {
    lines.push('## Overview', '', summary.overview, '');
  } else if (summary.short_summary) {
    lines.push('## Overview', '', summary.short_summary, '');
  }

  if (summary.action_items) {
    lines.push('## Action Items', '');
    const items = Array.isArray(summary.action_items)
      ? summary.action_items
      : summary.action_items.split('\n').filter(Boolean);
    for (const item of items) {
      const cleaned = item.replace(/^[-•*]\s*/, '').trim();
      if (cleaned) lines.push(`- ${cleaned}`);
    }
    lines.push('');
  }

  if (summary.outline) {
    lines.push('## Outline', '');
    const outlineItems = Array.isArray(summary.outline)
      ? summary.outline
      : [summary.outline];
    for (const item of outlineItems) {
      if (typeof item === 'string') {
        lines.push(item);
      } else if (item && typeof item === 'object') {
        // Fireflies outline can be structured: {title, content, ...}
        if (item.title) lines.push(`### ${item.title}`);
        if (item.content) lines.push('', item.content);
      }
    }
    lines.push('');
  }

  if (summary.topics_discussed && summary.topics_discussed.length > 0) {
    lines.push('## Topics', '');
    for (const topic of summary.topics_discussed) {
      lines.push(`- ${topic}`);
    }
    lines.push('');
  }

  if (summary.keywords && summary.keywords.length > 0) {
    const kw = Array.isArray(summary.keywords)
      ? summary.keywords
      : [summary.keywords];
    lines.push('## Keywords', '', kw.join(', '), '');
  }

  if (summary.meeting_type) {
    lines.push(`*Meeting type: ${summary.meeting_type}*`, '');
  }

  return lines.join('\n');
}

/**
 * Map Fireflies attendees + speakers to participant display names.
 * Prefers attendee displayName, falls back to speaker names.
 *
 * @param {Object[]} [attendees] - meeting_attendees array
 * @param {Object[]} [speakers] - speakers array
 * @returns {string[]} Deduplicated participant names
 */
export function mapFirefliesParticipants(attendees, speakers) {
  const names = new Map(); // lowercase → display name

  // Attendees first (higher quality names)
  if (attendees && attendees.length > 0) {
    for (const a of attendees) {
      const name = a.displayName || a.name || '';
      if (name && name.trim()) {
        names.set(name.toLowerCase().trim(), name.trim());
      }
    }
  }

  // Speakers as fallback
  if (speakers && speakers.length > 0) {
    for (const s of speakers) {
      const name = s.name || '';
      if (name && name.trim() && !names.has(name.toLowerCase().trim())) {
        names.set(name.toLowerCase().trim(), name.trim());
      }
    }
  }

  return [...names.values()];
}

/**
 * Map Fireflies topics_discussed to kebab-case slugs.
 *
 * @param {string[]} [topicsDiscussed] - Fireflies topics array
 * @returns {string[]} Canonicalized topic slugs
 */
export function mapFirefliesTopics(topicsDiscussed) {
  if (!topicsDiscussed || topicsDiscussed.length === 0) return [];

  return topicsDiscussed
    .map(t => canonicalizeTopic(t))
    .filter(t => t.length > 0)
    .filter((t, i, arr) => arr.indexOf(t) === i); // dedupe
}

// ---------------------------------------------------------------------------
// Normalize — convert raw Fireflies data to importRecording() shape
// ---------------------------------------------------------------------------

/**
 * Normalize a raw Fireflies transcript into the shape expected by importRecording().
 *
 * @param {Object} raw - Raw Fireflies transcript from fetchFirefliesTranscript()
 * @returns {Object} Normalized import data
 */
export function normalizeFirefliesData(raw) {
  const dateStr = raw.dateString || new Date(parseInt(raw.date, 10)).toISOString();
  const durationMin = raw.duration ? Math.round(raw.duration / 60) : null;
  const summary = raw.summary || {};

  return {
    transcript: formatFirefliesTranscript(raw.sentences),
    title: raw.title || 'Meeting Recording',
    date: dateStr,
    duration: durationMin ? `${durationMin} min` : 'Unknown',
    participants: mapFirefliesParticipants(raw.meeting_attendees, raw.speakers),
    topics: mapFirefliesTopics(summary.topics_discussed),
    meetingUrl: raw.meeting_link || null,
    source: 'fireflies',
    summary: summary.short_summary || summary.overview || '',
    providerNotes: {
      filename: 'notes-fireflies.md',
      content: formatFirefliesSummary(summary, raw.title, dateStr),
    },
    audioUrl: raw.audio_url || null,
    videoUrl: raw.video_url || null,
    idSuffix: raw.id,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTimestamp(seconds) {
  if (seconds == null || isNaN(seconds)) return '[00:00]';
  const totalSec = Math.floor(seconds);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}]`;
}

function parseDateField(meeting) {
  if (meeting.dateString) return new Date(meeting.dateString).getTime();
  if (meeting.date) return parseInt(meeting.date, 10);
  return 0;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
