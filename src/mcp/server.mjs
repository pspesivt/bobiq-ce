/**
 * Schrodinger MCP Server
 *
 * Dual-mode MCP server exposing meeting recording tools.
 * - stdio mode (default): local dev, tenant from tool params, .env for secrets
 * - http mode (MCP_TRANSPORT=http): Cloud Run, tenant from API key auth
 */

import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { batchRecognize, convertSttToRecallFormat } from '../core/stt.mjs';
import { getProtocol, listProtocols } from '../core/protocols.mjs';
import {
  listKnowledgeBase,
  getKnowledgeBaseDoc,
  addKnowledgeBaseDoc,
  removeKnowledgeBaseDoc,
  ingestKnowledgeBase,
  getKnownVocabulary,
} from '../core/rag.mjs';
import { generateNotes } from '../core/notes.mjs';
import { updateBotImage } from '../core/bot-config.mjs';
import {
  askQuestion,
  createConversation,
  continueConversation,
  listConversations,
  getConversation,
} from '../core/chat.mjs';
import { listRecordings } from '../core/recordings.mjs';

const require = createRequire(import.meta.url);

// Load .env in stdio (dev) mode only
if (!process.env.MCP_TRANSPORT) {
  require('dotenv').config();
}

const { createStorageClient, getBucket } = require('../utils/gcs.js');
const { getGcsBucket, getGeminiApiKey, getGeminiModelName, getGcpProject } = require('../utils/config.js');
const { buildGcsPath, checkGcsArtifacts } = require('../transcript/recall-downloader.js');
const {
  formatSingleTranscript,
  generateMetadata,
  buildFrontmatter,
  slugify,
  parseMeetingPlatform,
} = require('../transcript/transcript-formatter.js');

// ============================================================================
// GLOBALS
// ============================================================================

const MODE = process.env.MCP_TRANSPORT === 'http' ? 'http' : 'stdio';
const storage = createStorageClient();
const bucket = getBucket(storage, getGcsBucket());

/** AsyncLocalStorage carries tenant ID through request lifecycle in HTTP mode. */
const tenantCtx = new AsyncLocalStorage();

/** In-memory API key cache. { keys: Map<string, {tenant,label}>, loadedAt: number } */
let apiKeyCache = { keys: null, loadedAt: 0 };
const KEY_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ============================================================================
// AUTH: API key management (HTTP mode only)
// ============================================================================

async function loadApiKeys() {
  const now = Date.now();
  if (apiKeyCache.keys && (now - apiKeyCache.loadedAt) < KEY_CACHE_TTL) {
    return apiKeyCache.keys;
  }
  try {
    const file = bucket.file('config/mcp-api-keys.json');
    const [content] = await file.download();
    const parsed = JSON.parse(content.toString());
    const keys = new Map(Object.entries(parsed));
    apiKeyCache = { keys, loadedAt: now };
    return keys;
  } catch (err) {
    console.error('Failed to load API keys from GCS:', err.message);
    // Return stale cache if available
    if (apiKeyCache.keys) return apiKeyCache.keys;
    throw new Error('API key store unavailable');
  }
}

/**
 * Validate API key and return tenant info.
 * Checks Authorization: Bearer header first, then ?token= query param.
 * @param {import('http').IncomingMessage} req
 * @param {URL} parsedUrl - Pre-parsed request URL
 * @returns {{ tenant: string, label: string }} or null
 */
async function authenticateRequest(req, parsedUrl) {
  // 1. Authorization: Bearer header (takes precedence)
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7);
    const keys = await loadApiKeys();
    return keys.get(token) || null;
  }

  // 2. ?token= query parameter fallback
  const token = parsedUrl.searchParams.get('token');
  if (token) {
    const keys = await loadApiKeys();
    return keys.get(token) || null;
  }

  return null;
}

// ============================================================================
// HELPERS
// ============================================================================

const PATH_RE = /^\d{4}\/\d{2}\/\d{2}\/\d{6}-[\w-]+$/;

function validatePath(p) {
  if (!PATH_RE.test(p)) {
    throw new Error(`Invalid recording_path format. Expected YYYY/MM/DD/HHmmss-{id}, got: ${p}`);
  }
}

/**
 * Get tenant ID. In HTTP mode, from AsyncLocalStorage (set by auth middleware).
 * In stdio mode, from the tool's `tenant` parameter.
 */
function getTenant(params) {
  if (MODE === 'http') {
    const t = tenantCtx.getStore();
    if (!t) throw new Error('No tenant context (auth failure)');
    return t;
  }
  // stdio: tenant is a required tool param
  if (!params.tenant) throw new Error('tenant parameter is required in stdio mode');
  return params.tenant;
}

/** Build full GCS prefix for a tenant's recording. */
function recordingPrefix(tenant, recordingPath) {
  return `${tenant}/recordings/${recordingPath}/`;
}

/** Read a JSON file from GCS, return parsed object or null. */
async function readGcsJson(path) {
  try {
    const [content] = await bucket.file(path).download();
    return JSON.parse(content.toString());
  } catch {
    return null;
  }
}

/** Read a text file from GCS, return string or null. */
async function readGcsText(path) {
  try {
    const [content] = await bucket.file(path).download();
    return content.toString();
  } catch {
    return null;
  }
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function jsonResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

// ============================================================================
// TOOL: Tenant parameter (conditional, stdio only)
// ============================================================================

/**
 * Build parameter schema, optionally including `tenant` for stdio mode.
 */
function withTenant(shape) {
  if (MODE === 'stdio') {
    return { tenant: z.string().describe('Tenant ID (e.g. myco, globex)'), ...shape };
  }
  return shape;
}

// ============================================================================
// MCP SERVER FACTORY
// ============================================================================

const STATIC_FILES = [
  'video.mp4', 'audio.mp3',
  'transcript.json', 'participants.json', 'transcript.txt',
];
const NOTES_PATTERN = /^notes-[a-z0-9-]+\.md$/;
const UPLOAD_EXTENSIONS = { '.mp4': 'video.mp4', '.webm': 'video.mp4', '.mp3': 'audio.mp3', '.wav': 'audio.mp3', '.m4a': 'audio.mp3', '.ogg': 'audio.mp3' };
const CONTENT_TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg' };

/**
 * Create a new McpServer instance with all tools registered.
 * The MCP SDK requires one McpServer per transport/session — calling
 * server.connect() twice on the same instance throws. This factory
 * lets us mint a fresh instance for every HTTP session while reusing
 * the same tool definitions and module-level globals (bucket, tenantCtx, etc.).
 */
function createMcpServer() {
  const server = new McpServer({
    name: 'schrodinger',
    version: '1.0.0',
  });

  // ---------- Tool 1: list_recordings ----------

  server.tool(
    'list_recordings',
    'List meeting recordings. Filter by date (YYYY, YYYY-MM, YYYY-MM-DD) or date range (date_from/date_to). Returns flat list with inline metadata (title, participants, duration, summary, artifacts). Set include_metadata=false for paths only.',
    withTenant({
      date: z.string().optional().describe('Filter: YYYY, YYYY-MM, or YYYY-MM-DD'),
      date_from: z.string().optional().describe('Range start YYYY-MM-DD (inclusive). Requires date_from if date_to is set.'),
      date_to: z.string().optional().describe('Range end YYYY-MM-DD (inclusive). Defaults to today if omitted with date_from.'),
      limit: z.number().default(20).describe('Max results to return'),
      include_metadata: z.boolean().default(true).describe('Include title, participants, duration, summary, artifacts per recording'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      try {
        const result = await listRecordings(bucket, tenant, {
          date: params.date,
          dateFrom: params.date_from,
          dateTo: params.date_to,
          limit: params.limit,
          includeMetadata: params.include_metadata,
        });
        return jsonResult(result);
      } catch (err) {
        return textResult(`Error: ${err.message}`);
      }
    },
  );

  // ---------- Tool 2: get_transcript ----------

  server.tool(
    'get_transcript',
    'Get the formatted transcript (text with YAML frontmatter) for a recording. Returns transcript.txt content, falls back to raw transcript.json.',
    withTenant({
      recording_path: z.string().describe('Recording path: YYYY/MM/DD/HHmmss-{id}'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      validatePath(params.recording_path);
      const prefix = recordingPrefix(tenant, params.recording_path);

      // Try transcript.txt first (formatted), fall back to transcript.json (raw)
      const txt = await readGcsText(`${prefix}transcript.txt`);
      if (txt) return textResult(txt);

      const json = await readGcsJson(`${prefix}transcript.json`);
      if (json) {
        return textResult(
          `[Raw transcript — no formatted version available]\n\n${JSON.stringify(json, null, 2).slice(0, 10000)}`,
        );
      }

      return textResult('No transcript found for this recording.');
    },
  );

  // ---------- Tool 3: get_metadata ----------

  server.tool(
    'get_metadata',
    'Get metadata for a recording (meeting info, participants, duration, artifacts).',
    withTenant({
      recording_path: z.string().describe('Recording path: YYYY/MM/DD/HHmmss-{id}'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      validatePath(params.recording_path);
      const prefix = recordingPrefix(tenant, params.recording_path);

      const metadata = await readGcsJson(`${prefix}metadata.json`);
      if (!metadata) return textResult('No metadata found for this recording.');
      return jsonResult(metadata);
    },
  );

  // ---------- Tool 4: get_download_url ----------

  server.tool(
    'get_download_url',
    'Get a temporary signed download URL for a recording file. URL expires in 15 minutes. For notes files, use notes-{protocol}.md where protocol is the name used during generation (e.g. notes-distilled.md, notes-deep-notes.md, notes-bullshit.md).',
    withTenant({
      recording_path: z.string().describe('Recording path: YYYY/MM/DD/HHmmss-{id}'),
      filename: z.string().describe(
        'Filename to download. Static files: video.mp4, audio.mp3, transcript.json, participants.json, transcript.txt. ' +
        'Notes files: notes-{protocol}.md where {protocol} matches the protocol name (e.g. notes-distilled.md, notes-detailed-notes.md, notes-executive-summary.md, notes-deep-notes.md, notes-bullshit.md). Any valid protocol name works.'
      ),
    }),
    async (params) => {
      const tenant = getTenant(params);
      validatePath(params.recording_path);

      // Validate filename: must be a known static file or match notes-{protocol}.md pattern
      if (!STATIC_FILES.includes(params.filename) && !NOTES_PATTERN.test(params.filename)) {
        return textResult(`Invalid filename. Use: ${STATIC_FILES.join(', ')}, or notes-{protocol}.md`);
      }

      const prefix = recordingPrefix(tenant, params.recording_path);
      const filePath = `${prefix}${params.filename}`;

      const file = bucket.file(filePath);
      const [exists] = await file.exists();
      if (!exists) return textResult(`File not found: ${params.filename}`);

      const [url] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + 15 * 60 * 1000,
      });

      return jsonResult({ url, filename: params.filename, expires_in: '15 minutes' });
    },
  );

  // ---------- Tool 5: create_upload_url ----------

  server.tool(
    'create_upload_url',
    'Create a signed upload URL for a meeting recording file. Returns a PUT URL (1-hour expiry) and a recording_id to use with process_upload.',
    withTenant({
      filename: z.string().describe('Original filename (e.g. standup-2026-02-16.mp3)'),
      content_type: z.string().optional().describe('MIME type (auto-detected from extension if omitted)'),
    }),
    async (params) => {
      const tenant = getTenant(params);

      const ext = '.' + params.filename.split('.').pop().toLowerCase();
      const targetFile = UPLOAD_EXTENSIONS[ext];
      if (!targetFile) {
        return textResult(`Unsupported file type: ${ext}. Supported: ${Object.keys(UPLOAD_EXTENSIONS).join(', ')}`);
      }

      const contentType = params.content_type || CONTENT_TYPES[ext] || 'application/octet-stream';

      // Generate recording ID encoding the timestamp
      const now = new Date();
      const recordingId = `upload-${now.getTime()}-${randomBytes(4).toString('hex')}`;
      const gcsPath = buildGcsPath(now.toISOString(), recordingId, tenant);
      const fullPath = `${gcsPath}${targetFile}`;

      const file = bucket.file(fullPath);
      const [url] = await file.getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: Date.now() + 60 * 60 * 1000, // 1 hour
        contentType,
      });

      return jsonResult({
        recording_id: recordingId,
        upload_url: url,
        gcs_path: fullPath,
        target_filename: targetFile,
        content_type: contentType,
        expires_in: '1 hour',
        instructions: `Upload with: curl -X PUT -H "Content-Type: ${contentType}" -T "${params.filename}" "${url}"`,
        next_step: `After upload, call process_upload with recording_id="${recordingId}" to transcribe.`,
      });
    },
  );

  // ---------- Tool 6: process_upload ----------

  server.tool(
    'process_upload',
    'Process an uploaded recording: transcribe with Google STT v2, generate formatted transcript. Returns immediately — processing runs in the background (5-15 min). Poll with get_transcript to check completion.',
    withTenant({
      recording_id: z.string().describe('Recording ID from create_upload_url'),
      language: z.string().default('en-US').describe('BCP-47 language code'),
      min_speakers: z.number().default(2).describe('Minimum expected speakers'),
      max_speakers: z.number().default(6).describe('Maximum expected speakers'),
    }),
    async (params) => {
      const tenant = getTenant(params);

      // Reconstruct GCS path from recording_id
      // recording_id format: upload-{timestamp_ms}-{hex}
      const match = params.recording_id.match(/^upload-(\d+)-([0-9a-f]+)$/);
      if (!match) return textResult('Invalid recording_id format.');

      const timestamp = new Date(parseInt(match[1]));
      const gcsPath = buildGcsPath(timestamp.toISOString(), params.recording_id, tenant);
      const recordingPath = gcsPath.replace(new RegExp(`^${tenant}/recordings/`), '').replace(/\/$/, '');

      // Find the uploaded audio/video file
      const [files] = await bucket.getFiles({ prefix: gcsPath });
      const mediaFile = files.find(f =>
        f.name.endsWith('audio.mp3') || f.name.endsWith('video.mp4'),
      );
      if (!mediaFile) {
        return textResult(`No uploaded media file found at ${gcsPath}. Did you complete the upload?`);
      }

      // Check idempotency
      const existingTxt = await readGcsText(`${gcsPath}transcript.txt`);
      if (existingTxt) {
        return textResult(`Already processed. Transcript preview:\n\n${existingTxt.slice(0, 1000)}`);
      }

      // Fire-and-forget: kick off STT + formatting in the background
      const bgParams = {
        gcsPath,
        mediaFileName: mediaFile.name,
        recordingId: params.recording_id,
        timestamp,
        language: params.language,
        minSpeakers: params.min_speakers,
        maxSpeakers: params.max_speakers,
      };

      processUploadBackground(bgParams).catch(err => {
        console.error(`[process_upload] Background processing failed for ${gcsPath}:`, err);
      });

      return textResult(
        `Processing triggered.\nRecording path: ${recordingPath}\nEstimated time: 5-15 minutes.\nCheck status with get_transcript(recording_path="${recordingPath}").`,
      );
    },
  );

  /**
   * Background STT + formatting pipeline for process_upload.
   * Runs fire-and-forget — errors are logged, not returned to the caller.
   */
  async function processUploadBackground({ gcsPath, mediaFileName, recordingId, timestamp, language, minSpeakers, maxSpeakers }) {
    const bucketName = getGcsBucket();
    const projectId = getGcpProject();
    const gcsUri = `gs://${bucketName}/${mediaFileName}`;
    const outputGcsUri = `gs://${bucketName}/${gcsPath}stt-output/`;

    console.log(`[process_upload] Starting STT for ${gcsPath}`);

    // Run STT v2 BatchRecognize
    await batchRecognize({
      gcsUri,
      outputGcsUri,
      projectId,
      location: 'us',
      languageCode: language,
      minSpeakers,
      maxSpeakers,
    });

    // Find and download STT output file from GCS
    const [outputFiles] = await bucket.getFiles({ prefix: `${gcsPath}stt-output/` });
    const sttOutputFile = outputFiles.find(f => f.name.endsWith('.json'));
    if (!sttOutputFile) {
      throw new Error('STT completed but no output JSON found.');
    }

    const [sttBuffer] = await sttOutputFile.download();
    const sttResults = JSON.parse(sttBuffer.toString());

    // Convert to Recall.ai format
    const { transcript: transcriptJson, detectedLanguages } = convertSttToRecallFormat(sttResults);
    if (transcriptJson.length === 0) {
      throw new Error('STT produced no transcribable content.');
    }

    // Save transcript.json
    await bucket.file(`${gcsPath}transcript.json`).save(
      JSON.stringify(transcriptJson, null, 2),
      { contentType: 'application/json' },
    );

    // Run existing formatting pipeline (Gemini title + summary -> transcript.txt)
    const sttLanguages = detectedLanguages.length > 0 ? detectedLanguages : [language];
    await formatSingleTranscript({
      gcsPath: gcsPath.replace(/\/$/, ''),
      bucket,
      geminiApiKey: getGeminiApiKey(),
      geminiModelName: getGeminiModelName(),
      gcsOnly: true,
      logger: console,
      languages: sttLanguages,
    });

    // Create metadata.json
    const metadata = {
      recording: {
        id: recordingId,
        started_at: timestamp.toISOString(),
        created_at: new Date().toISOString(),
      },
      bot: null,
      languages: sttLanguages,
      upload: {
        source: 'mcp',
        original_filename: mediaFileName.split('/').pop(),
        transcription: {
          provider: 'google-stt-v2',
          language,
          detected_languages: detectedLanguages,
          min_speakers: minSpeakers,
          max_speakers: maxSpeakers,
        },
      },
      download_info: {
        downloaded_at: new Date().toISOString(),
        gcs_path: gcsPath,
        artifacts: ['transcript.json', 'transcript.txt', mediaFileName.split('/').pop()],
      },
    };

    await bucket.file(`${gcsPath}metadata.json`).save(
      JSON.stringify(metadata, null, 2),
      { contentType: 'application/json' },
    );

    console.log(`[process_upload] Completed successfully for ${gcsPath}`);
  }

  // ---------- Tool 7: generate_notes ----------

  server.tool(
    'generate_notes',
    'Generate meeting notes using a specified protocol. Auto-generates distilled notes as prerequisite. Uses hybrid RAG for context from previous meetings. Use list_protocols to see available protocols.',
    withTenant({
      recording_path: z.string().describe('Recording path: YYYY/MM/DD/HHmmss-{id}'),
      protocol: z.string().default('detailed-notes').describe('Protocol name (use list_protocols to see available options)'),
      context: z.string().optional().describe('Additional context to include in the prompt'),
      force: z.boolean().optional().default(false).describe('Regenerate even if notes already exist for this protocol'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      validatePath(params.recording_path);
      const protocol = params.protocol || 'detailed-notes';
      const geminiApiKey = getGeminiApiKey();

      const result = await generateNotes({
        bucket, tenant,
        recordingPath: params.recording_path,
        geminiApiKey,
        protocol,
        context: params.context,
        readGcsText,
        force: params.force,
      });

      if (result.error) {
        return textResult(`Error: ${result.error}`);
      }

      // Idempotency: notes already existed
      if (result.skipped) {
        return textResult(
          `Notes already exist for protocol "${protocol}". Preview:\n\n${result.notes.slice(0, 2000)}`,
        );
      }

      const output = [...result.log];
      const protocolDef = await getProtocol(protocol, bucket, tenant);
      output.push('');
      output.push(`--- ${protocolDef?.meta?.title || protocol} ---`);
      output.push('');
      output.push(result.notes.slice(0, 3000));
      if (result.notes.length > 3000) {
        output.push(`\n... (${result.notes.length} chars total, truncated in preview)`);
      }

      return textResult(output.join('\n'));
    },
  );

  // ---------- Tool 8: list_knowledge_base ----------

  server.tool(
    'list_knowledge_base',
    'List all knowledge base documents for the tenant. Returns document names and content.',
    withTenant({}),
    async (params) => {
      const tenant = getTenant(params);
      const docs = await listKnowledgeBase(bucket, tenant);

      if (docs.length === 0) {
        return textResult('Knowledge base is empty. Use add_knowledge_base_doc to add documents.');
      }

      return jsonResult({
        count: docs.length,
        documents: docs.map(d => ({ name: d.name, content: d.content })),
      });
    },
  );

  // ---------- Tool 9: get_knowledge_base_doc ----------

  server.tool(
    'get_knowledge_base_doc',
    'Get a single knowledge base document by name. Returns the full document content.',
    withTenant({
      name: z.string().describe('Document name (e.g. "soul", "project-overview")'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const doc = await getKnowledgeBaseDoc(bucket, tenant, params.name);

      if (!doc) {
        return textResult(`Document "${params.name}" not found.`);
      }

      return jsonResult(doc);
    },
  );

  // ---------- Tool 10: add_knowledge_base_doc ----------

  server.tool(
    'add_knowledge_base_doc',
    'Add or update a knowledge base document. KB docs provide context for meeting notes generation.',
    withTenant({
      name: z.string().describe('Document name (e.g. "project-overview", "team-roster")'),
      content: z.string().describe('Markdown content of the document'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      await addKnowledgeBaseDoc(bucket, tenant, params.name, params.content);
      return textResult(`Knowledge base document "${params.name}" saved.`);
    },
  );

  // ---------- Tool 11: remove_knowledge_base_doc ----------

  server.tool(
    'remove_knowledge_base_doc',
    'Remove a knowledge base document.',
    withTenant({
      name: z.string().describe('Document name to remove'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const removed = await removeKnowledgeBaseDoc(bucket, tenant, params.name);
      if (!removed) return textResult(`Document "${params.name}" not found.`);
      return textResult(`Knowledge base document "${params.name}" removed.`);
    },
  );

  // ---------- Tool 12: ingest_knowledge_base ----------

  server.tool(
    'ingest_knowledge_base',
    'Add information to the knowledge base using LLM routing. Automatically classifies the info and updates/creates one or more documents to keep the KB well-structured and deduplicated.',
    withTenant({
      info: z.string().describe('Information to add to the knowledge base'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const geminiApiKey = getGeminiApiKey();

      if (!geminiApiKey) {
        return textResult('Error: GEMINI_API_KEY not configured.');
      }

      const result = await ingestKnowledgeBase(bucket, tenant, params.info, geminiApiKey);

      if (result.error) {
        return textResult(`Error: ${result.error}`);
      }

      if (result.operations.length === 0) {
        return textResult('No changes needed — the information is already covered by existing documents.');
      }

      const errors = result.operations.filter(op => op.error);
      return jsonResult({
        operations: result.operations.map(op => ({
          action: op.action,
          document: op.name,
          reason: op.reason,
          ...(op.error ? { error: op.error } : {}),
        })),
        summary: `${result.operations.length} operation(s): ${result.operations.map(op => `${op.action} "${op.name}"`).join(', ')}`,
        ...(errors.length > 0 ? { errors: `${errors.length} operation(s) had errors` } : {}),
      });
    },
  );

  // ---------- Tool 13: import_recording ----------

  server.tool(
    'import_recording',
    'Import a meeting with a pre-existing transcript from external tools (Zoom, Otter.ai, Fireflies, etc.). Creates recording folder at the correct meeting date path, writes transcript.txt + metadata.json. Optionally returns a signed upload URL for media.',
    withTenant({
      transcript: z.string().describe('Pre-formatted transcript text with speaker labels'),
      title: z.string().optional().describe('Meeting title (auto-generated via Gemini if omitted)'),
      date: z.string().optional().describe('Meeting date ISO 8601 (default: now). Controls GCS folder path.'),
      duration: z.string().optional().describe('Duration string (e.g. "45 min")'),
      participants: z.array(z.string()).optional().describe('Participant names'),
      meeting_url: z.string().optional().describe('Original meeting URL (also used to detect platform type)'),
      source: z.string().optional().describe('Import source (e.g. "zoom-export", "otter.ai")'),
      language: z.string().default('en-US').describe('BCP-47 language code'),
      summary: z.string().optional().describe('Meeting summary (auto-generated via Gemini if omitted)'),
      media_filename: z.string().optional().describe('If provided (e.g. "recording.mp3"), returns a signed upload URL for media within the same folder'),
    }),
    async (params) => {
      const tenant = getTenant(params);

      // --- Validate ---
      if (!params.transcript || params.transcript.trim().length === 0) {
        return textResult('Error: transcript is required and must not be empty.');
      }

      let meetingDate;
      if (params.date) {
        meetingDate = new Date(params.date);
        if (isNaN(meetingDate.getTime())) {
          return textResult(`Error: invalid date format "${params.date}". Use ISO 8601 (e.g. 2025-12-15T14:00:00Z).`);
        }
      } else {
        meetingDate = new Date();
      }

      // --- Generate recording ID & GCS path ---
      const recordingId = `import-${meetingDate.getTime()}-${randomBytes(4).toString('hex')}`;
      const gcsPath = buildGcsPath(meetingDate.toISOString(), recordingId, tenant);

      // --- Idempotency: check if transcript.txt already exists ---
      const existingTxt = await readGcsText(`${gcsPath}transcript.txt`);
      if (existingTxt) {
        // Extract recording_path from gcsPath: "{tenant}/recordings/{path}/" -> "{path}"
        const recordingPath = gcsPath.replace(`${tenant}/recordings/`, '').replace(/\/$/, '');
        return jsonResult({
          status: 'already_exists',
          recording_path: recordingPath,
          message: 'Recording already imported. Transcript exists at this path.',
          preview: existingTxt.slice(0, 1000),
        });
      }

      // --- Gemini metadata extraction (if title/summary not provided) ---
      let title = params.title;
      let summary = params.summary;
      let aiGenerated = false;
      let detectedLanguages = [];
      let aiTopics = [];
      let aiParticipants = [];

      const needsAi = !title || !summary;
      if (needsAi) {
        const geminiApiKey = getGeminiApiKey();
        if (geminiApiKey) {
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

            const meta = await generateMetadata(params.transcript, ai, modelName, console, {
              knownTopics: vocab.topics,
              knownParticipants: vocab.participants,
            });
            if (!title) title = meta.title;
            if (!summary) summary = meta.summary;
            aiGenerated = meta.aiGenerated;
            detectedLanguages = meta.languages || [];
            // Store topics and AI participants for frontmatter
            aiTopics = meta.topics || [];
            aiParticipants = meta.participants || [];
          } catch (err) {
            console.warn('Gemini metadata extraction failed:', err.message);
          }
        }
      }

      // Fallbacks
      if (!title) title = 'Meeting Recording';
      if (!summary) summary = 'Transcript of recorded meeting.';

      const languages = detectedLanguages.length > 0
        ? detectedLanguages
        : [params.language];

      // --- Build transcript.txt ---
      const platform = parseMeetingPlatform(params.meeting_url);
      const participantList = (params.participants || []).map(name => ({ name, isHost: false }));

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
        duration: params.duration || 'Unknown',
        languages,
        topics: aiTopics,
        participants: participantList,
        summary,
        aiGenerated,
      });

      const transcriptTxt = frontmatter + '\n\n' + params.transcript;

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
          source: params.source || 'external',
          meeting_url: params.meeting_url || null,
          title_provided: !!params.title,
          summary_provided: !!params.summary,
          participants_provided: !!(params.participants && params.participants.length > 0),
          ai_metadata: aiGenerated,
        },
        download_info: {
          downloaded_at: new Date().toISOString(),
          gcs_path: gcsPath,
          artifacts,
        },
      };

      // --- Media upload URL (if requested) ---
      let uploadUrl = null;
      let targetMediaFile = null;
      if (params.media_filename) {
        const ext = '.' + params.media_filename.split('.').pop().toLowerCase();
        targetMediaFile = UPLOAD_EXTENSIONS[ext];
        if (!targetMediaFile) {
          return textResult(`Unsupported media file type: ${ext}. Supported: ${Object.keys(UPLOAD_EXTENSIONS).join(', ')}`);
        }

        const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
        const file = bucket.file(`${gcsPath}${targetMediaFile}`);
        const [url] = await file.getSignedUrl({
          version: 'v4',
          action: 'write',
          expires: Date.now() + 60 * 60 * 1000, // 1 hour
          contentType,
        });
        uploadUrl = url;
        artifacts.push(targetMediaFile);
      }

      // --- Save to GCS ---
      await Promise.all([
        bucket.file(`${gcsPath}transcript.txt`).save(transcriptTxt, { contentType: 'text/plain' }),
        bucket.file(`${gcsPath}metadata.json`).save(JSON.stringify(metadata, null, 2), { contentType: 'application/json' }),
      ]);

      // --- Build response ---
      const recordingPath = gcsPath.replace(`${tenant}/recordings/`, '').replace(/\/$/, '');

      const result = {
        status: 'imported',
        recording_path: recordingPath,
        title,
        artifacts,
        ai_metadata: aiGenerated,
      };

      if (uploadUrl) {
        const contentType = CONTENT_TYPES['.' + params.media_filename.split('.').pop().toLowerCase()] || 'application/octet-stream';
        result.upload_url = uploadUrl;
        result.upload_instructions = `Upload media with: curl -X PUT -H "Content-Type: ${contentType}" -T "${params.media_filename}" "<upload_url>"`;
      }

      result.next_steps = [
        'Notes will be auto-generated when the Cloud Function detects transcript.txt.',
        `Or generate manually: generate_notes(recording_path: "${recordingPath}")`,
      ];

      return jsonResult(result);
    },
  );

  // ---------- Tool 14: list_protocols ----------

  server.tool(
    'list_protocols',
    'List all available note generation protocols with their names, titles, and descriptions.',
    withTenant({}),
    async (params) => {
      const tenant = getTenant(params);
      const protocols = await listProtocols(bucket, tenant);
      return jsonResult(protocols);
    },
  );

  // ---------- Tool 15: ask ----------

  server.tool(
    'ask',
    'Ask a question about your meetings. Automatically determines context depth. Returns grounded answer with citations. Pass conversation_id to continue a previous conversation.',
    withTenant({
      question: z.string().describe('Your question about meetings'),
      recording_path: z.string().optional().describe('Focus on a specific recording (YYYY/MM/DD/HHmmss-{id})'),
      date_from: z.string().optional().describe('Only consider meetings from this date (YYYY-MM-DD)'),
      date_to: z.string().optional().describe('Only consider meetings up to this date (YYYY-MM-DD)'),
      participants: z.array(z.string()).optional().describe('Boost meetings with these participants'),
      conversation_id: z.string().optional().describe('Continue an existing conversation (pass ID from previous ask response)'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const geminiApiKey = getGeminiApiKey();

      if (!geminiApiKey) {
        return textResult('Error: GEMINI_API_KEY not configured.');
      }

      if (params.recording_path) {
        validatePath(params.recording_path);
      }

      const opts = {
        bucket,
        tenant,
        question: params.question,
        recordingPath: params.recording_path,
        dateFrom: params.date_from,
        dateTo: params.date_to,
        participants: params.participants,
        geminiApiKey,
        readGcsText,
      };

      let result;
      if (params.conversation_id) {
        result = await continueConversation({ ...opts, conversationId: params.conversation_id });
      } else {
        result = await createConversation(opts);
      }

      if (result.error) {
        return textResult(`Error: ${result.error}\n\nDebug log:\n${result.log.join('\n')}`);
      }

      const output = [result.answer];

      if (result.sources.length > 0) {
        output.push('');
        output.push('---');
        output.push('**Sources:**');
        for (const s of result.sources) {
          output.push(`- [${s.title}] (${s.date}) — ${s.path}`);
        }
      }

      output.push('');
      output.push(`_Depth: ${result.depth} | ${result.sources.length} meetings referenced_`);
      output.push(`_Conversation: ${result.conversationId}_`);

      return textResult(output.join('\n'));
    },
  );

  // ---------- Tool 16: list_conversations ----------

  server.tool(
    'list_conversations',
    'List recent conversations (ask tool chats). Returns conversation IDs, titles, turn counts.',
    withTenant({
      limit: z.number().default(20).describe('Max conversations to return'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const conversations = await listConversations(bucket, tenant, { limit: params.limit });

      if (conversations.length === 0) {
        return textResult('No conversations found. Use the ask tool to start a conversation.');
      }

      return jsonResult(conversations);
    },
  );

  // ---------- Tool 17: get_conversation ----------

  server.tool(
    'get_conversation',
    'Get the full Q&A history of a conversation. Returns all questions and answers.',
    withTenant({
      conversation_id: z.string().describe('Conversation ID (from ask tool response or list_conversations)'),
    }),
    async (params) => {
      const tenant = getTenant(params);
      const conv = await getConversation(bucket, tenant, params.conversation_id);

      if (!conv) {
        return textResult(`Conversation not found: ${params.conversation_id}`);
      }

      // Format as readable markdown
      const output = [`# ${conv.header.title}`, `_Started: ${conv.header.created_at}_`, ''];

      for (const turn of conv.turns) {
        output.push(`## Q${turn.turn}: ${turn.question}`);
        output.push('');
        output.push(turn.answer);
        if (turn.sources && turn.sources.length > 0) {
          output.push('');
          output.push('**Sources:**');
          for (const s of turn.sources) {
            output.push(`- [${s.title}] (${s.date}) — ${s.path}`);
          }
        }
        output.push('');
      }

      return textResult(output.join('\n'));
    },
  );

  // ---------- Tool 18: update_bot_image ----------

  server.tool(
    'update_bot_image',
    'Update the bot avatar image. Accepts base64-encoded JPEG data.',
    withTenant({
      b64_data: z.string().describe('Base64-encoded JPEG image data'),
    }),
    async (params) => {
      const tenant = getTenant(params);

      // Validate: minimum length and JPEG base64 signature
      if (!params.b64_data || params.b64_data.length < 100) {
        return textResult('Error: b64_data too short — provide a valid base64-encoded JPEG.');
      }
      if (!params.b64_data.startsWith('/9j/')) {
        return textResult('Error: b64_data does not start with /9j/ (JPEG base64 signature). Provide valid JPEG data.');
      }

      const { byteSize } = await updateBotImage(bucket, tenant, params.b64_data);
      return textResult(`Bot image updated for tenant "${tenant}". Image size: ${byteSize} chars base64.`);
    },
  );

  return server;
}

// ============================================================================
// HTTP SERVER (Cloud Run mode)
// ============================================================================

/**
 * Create a new McpServer + StreamableHTTPServerTransport pair.
 * Used for both fresh sessions (no sessionId → generates UUID) and
 * recovered sessions (sessionId provided → reuses the same ID).
 *
 * @param {Map} sessions - The in-memory session map
 * @param {string} [sessionId] - Existing session ID to recover, or undefined for new
 * @returns {{ transport: StreamableHTTPServerTransport, mcpServer: McpServer }}
 */
function createSession(sessions, sessionId) {
  const mcpServer = createMcpServer();
  const sid = sessionId || randomUUID();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => sid,
    onsessioninitialized: (id) => {
      sessions.set(id, { transport, mcpServer });
    },
  });

  transport.onclose = () => {
    const id = transport.sessionId;
    if (id && sessions.has(id)) {
      const { mcpServer } = sessions.get(id);
      sessions.delete(id);  // Remove FIRST to break close→onclose→close recursion
      mcpServer.close().catch(() => {});
    }
  };

  return { transport, mcpServer };
}

async function startHttpServer() {
  // Map of session ID -> { transport, mcpServer }
  const sessions = new Map();

  const httpServer = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);

    // Health check
    if (parsedUrl.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'http', sessions: sessions.size }));
      return;
    }

    // Only handle /mcp endpoint
    if (parsedUrl.pathname !== '/mcp') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    // Authenticate
    let authInfo;
    try {
      authInfo = await authenticateRequest(req, parsedUrl);
    } catch (err) {
      console.error('Auth failed:', err?.message || err);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Authentication service unavailable' }));
      return;
    }
    if (!authInfo) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid or missing API key' }));
      return;
    }

    // Handle based on method
    if (req.method === 'POST') {
      // Read body (with size limit)
      let body;
      try {
        body = await new Promise((resolve, reject) => {
          let data = '';
          const MAX_BODY = 1024 * 1024; // 1MB
          req.on('data', (chunk) => {
            data += chunk;
            if (data.length > MAX_BODY) {
              req.destroy();
              reject(new Error('Body too large'));
            }
          });
          req.on('end', () => resolve(data));
          req.on('error', reject);
        });
      } catch (err) {
        const code = err.message === 'Body too large' ? 413 : 400;
        if (!res.headersSent) {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message }, id: null }));
        }
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        return;
      }

      // Check for existing session
      const sessionId = req.headers['mcp-session-id'];

      if (sessionId && sessions.has(sessionId)) {
        // Existing session
        const { transport } = sessions.get(sessionId);
        try {
          await tenantCtx.run(authInfo.tenant, () => transport.handleRequest(req, res, parsed));
        } catch (err) {
          console.error('transport.handleRequest failed (existing session):', err?.message || err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          }
        }
        return;
      }

      // Client sent a session ID we don't recognize — session lost due to
      // container restart, transport error, timeout, etc. Auto-recover by
      // creating a new session with the same ID so the client continues
      // transparently without re-initializing.
      if (sessionId) {
        console.warn(`Session ${sessionId} not found — auto-recovering`);
        const { transport, mcpServer } = createSession(sessions, sessionId);
        await mcpServer.connect(transport);

        // Bypass the MCP initialization handshake on the inner transport.
        // The inner _initialized flag gates validateSession() — without this,
        // the transport rejects non-initialize requests with -32000.
        // The Protocol/Server class has no separate init gate for tool calls;
        // routing works as long as handlers are registered via createMcpServer().
        //
        // SDK: @modelcontextprotocol/sdk (version pinned in package-lock.json)
        //   StreamableHTTPServerTransport._webStandardTransport
        //     → WebStandardStreamableHTTPServerTransport._initialized (boolean)
        //     → WebStandardStreamableHTTPServerTransport.sessionId (string)
        const inner = transport._webStandardTransport;
        inner._initialized = true;
        inner.sessionId = sessionId;

        // Store recovered session (onsessioninitialized won't fire since
        // we bypassed the normal init flow).
        sessions.set(sessionId, { transport, mcpServer });

        try {
          await tenantCtx.run(authInfo.tenant, () =>
            transport.handleRequest(req, res, parsed));
        } catch (err) {
          console.error('transport.handleRequest failed (recovered session):', err?.message || err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          }
        }
        return;
      }

      // New session — fresh McpServer + transport
      {
        const { transport, mcpServer } = createSession(sessions);
        try {
          await mcpServer.connect(transport);
        } catch (err) {
          console.error('McpServer.connect() failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          return;
        }
        try {
          await tenantCtx.run(authInfo.tenant, () => transport.handleRequest(req, res, parsed));
        } catch (err) {
          console.error('transport.handleRequest failed (new session):', err?.message || err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          }
        }
      }

    } else if (req.method === 'GET') {
      // SSE stream for existing session
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId && sessions.has(sessionId)) {
        const { transport } = sessions.get(sessionId);
        try {
          await tenantCtx.run(authInfo.tenant, () => transport.handleRequest(req, res));
        } catch (err) {
          console.error('transport.handleRequest failed (SSE):', err?.message || err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          }
        }
      } else if (sessionId) {
        // Stale session on GET/SSE — return 404 so client re-connects.
        // (Auto-recovery only applies to POST; SSE streams get re-established
        // naturally after the client's next POST auto-recovers the session.)
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null,
        }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No session. Send POST first.' }));
      }

    } else if (req.method === 'DELETE') {
      // Session termination — transport.close() fires onclose which handles
      // sessions map cleanup + mcpServer.close(). Don't double-close.
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId && sessions.has(sessionId)) {
        const { transport } = sessions.get(sessionId);
        await transport.close();
        res.writeHead(200);
        res.end();
      } else {
        res.writeHead(400);
        res.end();
      }

    } else {
      res.writeHead(405);
      res.end();
    }
  });

  const port = parseInt(process.env.PORT || '8080');
  httpServer.listen(port, () => {
    console.log(`MCP server (HTTP mode) listening on port ${port}`);
  });
}

// ============================================================================
// STDIO SERVER (local dev mode)
// ============================================================================

async function startStdioServer() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('MCP server (stdio mode) running');
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

// Safety net: prevent unhandled rejections from crashing the process.
// Log message only (not the full error object) to avoid serialization
// stack overflow on circular .cause chains from MCP SDK errors.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason instanceof Error ? reason.message : String(reason));
});

if (MODE === 'http') {
  startHttpServer().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
  });
} else {
  startStdioServer().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}
