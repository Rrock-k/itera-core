'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const os = require('node:os');
const path = require('node:path');
const { URL, fileURLToPath } = require('node:url');
const { AuthManager } = require('./auth');
const { CANONICAL_PROJECT_ID, ProjectRegistry } = require('./config');
const { WorkspaceRegistry } = require('./workspace-registry');
const {
  listProjectSkills,
  projectSkillMentionIds,
  projectSkillPath,
  projectSkillRecord,
  readProjectSkills,
  resolveProjectSkillContext
} = require('./project-skills');
const { SessionBindingStore } = require('./session-bindings');
const { ChangeEngine, failingChecksSummary, stripWorkspaceRootPrefix } = require('./engine');
const { EDIT_OP_FIELDS, EDIT_OP_TYPES, buildDirectEditEnvelope } = require('./editor-tools');
const { normalizeRelativePath } = require('./security');
const { assertRequestExposure, publicHostnames } = require('./public-surface');
const { matchesAny } = require('./glob');
const { Store } = require('./store');
const { compactActivityRecord } = require('./activity-storage');
const {
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryPayload,
  deliveryRecord,
  deliveryWithStatus,
  retryableDeliveryFailure
} = require('./delivery-storage');
const { ChangeValidator } = require('./validator');
const { gateRuntimeCriticalFiles, validateGateRuntimeChange, validateGateRuntimePaths, validateGateRuntimeTree } = require('./gate-runtime-safety');
const { ProjectRunnerClient, runnerAppProxyUrl, workspaceRunnerConfig } = require('./project-runner-client');
const { proxyWebSocketUpgrade } = require('./websocket-proxy');
const { createHostCommandBroker } = require('./host-command-broker');
const { createBrowserReloadJobs } = require('./browser-reload-jobs');
const { assertContainerRunner, createWorkspaceFilesPort, createWorkspaceRuntimeAdapter, createWebContainerGateSnapshotFilesPort } = require('./runner-adapter');
const { RuntimeOrchestrator } = require('./runtime-orchestrator');
const { globalAgentContract } = require('./agent-global-contract');
const {
  CONTRACT_VERSION: PROMPT_CONTRACT_VERSION,
  agentsMdUpdateText,
  buildPackContext,
  errorExplainText,
  loadAgentsMd,
  loadProjectState,
  projectReminderText,
  promptMapModel,
  reminderPeriodicForOrdinal,
  triggerById,
  renderPack
} = require('./prompt-registry');
const { loadZipUpdatePackage, loadZipUpdatePackageFromBuffer, parseUpdatePackageText } = require('./zip-update');
const { buildProjectSnapshotFromFilesPort, requestIncludesSnapshot } = require('./snapshot');
const { createWorkspaceSnapshotWorker } = require('./workspace-snapshots');
const { ensureRunnerServiceForWorkspace } = require('./compose-runners');
const { HttpError, sha256 } = require('./util');
const { collectWorkspaceObservability, observabilityText } = require('./observability');
const { cleanExecutionId, cleanTerminalCommand } = require('./terminal-job-store');
const { regenerateBoundaryArchitectureNow } = require('./boundary-architecture-hook');
const { saveEvalDomSnapshot } = require('./eval-dom-snapshots');
const { MAIN_TASK_QUEUE_ID, applyTaskOperations, normalizeTaskQueueId, normalizeTasks, taskOperations } = require('./task-operations');
const { TelegramWebAppAuth } = require('./telegram-webapp-auth');
const { applyTelegramProjectAccess, filterTelegramTaskWorkspaces, listTelegramProjectAccess, telegramProjectAccessGranted } = require('./telegram-project-access');
const { applyIdeaOperations, normalizeIdeas } = require('./idea-operations');
const {
  appendThreadTurn,
  cancelThreadTurn,
  createThreadTurn,
  listThreadDetails,
  markThreadReplyRead,
  readThreadAttachment,
  replyToThreadTurn,
  threadDetail
} = require('./thread-runtime');
const {
  MAX_USER_MESSAGE_FILES,
  MAX_USER_MESSAGE_TOTAL_BYTES,
  deleteArtifactAttachments,
  deleteTaskAttachments,
  hydrateServerFileAttachment,
  saveArtifactAttachments,
  saveContextAttachments,
  saveTaskAttachments,
  saveUserMessageAttachments
} = require('./terminal-output');

function gateSourceState() {
  const repositoryRoot = path.join(__dirname, '..', '..');
  const sourceFiles = gateRuntimeCriticalFiles(repositoryRoot)
    .map((relativePath) => path.join(repositoryRoot, relativePath));
  sourceFiles.push(
    path.join(__dirname, '..', 'package.json'),
    path.resolve(process.env.ITERA_CONFIG_PATH || process.env.ITERA_PROJECTS_FILE || path.join(repositoryRoot, 'config', 'projects.json')),
    path.resolve(process.env.ITERA_WORKSPACES_CONFIG_PATH || path.join(repositoryRoot, 'config', 'workspaces.json'))
  );

  const files = sourceFiles
    .sort()
    .map((filePath) => {
      const content = fsSync.readFileSync(filePath);
      return {
        path: path.relative(repositoryRoot, filePath).replace(/\\/g, '/'),
        sha256: sha256(content)
      };
    });

  return {
    fingerprint: sha256(Buffer.from(files.map((file) => `${file.path}:${file.sha256}`).join('\n'))),
    files
  };
}

const GATE_BOOTED_AT = new Date().toISOString();
const GATE_BOOT_SOURCE_STATE = gateSourceState();
let cachedGateRuntimeState = {
  schema: 'itera.gate-runtime.v1',
  bootedAt: GATE_BOOTED_AT,
  bootFingerprint: GATE_BOOT_SOURCE_STATE.fingerprint,
  diskFingerprint: GATE_BOOT_SOURCE_STATE.fingerprint,
  restartRequired: false,
  changedFiles: []
};

function gateRuntimeState(options = {}) {
  if (options.refresh !== true) {
    return {
      ...cachedGateRuntimeState,
      changedFiles: [...cachedGateRuntimeState.changedFiles]
    };
  }

  const disk = gateSourceState();
  const bootFiles = new Map(GATE_BOOT_SOURCE_STATE.files.map((file) => [file.path, file.sha256]));
  const diskFiles = new Map(disk.files.map((file) => [file.path, file.sha256]));
  const changedFiles = [...new Set([...bootFiles.keys(), ...diskFiles.keys()])]
    .filter((filePath) => bootFiles.get(filePath) !== diskFiles.get(filePath))
    .sort();

  cachedGateRuntimeState = {
    schema: 'itera.gate-runtime.v1',
    bootedAt: GATE_BOOTED_AT,
    bootFingerprint: GATE_BOOT_SOURCE_STATE.fingerprint,
    diskFingerprint: disk.fingerprint,
    restartRequired: changedFiles.length > 0,
    changedFiles
  };
  return {
    ...cachedGateRuntimeState,
    changedFiles: [...cachedGateRuntimeState.changedFiles]
  };
}

function auditGateRestartBlocked(runtime = {}, error, detail = {}) {
  const message = error?.message || String(error || 'Gate runtime validation failed.');
  console.error('[itera] Gate restart blocked:', message);
  if (!runtime.store || typeof runtime.store.emit !== 'function') return;
  Promise.resolve(runtime.store.emit('gate.restart.blocked', {
    workspaceId: 'itera-core',
    reason: 'invalid-gate-runtime-source',
    error: { code: error?.code || null, message, details: error?.details || null },
    ...detail,
    blockedAt: new Date().toISOString()
  })).catch((auditError) => {
    console.warn('[itera] could not audit blocked Gate restart:', auditError.message);
  });
}

function scheduleValidatedGateRestart(runtime = {}, delayMs = 120) {
  if (runtime.gateRestartTimer) return false;
  const restart = typeof runtime.restartGateProcess === 'function'
    ? runtime.restartGateProcess
    : () => process.exit(0);
  const timer = setTimeout(() => {
    runtime.gateRestartTimer = null;
    restart();
  }, Math.max(0, Number(delayMs) || 0));

  runtime.gateRestartTimer = timer;
  if (typeof timer.unref === 'function') timer.unref();
  return true;
}

function scheduleGateRestart(runtime = {}, delayMs = 120) {
  if (runtime.gateRestartTimer) return false;
  try {
    validateGateRuntimeTree(runtime);
  } catch (error) {
    auditGateRestartBlocked(runtime, error, { source: 'schedule-gate-restart' });
    return false;
  }
  return scheduleValidatedGateRestart(runtime, delayMs);
}

async function requestProjectRunnerRestarts(runtime = {}, reason = 'server-source-changed') {
  const { workspaceRegistry, runnerClient, store } = runtime;
  if (!workspaceRegistry || !runnerClient || typeof runnerClient.restartWhenIdle !== 'function') return [];

  const workspaces = workspaceRegistry.listPublic()
    .filter((workspace) => String(workspace?.runner?.mode || '').trim().toLowerCase() === 'container');
  const results = await Promise.all(workspaces.map(async (workspace) => {
    try {
      const response = await runnerClient.restartWhenIdle(workspace, reason);
      return {
        workspaceId: workspace.id,
        requested: true,
        activeJobCount: Number(response.activeJobCount || 0),
        restartPending: response.pending === true
      };
    } catch (error) {
      return {
        workspaceId: workspace.id,
        requested: false,
        code: error.code || null,
        status: error.status || null,
        error: error.message || String(error)
      };
    }
  }));

  if (store && typeof store.emit === 'function') {
    await store.emit('runner.restart.requested', {
      workspaceId: 'itera-core',
      reason,
      requestedCount: results.filter((item) => item.requested).length,
      failedCount: results.filter((item) => !item.requested).length,
      results,
      requestedAt: new Date().toISOString()
    });
  }
  return results;
}

function attachGateAutoRestart(runtime = {}, request = {}, response = {}, options = {}) {
  if (!response || typeof response.once !== 'function') return false;
  const method = String(request.method || '').trim().toUpperCase();
  const pathname = String(request.url || '').split('?', 1)[0] || '/';
  const sourceMutationRequest = method === 'POST' && (
    pathname === '/api/editor/edit' ||
    pathname === '/api/edit' ||
    pathname === '/api/updates/from-zip' ||
    pathname === '/api/updates/from-download' ||
    pathname === '/api/v2/commands/ingest' ||
    pathname === '/api/v2/commands/process-pending' ||
    /^\/api\/changes\/[^/]+\/(apply|rollback)$/.test(pathname)
  );
  if (!sourceMutationRequest) return false;

  let checked = false;
  const checkAfterResponse = () => {
    if (checked) return;
    checked = true;

    const readRuntimeState = typeof runtime.gateRuntimeState === 'function'
      ? runtime.gateRuntimeState
      : gateRuntimeState;
    let state;
    try {
      state = readRuntimeState({ refresh: true });
    } catch (error) {
      console.warn('[itera] could not inspect Gate source state after response:', error.message);
      return;
    }

    if (state?.restartRequired !== true) return;

    Promise.resolve()
      .then(() => validateGateRuntimePaths(runtime, state.changedFiles))
      .then(() => requestProjectRunnerRestarts(runtime, 'server-source-changed'))
      .then(() => {
        const scheduled = scheduleValidatedGateRestart(runtime, options.delayMs ?? 250);
        if (!scheduled || !runtime.store || typeof runtime.store.emit !== 'function') return;

        runtime.store.emit('gate.restart.scheduled', {
          workspaceId: 'itera-core',
          reason: 'server-source-changed',
          source: 'automatic-after-response',
          request: {
            method: String(request.method || ''),
            pathname: String(request.url || '').split('?', 1)[0] || '/'
          },
          gateRuntime: state,
          scheduledAt: new Date().toISOString()
        }).catch((error) => {
          console.warn('[itera] could not audit automatic Gate restart:', error.message);
        });
      })
      .catch((error) => {
        auditGateRestartBlocked(runtime, error, {
          source: 'automatic-after-response',
          request: {
            method: String(request.method || ''),
            pathname: String(request.url || '').split('?', 1)[0] || '/'
          }
        });
      });
  };

  response.once('finish', checkAfterResponse);
  response.once('close', checkAfterResponse);
  return true;
}

const PORT = Number(process.env.PORT || 17373);
const SLOW_REQUEST_LOG_MS = Number(process.env.ITERA_SLOW_REQUEST_LOG_MS || 250);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.ITERA_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const CONFIG_FILE = process.env.ITERA_CONFIG_PATH || process.env.ITERA_PROJECTS_FILE || path.join(__dirname, '..', '..', 'config', 'projects.json');
const WORKSPACES_CONFIG_FILE = process.env.ITERA_WORKSPACES_CONFIG_PATH || path.join(__dirname, '..', '..', 'config', 'workspaces.json');
const REPOSITORY_ROOT = path.join(__dirname, '..', '..');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const EXTENSION_DIR = path.join(REPOSITORY_ROOT, 'extension');
const EXTENSION_NEXT_DIR = path.join(REPOSITORY_ROOT, 'extension-next');
const ARCHITECTURE_ACTUAL_FILE = path.join(REPOSITORY_ROOT, '.itera', 'architecture.json');
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads', 'itera-updates');
const DOWNLOADS_DIR = path.resolve(process.env.ITERA_DOWNLOADS_DIR || DEFAULT_DOWNLOADS_DIR);
const USER_DOWNLOADS_DIR = path.resolve(process.env.ITERA_USER_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads'));
const DOWNLOADS_HOST_DIR = process.env.ITERA_DOWNLOADS_HOST_DIR ? path.resolve(process.env.ITERA_DOWNLOADS_HOST_DIR) : null;
const MAX_DOWNLOAD_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_CONTEXT_ATTACHMENT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TERMINAL_REPORT_STREAM_CHARS = Number(process.env.ITERA_TERMINAL_REPORT_STREAM_CHARS || 12000);
const MAX_TERMINAL_CHAT_PREVIEW_CHARS = Number(process.env.ITERA_TERMINAL_CHAT_PREVIEW_CHARS || 1600);
const MAX_AUDIT_TEXT_CHARS = Number(process.env.ITERA_AUDIT_TEXT_CHARS || 12000);
const DEFAULT_ACTIVITY_PAGE_LIMIT = 40;
const MAX_ACTIVITY_PAGE_LIMIT = 100;
const GATE_CONTROL_WORKSPACE_ID = '__gate__';
const TERMINAL_JOB_POLL_INTERVAL_MS = 250;
const TERMINAL_JOB_MONITOR_GRACE_MS = 60_000;
const CONTROLLER_PRESENCE_DEFAULT_TTL_MS = 45_000;
const CONTROLLER_PRESENCE_MAX_TTL_MS = 120_000;
const AGENT_IDLE_REMINDER_DEFAULT_MS = Number(process.env.ITERA_AGENT_IDLE_REMINDER_MS || 15_000);
// Idle reminders are keyed by idle epoch, so once one is delivered the same id
// stays "already-materialized" until the agent produces new activity. An agent
// that ignores or misses a reminder (or is wedged) would then never be nudged
// again. This is the minimum spacing at which a still-idle agent gets a fresh
// reminder id, so re-nudges keep coming without flooding the chat.
const AGENT_IDLE_RENUDGE_MIN_MS = Number(process.env.ITERA_AGENT_IDLE_RENUDGE_MS || 120_000);
// Re-nudges back off (doubling, capped here) so an agent that keeps ignoring
// reminders gets a few spaced nudges instead of one every interval forever.
const AGENT_IDLE_RENUDGE_MAX_MS = Number(process.env.ITERA_AGENT_IDLE_RENUDGE_MAX_MS || 1_800_000);
const AGENT_IDLE_REMINDER_LIMIT = 3;

function boundedText(value = '', limit = MAX_AUDIT_TEXT_CHARS) {
  const text = String(value || '');
  const max = Math.max(1000, Number(limit) || MAX_AUDIT_TEXT_CHARS);
  if (text.length <= max) {
    return {
      text,
      originalChars: text.length,
      omittedChars: 0,
      truncated: false
    };
  }

  const marker = `\n[... omitted ${text.length - max} chars ...]\n`;
  const remaining = Math.max(0, max - marker.length);
  const headLength = Math.ceil(remaining / 2);
  const tailLength = Math.floor(remaining / 2);
  return {
    text: `${text.slice(0, headLength)}${marker}${tailLength ? text.slice(-tailLength) : ''}`,
    originalChars: text.length,
    omittedChars: Math.max(0, text.length - max),
    truncated: true
  };
}

function compactTextField(target = {}, fieldName = 'text', limit = MAX_AUDIT_TEXT_CHARS) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return target;
  if (typeof target[fieldName] !== 'string') return target;
  const bounded = boundedText(target[fieldName], limit);
  if (!bounded.truncated) return target;
  return {
    ...target,
    [fieldName]: bounded.text,
    [`${fieldName}OriginalChars`]: bounded.originalChars,
    [`${fieldName}OmittedChars`]: bounded.omittedChars,
    [`${fieldName}Truncated`]: true
  };
}

function terminalResultSummary(result = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const hasFullStdout = typeof result.stdout === 'string';
  const hasFullStderr = typeof result.stderr === 'string';
  const stdout = hasFullStdout ? result.stdout : String(result.stdoutPreview || '');
  const stderr = hasFullStderr ? result.stderr : String(result.stderrPreview || '');
  const stdoutChars = Number.isFinite(Number(result.stdoutChars))
    ? Math.max(0, Number(result.stdoutChars))
    : stdout.length;
  const stderrChars = Number.isFinite(Number(result.stderrChars))
    ? Math.max(0, Number(result.stderrChars))
    : stderr.length;
  const stdoutPreview = terminalChatPreview(stdout, stdoutChars);
  const stderrPreview = terminalChatPreview(stderr, stderrChars);
  const stdoutTruncated = result.stdoutTruncated === true || (
    hasFullStdout && stdoutPreview.length < stdout.trimEnd().length
  );
  const stderrTruncated = result.stderrTruncated === true || (
    hasFullStderr && stderrPreview.length < stderr.trimEnd().length
  );

  return {
    code: Number(result.code ?? -1),
    signal: result.signal || null,
    timedOut: result.timedOut === true,
    error: result.error && typeof result.error === 'object' && !Array.isArray(result.error)
      ? result.error
      : null,
    stdoutPreview,
    stderrPreview,
    stdoutChars,
    stderrChars,
    stdoutBytes: Number(result.stdoutBytes ?? Buffer.byteLength(stdout, 'utf8')) || 0,
    stderrBytes: Number(result.stderrBytes ?? Buffer.byteLength(stderr, 'utf8')) || 0,
    stdoutTruncated,
    stderrTruncated,
    outputTruncated: stdoutTruncated || stderrTruncated
  };
}

function terminalChatPreview(value = '', originalChars = 0) {
  const text = String(value || '').trimEnd();
  if (!text) return '';
  const limit = Math.max(200, Number(MAX_TERMINAL_CHAT_PREVIEW_CHARS) || 1600);
  if (text.length <= limit) return text;
  const headChars = Math.ceil(limit * 0.7);
  const tailChars = Math.max(0, limit - headChars);
  const omitted = Math.max(0, Number(originalChars || text.length) - headChars - tailChars);
  return [
    text.slice(0, headChars),
    `[... ${omitted} chars omitted; request terminal_output by executionId for canonical output ...]`,
    tailChars ? text.slice(-tailChars) : ''
  ].filter(Boolean).join('\n');
}

function compactActivityForAudit(activity = {}) {
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return activity;
  return {
    ...activity,
    rawText: typeof activity.rawText === 'string'
      ? compactTextField({ rawText: activity.rawText }, 'rawText', MAX_AUDIT_TEXT_CHARS).rawText
      : activity.rawText,
    rawTextOriginalChars: typeof activity.rawText === 'string' ? activity.rawText.length : undefined,
    rawTextTruncated: typeof activity.rawText === 'string' && activity.rawText.length > MAX_AUDIT_TEXT_CHARS,
    report: compactTextField(activity.report, 'text', MAX_AUDIT_TEXT_CHARS),
    delivery: compactTextField(activity.delivery, 'text', MAX_AUDIT_TEXT_CHARS)
  };
}

function setCors(request, response) {
  const origin = request.headers.origin;
  if (origin && (
    origin.startsWith('chrome-extension://') ||
    origin === `http://127.0.0.1:${PORT}` ||
    origin === `http://localhost:${PORT}`
  )) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
  }
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-ItEra-Review-Token, X-Telegram-Init-Data');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function sendJson(request, response, status, value) {
  setCors(request, response);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(`${JSON.stringify(value)}\n`);
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'Request body exceeds 10 MB.', undefined, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new HttpError(400, `Invalid JSON body: ${error.message}`, undefined, 'BAD_JSON');
  }
}

async function readBodyBytes(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'Request body exceeds 10 MB.', undefined, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}
function pathIsInside(rootPath, targetPath) {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  const relativePath = path.relative(root, target);
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

function normalizeDownloadedInputPath(inputPath) {
  const originalPath = String(inputPath || '').trim();
  if (!originalPath) throw new HttpError(400, 'Downloaded zip path is required.', undefined, 'DOWNLOAD_PATH_REQUIRED');

  let normalizedPath = originalPath;

  if (/^file:/i.test(normalizedPath)) {
    try {
      normalizedPath = fileURLToPath(normalizedPath);
    } catch (error) {
      throw new HttpError(400, `Invalid downloaded file URL: ${error.message}`, { originalPath }, 'DOWNLOAD_FILE_URL_INVALID');
    }
  }

  if (normalizedPath === '~' || normalizedPath.startsWith('~/')) {
    const userHome = DOWNLOADS_HOST_DIR ? path.dirname(DOWNLOADS_HOST_DIR) : os.homedir();
    normalizedPath = path.resolve(userHome, normalizedPath === '~' ? '' : normalizedPath.slice(2));
  }

  return { originalPath, normalizedPath };
}

function safeDownloadedBasename(value) {
  const basename = path.basename(String(value || '').replace(/\\/g, '/')).trim();
  if (!basename || basename === '.' || basename === '..' || basename.includes('\0')) return null;
  return basename;
}

function resolveDownloadedZipPath(inputPath) {
  const { originalPath, normalizedPath } = normalizeDownloadedInputPath(inputPath);
  const absoluteInputPath = path.resolve(normalizedPath);

  if (DOWNLOADS_HOST_DIR && pathIsInside(DOWNLOADS_HOST_DIR, absoluteInputPath)) {
    const relativePath = path.relative(DOWNLOADS_HOST_DIR, absoluteInputPath);
    return {
      originalPath,
      absolutePath: path.resolve(DOWNLOADS_DIR, relativePath),
      mappedFromHost: true,
      basenameFallback: false,
    };
  }

  if (pathIsInside(DOWNLOADS_DIR, absoluteInputPath)) {
    return {
      originalPath,
      absolutePath: absoluteInputPath,
      mappedFromHost: false,
      basenameFallback: false,
    };
  }

  if (pathIsInside(USER_DOWNLOADS_DIR, absoluteInputPath)) {
    return {
      originalPath,
      absolutePath: absoluteInputPath,
      mappedFromHost: false,
      basenameFallback: false,
    };
  }

  const basename = safeDownloadedBasename(normalizedPath) || safeDownloadedBasename(originalPath);
  if (basename && path.extname(basename).toLowerCase() === '.zip') {
    return {
      originalPath,
      absolutePath: path.resolve(DOWNLOADS_DIR, basename),
      mappedFromHost: false,
      basenameFallback: true,
    };
  }

  return {
    originalPath,
    absolutePath: absoluteInputPath,
    mappedFromHost: false,
    basenameFallback: false,
  };
}

async function readDownloadedZip(body = {}) {
  const requestedPath = body.path || body.filePath || body.filename || body.downloadPath;
  const resolved = resolveDownloadedZipPath(requestedPath);
  const allowedDownloadsRoot = pathIsInside(DOWNLOADS_DIR, resolved.absolutePath)
    ? DOWNLOADS_DIR
    : pathIsInside(USER_DOWNLOADS_DIR, resolved.absolutePath)
      ? USER_DOWNLOADS_DIR
      : null;

  if (!allowedDownloadsRoot) {
    throw new HttpError(
      403,
      'Downloaded zip must be inside an allowed Downloads directory.',
      {
        downloadsDir: DOWNLOADS_DIR,
        userDownloadsDir: USER_DOWNLOADS_DIR,
        downloadsHostDir: DOWNLOADS_HOST_DIR,
        originalPath: resolved.originalPath,
        mappedFromHost: resolved.mappedFromHost,
        basenameFallback: resolved.basenameFallback === true,
        absolutePath: resolved.absolutePath,
        allowedDownloadsRoot,
      },
      'DOWNLOAD_PATH_OUTSIDE_ALLOWED_DIR'
    );
  }

  if (path.extname(resolved.absolutePath).toLowerCase() !== '.zip') {
    throw new HttpError(400, 'Downloaded update file must have .zip extension.', undefined, 'DOWNLOAD_NOT_ZIP');
  }

  let stat;
  try {
    stat = await fs.lstat(resolved.absolutePath);
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, 'Downloaded zip file was not found.', { path: resolved.originalPath }, 'DOWNLOAD_NOT_FOUND');
    throw error;
  }

  if (stat.isSymbolicLink()) throw new HttpError(403, 'Downloaded zip symlinks are not allowed.', undefined, 'DOWNLOAD_SYMLINK_BLOCKED');
  if (!stat.isFile()) throw new HttpError(422, 'Downloaded update target is not a regular file.', undefined, 'DOWNLOAD_NOT_FILE');
  if (stat.size <= 0) throw new HttpError(422, 'Downloaded zip is empty.', undefined, 'DOWNLOAD_EMPTY');
  if (stat.size > MAX_DOWNLOAD_ZIP_BYTES) {
    throw new HttpError(413, 'Downloaded zip exceeds max size.', { bytes: stat.size, maxBytes: MAX_DOWNLOAD_ZIP_BYTES }, 'DOWNLOAD_ZIP_TOO_LARGE');
  }

  const buffer = await fs.readFile(resolved.absolutePath);
  const relativePath = path.relative(allowedDownloadsRoot, resolved.absolutePath);
  return {
    buffer,
    info: {
      kind: 'download',
      originalPath: resolved.originalPath,
      relativePath,
      bytes: buffer.length,
      sha256: sha256(buffer),
      downloadsDir: DOWNLOADS_DIR,
      userDownloadsDir: USER_DOWNLOADS_DIR,
      downloadsHostDir: DOWNLOADS_HOST_DIR,
      mappedFromHost: resolved.mappedFromHost,
      basenameFallback: resolved.basenameFallback === true,
      allowedDownloadsRoot,
      allowedDownloadsRootLabel: allowedDownloadsRoot === USER_DOWNLOADS_DIR ? 'user-downloads-dir' : 'itera-downloads-dir',
    },
  };
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  })[extension] || 'application/octet-stream';
}

function contextLanguageFromPath(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  return ({
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.jsx': 'javascript',
    '.html': 'html',
    '.css': 'css',
    '.json': 'json',
    '.md': 'markdown',
    '.txt': 'text',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.toml': 'toml',
    '.lock': 'lockfile',
    '.gitignore': 'gitignore'
  })[extension] || 'text';
}

function uniqueContextPaths(paths) {
  const seen = new Set();
  const result = [];

  for (const rawPath of paths || []) {
    try {
      const relativePath = normalizeRelativePath(rawPath);
      if (seen.has(relativePath)) continue;
      seen.add(relativePath);
      result.push(relativePath);
    } catch {
      const value = String(rawPath || '').trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
  }

  return result.slice(0, 80);
}

function workspaceIdFromRequest(request = {}) {
  const workspaceId = String(request.workspaceId || request.workspace || '').trim();
  if (!workspaceId) throw new HttpError(400, 'workspaceId is required.', undefined, 'WORKSPACE_REQUIRED');
  return workspaceId;
}

function sourceSessionFromRequest(request = {}) {
  const source = request.source && typeof request.source === 'object' && !Array.isArray(request.source)
    ? request.source
    : {};
  const session = request.session && typeof request.session === 'object' && !Array.isArray(request.session)
    ? request.session
    : source.session && typeof source.session === 'object' && !Array.isArray(source.session)
      ? source.session
      : {};

  const providerId = String(
    request.providerId ||
    request.provider ||
    session.providerId ||
    session.provider ||
    source.providerId ||
    source.provider ||
    ''
  ).trim();

  const sessionKey = String(
    request.sessionKey ||
    request.key ||
    session.sessionKey ||
    session.key ||
    source.sessionKey ||
    source.key ||
    ''
  ).trim();

  if (!providerId || !sessionKey) {
    throw new HttpError(
      400,
      'Source session is required for workspace-scoped requests.',
      undefined,
      'SOURCE_SESSION_REQUIRED'
    );
  }

  return {
    providerId,
    sessionKey,
    title: session.title || source.title || request.title || null,
    url: session.url || source.url || request.sessionUrl || request.url || null,
  };
}

function workspaceRouteRequestFromSearch(url, extra = {}) {
  return {
    ...extra,
    workspaceId: url.searchParams.get('workspaceId') || url.searchParams.get('workspace') || '',
    providerId: url.searchParams.get('providerId') || url.searchParams.get('provider') || '',
    sessionKey: url.searchParams.get('sessionKey') || url.searchParams.get('key') || '',
    title: url.searchParams.get('title') || '',
    sessionUrl: url.searchParams.get('sessionUrl') || '',
  };
}

function authorizeWorkspaceFromSearch(sessionBindings, url, extra = {}) {
  return authorizeWorkspaceFromRequest(sessionBindings, workspaceRouteRequestFromSearch(url, extra));
}

function authorizeWorkspaceFromRequest(sessionBindings, request = {}) {
  const session = sourceSessionFromRequest(request);
  const binding = sessionBindings.resolve(session);
  if (!binding?.workspaceId) {
    throw new HttpError(
      403,
      'Source session is not bound to a workspace.',
      { providerId: session.providerId },
      'SOURCE_SESSION_UNBOUND'
    );
  }

  const requestedWorkspaceId = String(request.workspaceId || request.workspace || '').trim();
  if (requestedWorkspaceId && requestedWorkspaceId !== binding.workspaceId) {
    throw new HttpError(
      403,
      `Workspace mismatch: session is bound to ${binding.workspaceId}, request targeted ${requestedWorkspaceId}.`,
      { boundWorkspaceId: binding.workspaceId, requestedWorkspaceId },
      'WORKSPACE_SESSION_MISMATCH'
    );
  }

  return {
    workspaceId: binding.workspaceId,
    binding,
    session,
  };
}

function authorizeWorkspaceReadFromRequest(sessionBindings, request = {}) {
  const session = sourceSessionFromRequest(request);
  const binding = sessionBindings.resolve(session);
  if (!binding?.workspaceId) {
    throw new HttpError(
      403,
      'Source session is not bound to a workspace.',
      { providerId: session.providerId },
      'SOURCE_SESSION_UNBOUND'
    );
  }

  const boundWorkspaceId = String(binding.workspaceId || '').trim();
  const requestedWorkspaceId = String(request.workspaceId || request.workspace || '').trim();
  if (requestedWorkspaceId && requestedWorkspaceId !== boundWorkspaceId) {
    throw new HttpError(
      403,
      `Workspace mismatch: session is bound to ${boundWorkspaceId}, request targeted ${requestedWorkspaceId}.`,
      { boundWorkspaceId, requestedWorkspaceId },
      'WORKSPACE_SESSION_MISMATCH'
    );
  }

  return {
    workspaceId: boundWorkspaceId,
    binding,
    session,
    operatorReadOnly: null
  };
}

function authorizeWorkspaceReadFromSearch(sessionBindings, url, extra = {}) {
  return authorizeWorkspaceReadFromRequest(sessionBindings, workspaceRouteRequestFromSearch(url, extra));
}

function routeTaskQueueId(route = {}) {
  return normalizeTaskQueueId(route?.binding?.taskQueueId || MAIN_TASK_QUEUE_ID);
}

function taskRecordsForQueue(tasks = [], taskQueueId = MAIN_TASK_QUEUE_ID) {
  const queueId = normalizeTaskQueueId(taskQueueId);
  return normalizeTasks(tasks).filter((task) => normalizeTaskQueueId(task.queueId) === queueId);
}

function normalizeTaskQueueRecord(record = {}) {
  const id = normalizeTaskQueueId(record.id || record.queueId);
  const name = String(record.name || record.title || (id === MAIN_TASK_QUEUE_ID ? 'Main' : id)).trim().slice(0, 120);
  return {
    id,
    name: name || (id === MAIN_TASK_QUEUE_ID ? 'Main' : id),
    system: id === MAIN_TASK_QUEUE_ID,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || record.createdAt || null
  };
}

function taskQueueSlug(name = '') {
  const slug = String(name || '')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52);
  if (!slug) return `queue-${Date.now().toString(36)}`;
  // normalizeTaskQueueId rejects anything not starting with a letter and falls
  // back to the main queue id, so a digit-leading slug ("2024-tasks") would
  // collapse to "main" no matter which suffix is appended.
  return /^[a-z]/.test(slug) ? slug : `queue-${slug}`.slice(0, 58);
}

async function taskQueueState(store, sessionBindings, workspaceId) {
  const [storedQueues, tasks] = await Promise.all([
    store.listRecords(workspaceId, 'task_queue').catch(() => []),
    store.listRecords(workspaceId, 'task').catch(() => [])
  ]);
  const queues = new Map([[MAIN_TASK_QUEUE_ID, normalizeTaskQueueRecord({ id: MAIN_TASK_QUEUE_ID, name: 'Main' })]]);
  for (const record of Array.isArray(storedQueues) ? storedQueues : []) {
    const queue = normalizeTaskQueueRecord(record);
    if (queue.id === MAIN_TASK_QUEUE_ID) continue;
    queues.set(queue.id, queue);
  }
  for (const task of normalizeTasks(tasks)) {
    const queueId = normalizeTaskQueueId(task.queueId);
    if (!queues.has(queueId)) queues.set(queueId, normalizeTaskQueueRecord({ id: queueId, name: queueId }));
  }

  const taskCounts = new Map();
  for (const task of normalizeTasks(tasks)) {
    const queueId = normalizeTaskQueueId(task.queueId);
    taskCounts.set(queueId, (taskCounts.get(queueId) || 0) + 1);
  }
  const sessionCounts = new Map();
  for (const binding of sessionBindings.list()) {
    if (binding.workspaceId !== workspaceId) continue;
    const queueId = normalizeTaskQueueId(binding.taskQueueId);
    sessionCounts.set(queueId, (sessionCounts.get(queueId) || 0) + 1);
  }

  const items = [...queues.values()]
    .map((queue) => ({
      ...queue,
      taskCount: taskCounts.get(queue.id) || 0,
      sessionCount: sessionCounts.get(queue.id) || 0
    }))
    .sort((left, right) => (
      Number(right.id === MAIN_TASK_QUEUE_ID) - Number(left.id === MAIN_TASK_QUEUE_ID) ||
      String(left.name).localeCompare(String(right.name))
    ));
  return { queues: items, tasks: normalizeTasks(tasks) };
}

function selectedTaskQueueId(queueState = {}, rawTaskQueueId = '') {
  const queues = Array.isArray(queueState.queues) ? queueState.queues : [];
  const queueIds = new Set(queues.map((queue) => normalizeTaskQueueId(queue.id)));
  const requested = String(rawTaskQueueId || '').trim();
  if (requested) {
    const normalized = normalizeTaskQueueId(requested);
    if (queueIds.has(normalized)) return normalized;
  }
  return queues.find((queue) => Number(queue.sessionCount || 0) > 0)?.id
    || queues.find((queue) => Number(queue.taskCount || 0) > 0)?.id
    || MAIN_TASK_QUEUE_ID;
}

async function createTaskQueue(store, sessionBindings, workspaceId, input = {}) {
  const name = String(input.name || input.title || '').trim().slice(0, 120);
  if (!name) throw new HttpError(400, 'Task queue name is required.', undefined, 'TASK_QUEUE_NAME_REQUIRED');

  const state = await taskQueueState(store, sessionBindings, workspaceId);
  const existingIds = new Set(state.queues.map((queue) => queue.id));
  const baseId = taskQueueSlug(name);
  let id = normalizeTaskQueueId(baseId);
  if (id === MAIN_TASK_QUEUE_ID || existingIds.has(id)) {
    // Bounded: normalizeTaskQueueId maps anything invalid onto the main queue
    // id, so an unbounded retry would spin forever on a slug it keeps
    // rejecting — and this runs synchronously on the Gate event loop.
    let suffix = 2;
    let candidate = normalizeTaskQueueId(`${baseId}-${suffix}`);
    while (suffix < 1000 && (candidate === MAIN_TASK_QUEUE_ID || existingIds.has(candidate))) {
      suffix += 1;
      candidate = normalizeTaskQueueId(`${baseId}-${suffix}`);
    }
    if (candidate === MAIN_TASK_QUEUE_ID || existingIds.has(candidate)) {
      throw new HttpError(409, 'Could not allocate a free task queue id for this name.', { name }, 'TASK_QUEUE_ID_UNAVAILABLE');
    }
    id = candidate;
  }
  const now = new Date().toISOString();
  const stored = await store.listRecords(workspaceId, 'task_queue').catch(() => []);
  const queue = normalizeTaskQueueRecord({ id, name, createdAt: now, updatedAt: now });
  await store.setRecords(workspaceId, 'task_queue', [...stored, queue]);
  return queue;
}

function mutableTaskQueueId(input = {}) {
  const rawId = String(input.taskQueueId || input.queueId || input.id || '').trim();
  if (!rawId) throw new HttpError(400, 'Task queue id is required.', undefined, 'TASK_QUEUE_ID_REQUIRED');
  const queueId = normalizeTaskQueueId(rawId);
  if (queueId === MAIN_TASK_QUEUE_ID) {
    throw new HttpError(409, 'The Main task queue cannot be edited or deleted.', { taskQueueId: queueId }, 'TASK_QUEUE_SYSTEM_IMMUTABLE');
  }
  return queueId;
}

function taskQueueMutationState(state = {}, preferredTaskQueueId = MAIN_TASK_QUEUE_ID) {
  const queues = Array.isArray(state.queues) ? state.queues : [];
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const preferred = normalizeTaskQueueId(preferredTaskQueueId);
  const taskQueueId = queues.some((queue) => queue.id === preferred) ? preferred : MAIN_TASK_QUEUE_ID;
  const items = taskRecordsForQueue(tasks, taskQueueId);
  return {
    taskQueueId,
    queues,
    total: items.length,
    items,
    allItems: tasks
  };
}

async function renameTaskQueue(store, sessionBindings, workspaceId, input = {}) {
  const taskQueueId = mutableTaskQueueId(input);
  const name = String(input.name || input.title || '').trim().slice(0, 120);
  if (!name) throw new HttpError(400, 'Task queue name is required.', undefined, 'TASK_QUEUE_NAME_REQUIRED');

  const state = await taskQueueState(store, sessionBindings, workspaceId);
  const existing = state.queues.find((queue) => queue.id === taskQueueId);
  if (!existing) {
    throw new HttpError(404, `Task queue "${taskQueueId}" does not exist.`, { taskQueueId }, 'TASK_QUEUE_NOT_FOUND');
  }
  const normalizedName = name.toLocaleLowerCase();
  if (state.queues.some((queue) => queue.id !== taskQueueId && String(queue.name || '').trim().toLocaleLowerCase() === normalizedName)) {
    throw new HttpError(409, `Task queue "${name}" already exists.`, { taskQueueId, name }, 'TASK_QUEUE_NAME_CONFLICT');
  }

  const now = new Date().toISOString();
  const stored = await store.listRecords(workspaceId, 'task_queue').catch(() => []);
  const queue = normalizeTaskQueueRecord({
    ...existing,
    name,
    createdAt: existing.createdAt || now,
    updatedAt: now
  });
  const next = (Array.isArray(stored) ? stored : [])
    .filter((record) => normalizeTaskQueueId(record?.id || record?.queueId) !== taskQueueId);
  await store.setRecords(workspaceId, 'task_queue', [...next, queue]);
  return queue;
}

async function deleteTaskQueue(store, sessionBindings, workspaceId, input = {}) {
  const taskQueueId = mutableTaskQueueId(input);
  const state = await taskQueueState(store, sessionBindings, workspaceId);
  const queue = state.queues.find((item) => item.id === taskQueueId);
  if (!queue) {
    throw new HttpError(404, `Task queue "${taskQueueId}" does not exist.`, { taskQueueId }, 'TASK_QUEUE_NOT_FOUND');
  }

  const now = new Date().toISOString();
  let movedTaskCount = 0;
  const tasks = state.tasks.map((task) => {
    if (normalizeTaskQueueId(task.queueId) !== taskQueueId) return task;
    movedTaskCount += 1;
    return { ...task, queueId: MAIN_TASK_QUEUE_ID, updatedAt: now };
  });
  if (movedTaskCount) await store.setRecords(workspaceId, 'task', tasks);

  let reassignedSessionCount = 0;
  for (const binding of sessionBindings.list()) {
    if (binding.workspaceId !== workspaceId || normalizeTaskQueueId(binding.taskQueueId) !== taskQueueId) continue;
    await sessionBindings.setTaskQueue({
      providerId: binding.providerId,
      sessionKey: binding.sessionKey,
      taskQueueId: MAIN_TASK_QUEUE_ID
    });
    reassignedSessionCount += 1;
  }

  const stored = await store.listRecords(workspaceId, 'task_queue').catch(() => []);
  await store.setRecords(
    workspaceId,
    'task_queue',
    (Array.isArray(stored) ? stored : [])
      .filter((record) => normalizeTaskQueueId(record?.id || record?.queueId) !== taskQueueId)
  );
  return { queue, movedTaskCount, reassignedSessionCount };
}

async function executeTaskQueueMutation(runtime = {}, route = {}, input = {}, explicitAction = '') {
  const { store, sessionBindings } = runtime;
  const action = String(explicitAction || input.queueAction || '').trim().toLowerCase();
  if (!['rename', 'delete'].includes(action)) {
    throw new HttpError(400, 'Task queue mutation requires rename or delete.', { action }, 'TASK_QUEUE_ACTION_INVALID');
  }

  const taskQueueId = mutableTaskQueueId(input);
  const result = action === 'rename'
    ? { queue: await renameTaskQueue(store, sessionBindings, route.workspaceId, input), movedTaskCount: 0, reassignedSessionCount: 0 }
    : await deleteTaskQueue(store, sessionBindings, route.workspaceId, input);
  await store.emit(`task_queue.${action === 'rename' ? 'renamed' : 'deleted'}`, {
    workspaceId: route.workspaceId,
    taskQueueId,
    queue: result.queue,
    movedTaskCount: result.movedTaskCount,
    reassignedSessionCount: result.reassignedSessionCount,
    session: route.session,
    binding: route.binding
  });

  const state = await taskQueueState(store, sessionBindings, route.workspaceId);
  const routeQueueId = routeTaskQueueId(route);
  const preferredTaskQueueId = action === 'delete' && routeQueueId === taskQueueId
    ? MAIN_TASK_QUEUE_ID
    : action === 'rename'
      ? taskQueueId
      : routeQueueId;
  return {
    ok: true,
    workspaceId: route.workspaceId,
    action,
    queue: result.queue,
    ...(action === 'delete' ? { deletedTaskQueueId: taskQueueId } : {}),
    movedTaskCount: result.movedTaskCount,
    reassignedSessionCount: result.reassignedSessionCount,
    ...taskQueueMutationState(state, preferredTaskQueueId)
  };
}

function operatorReadOnlyPayload(route = {}) {
  if (!route.operatorReadOnly) return {};
  return {
    readOnly: true,
    operatorReadOnly: route.operatorReadOnly
  };
}

function activitySessionScope(route = {}) {
  const session = route.session && typeof route.session === 'object' ? route.session : {};
  const binding = route.binding && typeof route.binding === 'object' ? route.binding : {};
  const providerId = String(session.providerId || session.provider || binding.providerId || '').trim();
  const sessionKey = String(session.sessionKey || session.key || binding.sessionKey || '').trim();
  if (!providerId || !sessionKey) {
    throw new HttpError(400, 'Activity records require source session identity.', undefined, 'ACTIVITY_SESSION_REQUIRED');
  }
  return {
    providerId,
    sessionKey,
    sessionScopeKey: sha256(Buffer.from(`${providerId}\n${sessionKey}`)).slice(0, 16)
  };
}

function controllerPresenceRecordId(controllerId = '', providerId = '', sessionKey = '') {
  return `controller:${sha256(Buffer.from(`${controllerId}\n${providerId}\n${sessionKey}`)).slice(0, 32)}`;
}

function controllerPresenceAlive(record = {}, nowMs = Date.now()) {
  return Number(record.expiresAtMs || 0) > nowMs;
}

// Controller presence already has a short Gate-owned lease. While that live
// record says the provider is generating, the agent is generating — regardless
// of how long the reply has been streaming.
function controllerGenerating(record = {}) {
  return record?.generating === true;
}

function liveControllerForSession(records = [], session = {}, controllerId = '', nowMs = Date.now()) {
  const providerId = String(session.providerId || session.provider || '').trim();
  const sessionKey = String(session.sessionKey || session.key || '').trim();
  const wantedControllerId = String(controllerId || '').trim();
  if (!providerId || !sessionKey || !wantedControllerId) return null;

  return (Array.isArray(records) ? records : []).find((record) => (
    record.controllerId === wantedControllerId &&
    record.providerId === providerId &&
    record.sessionKey === sessionKey &&
    controllerPresenceAlive(record, nowMs)
  )) || null;
}

async function heartbeatSessionController(store, sessionBindings, body = {}) {
  const requestedSession = sourceSessionFromRequest(body);
  const binding = sessionBindings.resolve(requestedSession);
  const providerId = String(binding?.providerId || requestedSession.providerId || '').trim();
  const sessionKey = String(binding?.sessionKey || requestedSession.sessionKey || '').trim();
  const controllerId = String(body.controllerId || body.clientId || '').trim().slice(0, 200);
  if (!controllerId) {
    throw new HttpError(400, 'controllerId is required.', undefined, 'CONTROLLER_ID_REQUIRED');
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const ttlMs = Math.max(
    5_000,
    Math.min(Number(body.ttlMs || CONTROLLER_PRESENCE_DEFAULT_TTL_MS) || CONTROLLER_PRESENCE_DEFAULT_TTL_MS, CONTROLLER_PRESENCE_MAX_TTL_MS)
  );
  const existing = binding?.workspaceId
    ? await store.listRecords(binding.workspaceId, 'controller_presence')
    : [];
  const recordId = controllerPresenceRecordId(controllerId, providerId, sessionKey);
  const previous = existing.find((record) => record.id === recordId) || null;
  const observedGenerating = typeof body.generating === 'boolean' ? body.generating : null;
  const generating = observedGenerating === null ? previous?.generating === true : observedGenerating;
  const idleSinceMs = generating
    ? null
    : observedGenerating === false && previous?.generating === true
      ? nowMs
      : Number(previous?.idleSinceMs || 0) || nowMs;
  const controller = {
    id: recordId,
    controllerId,
    providerId,
    sessionKey,
    workspaceId: binding?.workspaceId || null,
    tabId: Number(body.tabId || 0) || null,
    generating,
    idleSinceMs,
    idleSince: idleSinceMs ? new Date(idleSinceMs).toISOString() : null,
    observedAtMs: nowMs,
    observedAt: now,
    activeUntilMs: nowMs + ttlMs,
    expiresAtMs: nowMs + ttlMs,
    updatedAtMs: nowMs,
    updatedAt: now
  };

  if (!binding?.workspaceId) {
    return {
      ok: true,
      active: true,
      passive: false,
      unbound: true,
      controller,
      controllers: [controller]
    };
  }

  const removeIds = existing
    .filter((record) => !controllerPresenceAlive(record, nowMs))
    .map((record) => record.id)
    .filter(Boolean);
  const previousRemainingMs = Number(previous?.expiresAtMs || 0) - nowMs;
  const observationUnchanged = Boolean(previous) &&
    Number(previous.tabId || 0) === Number(controller.tabId || 0) &&
    previous.generating === controller.generating;
  const mayReusePrevious = observationUnchanged &&
    removeIds.length === 0 &&
    previousRemainingMs > Math.max(5_000, Math.floor(ttlMs / 2));
  const records = mayReusePrevious
    ? existing
    : await store.patchRecords(binding.workspaceId, 'controller_presence', {
        upsert: [controller],
        removeIds
      });
  const storedController = mayReusePrevious ? previous : controller;
  const controllers = records.filter((record) => (
    record.providerId === providerId &&
    record.sessionKey === sessionKey &&
    controllerPresenceAlive(record, nowMs)
  ));

  return {
    ok: true,
    active: true,
    passive: false,
    workspaceId: binding.workspaceId,
    binding,
    controller: storedController,
    controllers
  };
}

function activityRecordIdForRoute(rawId, route = {}) {
  const scope = activitySessionScope(route);
  const id = String(rawId || '').trim();
  if (id.startsWith(`activity:${scope.sessionScopeKey}:`)) return id.slice(0, 240);
  const logicalId = id || `record-${Date.now().toString(36)}`;
  const shortId = logicalId.length <= 120
    ? logicalId
    : `${logicalId.slice(0, 96)}:${sha256(Buffer.from(logicalId)).slice(0, 16)}`;
  return `activity:${scope.sessionScopeKey}:${shortId}`.slice(0, 240);
}

function activityRecordsForRoute(records = [], route = {}) {
  const scope = activitySessionScope(route);
  return (Array.isArray(records) ? records : []).filter((record) => {
    return record?.sessionScopeKey === scope.sessionScopeKey || (
      record?.providerId === scope.providerId &&
      record?.sessionKey === scope.sessionKey
    );
  });
}

function stampActivityRecordsForRoute(records = [], route = {}) {
  const scope = activitySessionScope(route);
  return (Array.isArray(records) ? records : []).map((raw, index) => {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const logicalId = String(source.activityId || source.id || source.key || `record-${Date.now().toString(36)}-${index}`).trim();
    return {
      ...source,
      id: activityRecordIdForRoute(logicalId, route),
      activityId: source.activityId || source.id || source.key || logicalId,
      providerId: scope.providerId,
      sessionKey: scope.sessionKey,
      sessionScopeKey: scope.sessionScopeKey
    };
  });
}

function activityRemoveIdsForRoute(removeIds = [], route = {}) {
  const ids = (Array.isArray(removeIds) ? removeIds : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .slice(0, 500);
  return [...new Set(ids.flatMap((id) => [id, activityRecordIdForRoute(id, route)]))];
}

function activityPageLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ACTIVITY_PAGE_LIMIT;
  return Math.max(1, Math.min(Math.floor(parsed), MAX_ACTIVITY_PAGE_LIMIT));
}

function activityPageCursorEncode(cursor = null) {
  if (!cursor?.updatedAt || !cursor?.id) return null;
  return Buffer.from(JSON.stringify({
    v: 1,
    updatedAt: String(cursor.updatedAt),
    id: String(cursor.id)
  }), 'utf8').toString('base64url');
}

function activityPageCursorDecode(value = '') {
  const encoded = String(value || '').trim();
  if (!encoded) return null;
  if (encoded.length > 1024) {
    throw new HttpError(400, 'Activity cursor is too large.', undefined, 'ACTIVITY_CURSOR_INVALID');
  }

  try {
    const cursor = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const updatedAt = String(cursor?.updatedAt || '').trim();
    const id = String(cursor?.id || '').trim();
    if (cursor?.v !== 1 || !updatedAt || !id || !Number.isFinite(Date.parse(updatedAt))) {
      throw new Error('cursor shape is invalid');
    }
    return { updatedAt, id: id.slice(0, 240) };
  } catch {
    throw new HttpError(400, 'Activity cursor is invalid.', undefined, 'ACTIVITY_CURSOR_INVALID');
  }
}

// The Activity record no longer stores delivery state: the UI's "report: waiting"
// phase is joined from the canonical Delivery at the read boundary, so there is
// exactly one writer for that status.
async function withDeliveryStatus(store, workspaceId, records = []) {
  if (typeof store.getDelivery !== 'function') return records;
  return Promise.all(records.map(async (record) => {
    const deliveryId = String(record?.deliveryId || '').trim();
    if (!deliveryId) return { ...record, deliveryStatus: 'none' };
    const delivery = await store.getDelivery(workspaceId, deliveryId);
    return {
      ...record,
      deliveryStatus: delivery ? delivery.status : 'none',
      deliveryError: delivery?.error || null,
      deliveryCode: delivery?.code || null
    };
  }));
}

async function activityPageForRoute(store, route = {}, options = {}) {
  if (!store || typeof store.listRecordsPage !== 'function') {
    throw new HttpError(500, 'Store does not support bounded record pages.', undefined, 'RECORD_PAGE_STORE_MISSING');
  }

  const scope = activitySessionScope(route);
  const page = await store.listRecordsPage(route.workspaceId, 'activity', {
    sessionScopeKey: scope.sessionScopeKey,
    limit: activityPageLimit(options.limit),
    before: activityPageCursorDecode(options.cursor || options.before)
  });
  const activityRecords = await withDeliveryStatus(
    store,
    route.workspaceId,
    activityRecordsForRoute(page.items, route)
  );

  return {
    workspaceId: route.workspaceId,
    activityRecords,
    activityRecordCount: Number(page.total || 0),
    pageCount: activityRecords.length,
    limit: Number(page.limit || DEFAULT_ACTIVITY_PAGE_LIMIT),
    hasMore: page.hasMore === true,
    nextCursor: activityPageCursorEncode(page.nextBefore)
  };
}

function recordKindIsActivity(kind = '') {
  return String(kind || '').trim() === 'activity';
}

const V2_COMMAND_MARKER = 'ITERA_V2_COMMAND';
const LEGACY_COMMAND_END_MARKERS = Object.freeze({
  ITERA_TERMINAL_V1: 'END_ITERA_TERMINAL',
  ITERA_CONTEXT_REQUEST_V1: 'END_ITERA_CONTEXT_REQUEST',
  ITERA_EDIT_V1: 'END_ITERA_EDIT',
  ITERA_UPDATE_V1: 'END_ITERA_UPDATE',
  ITERA_TASKS_UPDATE_V1: 'END_ITERA_TASKS_UPDATE'
});
const LEGACY_COMMAND_MARKERS = new Set(Object.keys(LEGACY_COMMAND_END_MARKERS));

function protocolCommandMarker(rawText = '') {
  const firstLine = String(rawText || '').split(/\r?\n/, 1)[0] || '';
  const marker = firstLine.trim();
  if (marker === V2_COMMAND_MARKER || LEGACY_COMMAND_MARKERS.has(marker)) return marker;

  throw new HttpError(
    400,
    `Command rawText must start with ${V2_COMMAND_MARKER} or a recognized legacy marker.`,
    { marker: marker || null, supportedMarker: V2_COMMAND_MARKER },
    'V2_COMMAND_MARKER_REQUIRED'
  );
}

function v2CommandBlockMarker(rawText = '') {
  const marker = protocolCommandMarker(rawText);
  if (marker === V2_COMMAND_MARKER) return marker;

  throw new HttpError(
    400,
    `Legacy protocol marker ${marker} is not executable. Use ${V2_COMMAND_MARKER}.`,
    { marker, supportedMarker: V2_COMMAND_MARKER },
    'V2_COMMAND_LEGACY_FORMAT_UNSUPPORTED'
  );
}

function protocolCommandEndMarker(marker = '') {
  const normalizedMarker = String(marker || '').trim();
  if (normalizedMarker === V2_COMMAND_MARKER) return `END_${V2_COMMAND_MARKER}`;
  return LEGACY_COMMAND_END_MARKERS[normalizedMarker] || '';
}

function protocolInlineList(value = '', options = {}) {
  const text = String(value || '').trim();
  if (!text) return [];
  const separator = options.splitWhitespace === true ? /,\s*|\s+/ : /,\s*/;
  return text
    .split(separator)
    .map((item) => item.replace(/^[-*]\s*/, '').trim())
    .filter(Boolean);
}

function protocolCommandPayload(rawText = '', commandId = null) {
  const lines = String(rawText || '').trim().split(/\r?\n/);
  const marker = String(lines[0] || '').trim();
  const expectedEnd = protocolCommandEndMarker(marker);
  let bodyLines = lines.slice(1);
  if (expectedEnd && String(bodyLines[bodyLines.length - 1] || '').trim() === expectedEnd) {
    bodyLines = bodyLines.slice(0, -1);
  }
  const jsonText = bodyLines.join('\n').trim();
  if (!jsonText) return {};
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    throw new HttpError(
      400,
      'Could not parse command JSON: ' + error.message,
      { commandId: commandId || null, marker: marker || null },
      'V2_COMMAND_JSON_INVALID'
    );
  }
}

function v2CommandLogicalId(rawText = '', body = {}) {
  const explicitId = String(body.id || body.commandId || '').trim();
  if (explicitId) return explicitId.slice(0, 120);
  try {
    const payload = protocolCommandPayload(rawText);
    const payloadId = String(payload.id || payload.commandId || '').trim();
    if (payloadId) return payloadId.slice(0, 120);
  } catch {}
  return `raw:${sha256(Buffer.from(String(rawText || ''))).slice(0, 24)}`;
}

function assertV2CommandProvenance(source = {}, rawText = '', route = {}, marker = '') {
  const type = String(source.type || '').trim();
  const role = String(source.role || '').trim();
  const messageId = String(source.messageId || '').trim();
  const messageIndex = source.messageIndex;
  const codeIndex = source.codeIndex;
  const blockIndex = source.blockIndex;
  const offset = source.offset;
  const codeTextLength = source.codeTextLength;
  const tabId = source.tabId;
  const pageInstanceId = String(source.pageInstanceId || '').trim();
  const providerId = String(source.providerId || '').trim();
  const sessionKey = String(source.sessionKey || '').trim();
  const expectedProviderId = String(route.session?.providerId || '').trim();
  const expectedSessionKey = String(route.session?.sessionKey || '').trim();
  const text = String(rawText || '').trim();
  const endMarker = protocolCommandEndMarker(marker);
  const lines = text.split(/\r?\n/);
  const browserWholeBlock = (
    Number.isInteger(offset) && offset === 0 &&
    Number.isInteger(codeTextLength) && codeTextLength === text.length &&
    String(lines[0] || '').trim() === marker &&
    String(lines.at(-1) || '').trim() === endMarker
  );
  const manualWholeBlock = (
    String(lines[0] || '').trim() === marker &&
    String(lines.at(-1) || '').trim() === endMarker
  );
  const browserProvenance = (
    type === 'assistant-code-block' &&
    role === 'assistant' &&
    Boolean(messageId) &&
    Number.isInteger(messageIndex) && messageIndex >= 0 &&
    Number.isInteger(codeIndex) && codeIndex >= 0 &&
    Number.isInteger(blockIndex) && blockIndex === 0 &&
    Number.isInteger(tabId) && tabId > 0 &&
    browserWholeBlock
  );
  const manualProvenance = (
    type === 'manual-import' &&
    role === 'assistant' &&
    Boolean(messageId) &&
    manualWholeBlock
  );
  const wholeBlock = browserProvenance ? browserWholeBlock : manualWholeBlock;

  if (
    (!browserProvenance && !manualProvenance) ||
    !providerId || providerId !== expectedProviderId ||
    !sessionKey || sessionKey !== expectedSessionKey
  ) {
    throw new HttpError(
      400,
      'Command ingest requires either one complete top-level assistant code block from the exact browser session or one explicit manual import from that exact session.',
      {
        type: type || null,
        role: role || null,
        messageId: messageId || null,
        messageIndex: Number.isInteger(messageIndex) ? messageIndex : null,
        codeIndex: Number.isInteger(codeIndex) ? codeIndex : null,
        blockIndex: Number.isInteger(blockIndex) ? blockIndex : null,
        offset: Number.isInteger(offset) ? offset : null,
        codeTextLength: Number.isInteger(codeTextLength) ? codeTextLength : null,
        rawTextLength: text.length,
        tabId: Number.isInteger(tabId) ? tabId : null,
        providerId: providerId || null,
        sessionKey: sessionKey || null,
        expectedProviderId: expectedProviderId || null,
        expectedSessionKey: expectedSessionKey || null,
        marker: marker || null,
        endMarker: endMarker || null,
        wholeBlock,
        browserProvenance,
        manualProvenance
      },
      'V2_COMMAND_PROVENANCE_REQUIRED'
    );
  }

  return {
    ...source,
    type,
    role,
    messageId: messageId.slice(0, 240),
    ...(browserProvenance ? {
      messageIndex,
      codeIndex,
      blockIndex,
      offset,
      codeTextLength,
      tabId,
      ...(pageInstanceId ? { pageInstanceId: pageInstanceId.slice(0, 120) } : {})
    } : {
      messageIndex: null,
      codeIndex: null,
      blockIndex: 0,
      offset: 0,
      codeTextLength: text.length,
      tabId: null
    }),
    providerId,
    sessionKey
  };
}

function v2CommandActivityRecord(body = {}, route = {}) {
  const rawText = String(body.rawText || body.raw || '').trim();
  if (!rawText) throw new HttpError(400, 'rawText is required.', undefined, 'V2_COMMAND_RAW_TEXT_REQUIRED');
  if (rawText.length > 512 * 1024) throw new HttpError(413, 'V2 command rawText exceeds 512 KB.', undefined, 'V2_COMMAND_TOO_LARGE');

  const marker = protocolCommandMarker(rawText);
  const logicalId = v2CommandLogicalId(rawText, body);
  const rawHash = sha256(Buffer.from(rawText));
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const rawSource = body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {};
  const source = assertV2CommandProvenance(rawSource, rawText, route, marker);

  return {
    id: `v2-command:${logicalId}`,
    activityType: 'v2-command',
    protocol: 'ITERA_V2',
    marker,
    commandId: logicalId,
    title: `${marker} ${logicalId}`.slice(0, 240),
    executionStatus: 'queued',
    status: 'queued',
    rawText,
    rawHash,
    source,
    session: route.session,
    binding: route.binding,
    workspaceId: route.workspaceId,
    createdAt: now,
    createdAtMs: nowMs,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [{ at: now, atMs: nowMs, status: 'queued', stage: 'ingested' }]
  };
}

function v2CommandSourceClaimRecord(activityRecord = {}, route = {}) {
  const source = activityRecord?.source && typeof activityRecord.source === 'object'
    ? activityRecord.source
    : {};
  const pageInstanceId = String(source.pageInstanceId || '').trim();
  if (source.type !== 'assistant-code-block' || !pageInstanceId) return null;

  const sourceIdentity = [
    source.providerId,
    source.tabId,
    pageInstanceId,
    source.messageId,
    source.codeIndex,
    source.blockIndex,
    activityRecord.rawHash
  ].map((value) => String(value ?? '')).join('\n');
  const sourceKey = sha256(Buffer.from(sourceIdentity));
  const scope = activitySessionScope(route);
  const now = new Date().toISOString();

  return {
    id: `assistant-code-block:${sourceKey}`,
    sourceKey,
    sourceType: source.type,
    rawHash: activityRecord.rawHash,
    commandId: activityRecord.commandId,
    ownerWorkspaceId: route.workspaceId,
    ownerProviderId: scope.providerId,
    ownerSessionKey: scope.sessionKey,
    ownerSessionScopeKey: scope.sessionScopeKey,
    source: {
      providerId: source.providerId,
      tabId: source.tabId,
      pageInstanceId,
      messageId: source.messageId,
      codeIndex: source.codeIndex,
      blockIndex: source.blockIndex
    },
    createdAt: now,
    updatedAt: now
  };
}

async function claimV2CommandSource(store, route = {}, activityRecord = {}) {
  const claim = v2CommandSourceClaimRecord(activityRecord, route);
  if (!claim) return { claimed: true, enforced: false, inserted: false };

  const result = await store.insertRecordIfAbsent(
    GATE_CONTROL_WORKSPACE_ID,
    'command_source_claim',
    claim
  );
  if (result?.inserted === true) {
    return { claimed: true, enforced: true, inserted: true };
  }

  const winner = result?.record || {};
  const sameOwner = (
    winner.ownerWorkspaceId === claim.ownerWorkspaceId &&
    winner.ownerProviderId === claim.ownerProviderId &&
    winner.ownerSessionKey === claim.ownerSessionKey &&
    winner.ownerSessionScopeKey === claim.ownerSessionScopeKey
  );
  const sameRawHash = winner.rawHash === claim.rawHash;
  return {
    claimed: sameOwner && sameRawHash,
    enforced: true,
    inserted: false,
    duplicate: true,
    sameOwner,
    sameRawHash
  };
}

function websocketAuthorizationHeader(request = {}, url = null) {
  const header = String(request.headers?.authorization || '').trim();
  if (header) return header;
  const token = String(url?.searchParams?.get('token') || '').trim();
  return token ? `Bearer ${token}` : '';
}

async function activityStreamSnapshot(store, route = {}) {
  const [eventsPage, activityPage] = await Promise.all([
    store.eventsAfter(0, { workspaceId: route.workspaceId, limit: 20 }),
    activityPageForRoute(store, route, { limit: DEFAULT_ACTIVITY_PAGE_LIMIT })
  ]);
  return {
    type: 'activity.snapshot',
    ...activityPage,
    events: (eventsPage.events || []).filter((event) => event.type !== 'records.activity.patch'),
    lastEventId: eventsPage.lastEventId || 0
  };
}

function v2UserMessageActivityRecord(body = {}, route = {}, files = []) {
  const messageId = String(body.id || body.messageId || `user-note-${Date.now().toString(36)}`).trim().slice(0, 120);
  const text = String(body.text || body.message || '').trim();
  const attachments = Array.isArray(files) ? files : [];
  if (!text && !attachments.length) {
    throw new HttpError(400, 'User message requires text or at least one file.', undefined, 'V2_USER_MESSAGE_EMPTY');
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const messageType = String(body.messageType || '').trim() === 'project-system-prompt'
    ? 'project-system-prompt'
    : 'sidepanel-user-message';
  const projectPrompt = messageType === 'project-system-prompt';
  const start = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const end = ['END', 'ITERA', 'USER', 'NOTE'].join('_');
  const visibleText = text || `Attached ${attachments.length} file${attachments.length === 1 ? '' : 's'}.`;
  const deliveryText = projectPrompt ? text : [start, `id: ${messageId}`, visibleText, end].join('\n');
  const firstPromptLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const confirmNeedles = projectPrompt
    ? [firstPromptLine.slice(0, 160)].filter(Boolean)
    : [`id: ${messageId}`, end];

  return {
    id: `v2-user-message:${messageId}`,
    activityType: 'v2-user-message',
    protocol: 'ITERA_V2',
    marker: start,
    commandId: messageId,
    title: visibleText.slice(0, 240),
    executionStatus: 'done',
    status: 'done',
    source: {
      type: messageType,
      messageId,
      // The claim path resolves /skill mentions from this exact text.
      text,
      fileNames: attachments.map((file) => file.fileName || file.name).filter(Boolean)
    },
    session: route.session,
    binding: route.binding,
    workspaceId: route.workspaceId,
    createdAt: now,
    createdAtMs: nowMs,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [
      { at: now, atMs: nowMs, status: 'done', stage: 'user-message.saved' },
      { at: now, atMs: nowMs, status: 'pending', stage: 'delivery.pending' }
    ]
  };
}

async function enqueueV2UserMessage(runtime, route = {}, body = {}) {
  const messageId = String(body.id || body.messageId || `user-note-${Date.now().toString(36)}`).trim().slice(0, 120);
  const files = await saveUserMessageAttachments(runtime.store.dataDir, messageId, body.files);
  const activityRecord = v2UserMessageActivityRecord({ ...body, id: messageId }, route, files);
  const projectPrompt = String(body.messageType || '').trim() === 'project-system-prompt';
  const noteStart = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const noteEnd = ['END', 'ITERA', 'USER', 'NOTE'].join('_');
  const messageText = String(body.text || body.message || '').trim();
  const visibleText = messageText || `Attached ${files.length} file${files.length === 1 ? '' : 's'}.`;
  const deliveryText = projectPrompt ? messageText : [noteStart, `id: ${messageId}`, visibleText, noteEnd].join('\n');
  const firstPromptLine = messageText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const saved = await saveV2ActivityWithDelivery(
    runtime.store,
    route,
    activityRecord,
    {
      text: deliveryText,
      files,
      confirmNeedles: projectPrompt
        ? [firstPromptLine.slice(0, 160)].filter(Boolean)
        : [`id: ${messageId}`, noteEnd]
    }
  );
  const activity = saved.activity;
  const delivery = saved.payload;

  await runtime.store.emit('activity.v2.user-message.queued', {
    workspaceId: route.workspaceId,
    activityId: activity.id,
    deliveryId: delivery?.deliveryId || null,
    messageId,
    fileCount: files.length,
    session: route.session,
    binding: route.binding
  });

  return {
    ok: true,
    workspaceId: route.workspaceId,
    messageId,
    activityId: activity.id,
    deliveryId: delivery?.deliveryId || null,
    activity,
    delivery
  };
}

function v2DeliveryRecordTime(record = {}) {
  return Number(record.updatedAtMs || record.updatedAt || record.createdAtMs || record.createdAt || 0) || 0;
}

function v2ProjectStateHasActiveTasks(projectState = {}) {
  return ['currentTasks', 'backgroundTasks'].some((field) => (
    Array.isArray(projectState?.[field]) && projectState[field].length > 0
  ));
}

function appendProjectSkillContext(text = '', skillContextText = '') {
  const source = String(text || '').trim();
  const context = String(skillContextText || '').trim();
  if (!source || !context) return source;

  for (const marker of [
    'END_ITERA_THREAD_MESSAGE',
    'END_ITERA_USER_NOTE',
    'END_ITERA_PROJECT_REMINDER'
  ]) {
    if (!source.endsWith(marker)) continue;
    return `${source.slice(0, -marker.length).trimEnd()}\n\n${context}\n${marker}`;
  }
  throw new HttpError(
    500,
    'Project skill context requires a supported delivery envelope.',
    undefined,
    'PROJECT_SKILL_DELIVERY_MARKER_MISSING'
  );
}

function currentTaskSkillValues(projectState = {}) {
  return (Array.isArray(projectState.currentTasks) ? projectState.currentTasks : [])
    .flatMap((task) => Array.isArray(task?.skillIds) ? task.skillIds : [])
    .map((id) => `/${id}`);
}

async function projectGuidanceFiles(runtime = {}, workspace = {}) {
  const snapshotFiles = await createWebContainerGateSnapshotFilesPort({
    workspace,
    store: runtime.store
  });
  return snapshotFiles || createWorkspaceFilesPort({
    workspace,
    runnerClient: runtime.runnerClient,
    store: runtime.store
  });
}

async function projectGuidanceSnapshot(runtime = {}, route = {}) {
  const workspace = runtime.workspaceRegistry.get(route.workspaceId);
  const files = await projectGuidanceFiles(runtime, workspace);
  const agentsFile = await files.read('AGENTS.md');
  const skills = await readProjectSkills(workspace, { files });

  return {
    ok: true,
    workspaceId: route.workspaceId,
    agents: {
      path: 'AGENTS.md',
      exists: agentsFile?.exists === true,
      content: agentsFile?.exists === true ? String(agentsFile.content || '') : '',
      hash: agentsFile?.exists === true
        ? agentsFile.hash || sha256(String(agentsFile.content || ''))
        : null,
      bytes: agentsFile?.exists === true ? Number(agentsFile.bytes || 0) || 0 : 0
    },
    skills: skills.map(({ id, description, content, filePath, hash, bytes }) => ({
      id,
      description,
      content,
      path: filePath,
      hash,
      bytes
    }))
  };
}

async function mutateProjectGuidance(runtime = {}, route = {}, body = {}) {
  const kind = String(body.kind || body.type || '').trim().toLowerCase();
  const action = String(body.action || 'save').trim().toLowerCase();
  if (!['agents', 'skill'].includes(kind)) {
    throw new HttpError(400, 'Guidance kind must be agents or skill.', undefined, 'PROJECT_GUIDANCE_KIND_INVALID');
  }
  if (!['save', 'delete'].includes(action)) {
    throw new HttpError(400, 'Guidance action must be save or delete.', undefined, 'PROJECT_GUIDANCE_ACTION_INVALID');
  }
  if (kind === 'agents' && action === 'delete') {
    throw new HttpError(422, 'AGENTS.md cannot be deleted.', undefined, 'PROJECT_GUIDANCE_AGENTS_DELETE_UNSUPPORTED');
  }

  const skillId = kind === 'skill' ? String(body.skillId || body.id || '').trim() : '';
  const filePath = kind === 'agents' ? 'AGENTS.md' : projectSkillPath(skillId);
  const project = runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID);
  const projectId = project.id;
  const current = await runtime.engine.readDiskState(project, filePath);
  const baseHash = String(body.baseHash || body.baseSha256 || '').trim() || null;

  if (action === 'delete' && current.exists !== true) {
    throw new HttpError(
      404,
      `Project guidance file does not exist: ${filePath}`,
      { path: filePath },
      'PROJECT_GUIDANCE_NOT_FOUND'
    );
  }
  if (current.exists === true && !baseHash) {
    throw new HttpError(
      409,
      `Current file hash is required before editing ${filePath}.`,
      { path: filePath, actual: current.hash || null },
      'PROJECT_GUIDANCE_BASE_HASH_REQUIRED'
    );
  }
  if (current.exists === true && baseHash !== current.hash) {
    throw new HttpError(
      409,
      `Project guidance changed before save: ${filePath}`,
      { path: filePath, expected: baseHash, actual: current.hash || null },
      'PROJECT_GUIDANCE_BASE_HASH_MISMATCH'
    );
  }

  const content = action === 'save' ? String(body.content ?? '') : '';
  if (kind === 'skill' && action === 'save') projectSkillRecord(skillId, content);

  if (action === 'save' && current.exists === true && String(current.content || '') === content) {
    return {
      ok: true,
      workspaceId: route.workspaceId,
      applied: false,
      noOp: true,
      guidance: await projectGuidanceSnapshot(runtime, route)
    };
  }

  const payloadId = String(body.mutationId || body.payloadId || '').trim()
    || `${Date.now()}-project-guidance-${kind}`;
  const result = await executeUpdateMutation(runtime, route, {
    changePackage: {
      schema: 'itera.change.v1',
      payloadId,
      summary: action === 'delete'
        ? `Delete project skill ${skillId}`
        : kind === 'agents'
          ? 'Update AGENTS.md'
          : `Update project skill ${skillId}`,
      changes: [{
        path: filePath,
        mode: action === 'delete' ? 'delete' : current.exists === true ? 'replace' : 'create',
        ...(action === 'save' ? { content } : {}),
        ...(current.exists === true ? { expectedBaseSha256: current.hash } : {})
      }]
    },
    source: {
      guidance: { kind, action, path: filePath, skillId: skillId || null }
    }
  }, {
    sourceType: 'project-guidance-editor',
    refreshRuntime: false
  });

  return {
    ...result,
    guidance: await projectGuidanceSnapshot(runtime, route)
  };
}

async function v2ProjectSkillContextForClaim(runtime = {}, route = {}, record = {}, projectState = {}) {
  if (record.activityType === 'v2-user-message' && record.source?.type === 'project-system-prompt') {
    return { ids: [], text: '', items: [], placement: null };
  }

  let values = [];
  let placement = 'reminder';
  if (record.activityType === 'thread-message') {
    const messageId = String(record.source?.threadMessageId || '').trim();
    const message = messageId ? await runtime.store.getThreadMessage(route.workspaceId, messageId) : null;
    if (!message) {
      throw new HttpError(
        404,
        'Thread message for project skill expansion was not found.',
        { messageId: messageId || null },
        'THREAD_MESSAGE_NOT_FOUND'
      );
    }
    values = [message.text];
    placement = 'delivery';
  } else if (record.activityType === 'v2-user-message' && record.source?.type === 'sidepanel-user-message') {
    values = [record.source?.text, ...currentTaskSkillValues(projectState)];
    placement = 'delivery';
  } else if (record.activityType === 'project-idle-reminder') {
    values = currentTaskSkillValues(projectState);
    placement = 'delivery';
  } else {
    values = currentTaskSkillValues(projectState);
  }

  const ids = projectSkillMentionIds(values);
  if (!ids.length) return { ids: [], text: '', items: [], placement: null };
  const workspace = runtime.workspaceRegistry.get(route.workspaceId);
  const files = await projectGuidanceFiles(runtime, workspace);
  const context = await resolveProjectSkillContext(
    workspace,
    ids.map((id) => `/${id}`),
    { files }
  );
  return { ...context, placement };
}

// Раньше выходил пустым, когда у проекта нет активных задач, — и агент вместе с
// digest'ом терял строку-меню и список активных команд, то есть напоминание о
// том, что команды вообще существуют, не приходило ровно в тот момент, когда
// агент свободен. Пустой project-state убирает только digest (это делает сам
// projectReminderText), а не весь reminder.
function v2ProjectReminderForClaim(_records = [], projectState = {}, previousClaims = 0, lastProcessedCommand = null, activeCommands = []) {
  const claimedCount = Math.max(0, Number(previousClaims) || 0);
  const ordinal = claimedCount + 1;
  // Каденс «полный/урезанный» объявлен в prompt-registry (TRIGGERS: command-report).
  const periodic = reminderPeriodicForOrdinal(ordinal);
  const text = projectReminderText(projectState, periodic
    ? { lastProcessedCommand, activeCommands }
    : { includeInstruction: false, includeBackgroundTasks: false, lastProcessedCommand, activeCommands });
  return { text: text || null, ordinal, periodic };
}

function v2RecordUpdatedAtMs(record = {}) {
  const numeric = Number(record.updatedAtMs || record.createdAtMs || 0) || 0;
  if (numeric) return numeric;
  return Date.parse(String(record.updatedAt || record.createdAt || '')) || 0;
}

function v2IdleReminderThresholdMs(runtime = {}) {
  return Math.max(
    1_000,
    Math.min(Number(runtime.idleReminderMs ?? AGENT_IDLE_REMINDER_DEFAULT_MS) || AGENT_IDLE_REMINDER_DEFAULT_MS, 10 * 60_000)
  );
}

function v2IdleReminderActivityRecord(route = {}, projectState = {}, idleEpochMs = 0, thresholdMs = 0, nowMs = Date.now(), reminderCount = 0, lastProcessedCommand = null) {
  const ordinal = Math.max(0, Math.floor(Number(reminderCount) || 0));
  if (ordinal >= AGENT_IDLE_REMINDER_LIMIT) return null;

  const baseEpoch = Math.max(1, Math.floor(Number(idleEpochMs) || nowMs));
  const idleForMs = Math.max(0, nowMs - baseEpoch);
  let elapsed = 0;
  let interval = Math.max(Number(thresholdMs) || 0, AGENT_IDLE_RENUDGE_MIN_MS);
  for (let index = 0; index < ordinal; index += 1) {
    elapsed += interval;
    interval = Math.min(interval * 2, AGENT_IDLE_RENUDGE_MAX_MS);
  }
  if (ordinal > 0 && idleForMs < elapsed) return null;

  const epoch = baseEpoch + elapsed;
  const reminderId = `project-idle-reminder:${epoch}`;
  const text = projectReminderText(projectState, {
    id: reminderId,
    lastProcessedCommand,
    showBlockHint: ordinal >= 1
  });
  if (!text) return null;
  const now = new Date(nowMs).toISOString();
  const marker = 'ITERA_PROJECT_REMINDER_V1';
  const endMarker = 'END_ITERA_PROJECT_REMINDER';
  const confirmNeedles = [`id: ${reminderId}`, endMarker];
  return {
    id: reminderId,
    activityType: 'project-idle-reminder',
    protocol: 'ITERA_V2',
    marker,
    commandId: null,
    title: 'Project reminder',
    executionStatus: 'done',
    status: 'done',
    source: {
      type: 'gate-idle-reminder',
      idleEpochMs: epoch,
      idleBaseEpochMs: baseEpoch,
      idleAfterMs: thresholdMs,
      reminderOrdinal: ordinal + 1
    },
    session: route.session,
    binding: route.binding,
    workspaceId: route.workspaceId,
    createdAt: now,
    createdAtMs: nowMs,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [{ at: now, atMs: nowMs, status: 'pending', stage: 'idle-reminder.queued' }]
  };
}

async function v2IdleEpochSnapshot(runtime, route = {}, controllers = [], records = [], activitySummary = null) {
  const store = runtime.store;
  const liveControllers = Array.isArray(controllers) ? controllers : [];
  const sessionRecords = Array.isArray(records) ? records : [];
  const summary = activitySummary && typeof activitySummary === 'object' ? activitySummary : null;
  const projectRecords = await Promise.all(
    ['task', 'idea', 'project_context', 'runtime_operation'].map((kind) => store.listRecords(route.workspaceId, kind).catch(() => []))
  );
  const runtimeOperations = projectRecords[3] || [];
  // Controller presence is deliberately not part of the epoch. idleSinceMs is
  // re-stamped on every generating -> idle transition, and delivering a reminder
  // causes exactly that transition: the agent starts replying and stops. Feeding
  // it in here made the epoch advance on every reminder, so each nudge looked
  // like the first one of a brand-new idle episode and AGENT_IDLE_REMINDER_LIMIT
  // could never be reached. Whether the agent is alive and whether it is busy
  // right now are separate questions, answered by the controller-missing and
  // agent-generating checks below.
  const latestActivityMs = summary
    ? Number(summary.latestActivityMs || 0) || 0
    : sessionRecords
        .filter((record) => record.activityType !== 'project-idle-reminder')
        .reduce((latest, record) => Math.max(latest, v2RecordUpdatedAtMs(record)), 0);
  const latestProjectRecordMs = projectRecords
    .flat()
    .reduce((latest, record) => Math.max(latest, v2RecordUpdatedAtMs(record)), 0);

  return {
    liveControllers,
    sessionRecords,
    projectRecords,
    runtimeOperations,
    activitySummary: summary,
    idleEpochMs: Math.max(
      latestActivityMs,
      latestProjectRecordMs,
      Date.parse(String(route.binding?.updatedAt || '')) || 0
    ),
    thresholdMs: v2IdleReminderThresholdMs(runtime)
  };
}

async function supersedeStaleV2IdleReminders(runtime, route = {}, controllers = [], records = [], activitySummary = null) {
  const snapshot = await v2IdleEpochSnapshot(runtime, route, controllers, records, activitySummary);
  const scopeKey = activitySessionScope(route).sessionScopeKey;
  const pendingDeliveries = await runtime.store.listDeliveriesByStatus(
    route.workspaceId,
    scopeKey,
    ['pending']
  );
  const staleDeliveries = pendingDeliveries
    .map((delivery) => {
      const match = String(delivery.activityId || '').match(/project-idle-reminder:(\d+)$/);
      return match
        ? { delivery, idleEpochMs: Number(match[1]) || 0 }
        : null;
    })
    .filter((entry) => entry && entry.idleEpochMs < snapshot.idleEpochMs);
  const superseded = [];

  for (const entry of staleDeliveries) {
    const current = entry.delivery;
    const saved = await runtime.store.updateDelivery(
      route.workspaceId,
      current.id,
      'pending',
      deliveryWithStatus(current, 'failed', {
        error: 'Idle reminder was superseded by newer session or project activity.'
      })
    );
    if (!saved) continue;

    superseded.push(saved);
    await runtime.store.emit('activity.v2.project-reminder.superseded', {
      workspaceId: route.workspaceId,
      activityId: current.activityId,
      deliveryId: saved.id,
      idleEpochMs: entry.idleEpochMs,
      supersededByEpochMs: snapshot.idleEpochMs,
      session: route.session,
      binding: route.binding
    });
  }

  return { snapshot, superseded };
}

async function maybeQueueV2IdleReminder(runtime, route = {}, controllers = [], records = [], nowMs = Date.now(), activitySummary = null) {
  const store = runtime.store;
  const snapshot = await v2IdleEpochSnapshot(runtime, route, controllers, records, activitySummary);
  const {
    liveControllers,
    sessionRecords,
    runtimeOperations,
    activitySummary: summary,
    idleEpochMs,
    thresholdMs
  } = snapshot;
  const scopeKey = activitySessionScope(route).sessionScopeKey;
  const activeDeliveries = await store.listDeliveriesByStatus(
    route.workspaceId,
    scopeKey,
    ['pending', 'sending', 'blocked']
  );
  const activityById = new Map(sessionRecords.map((record) => [record.id, record]));
  const existingPendingDelivery = activeDeliveries.find((delivery) => (
    delivery.status === 'pending' &&
    activityById.get(delivery.activityId)?.activityType === 'project-idle-reminder'
  )) || null;
  if (existingPendingDelivery) {
    return {
      queued: false,
      activity: activityById.get(existingPendingDelivery.activityId) || null,
      reason: 'already-pending'
    };
  }

  if (!liveControllers.length) return { queued: false, activity: null, reason: 'controller-missing' };
  if (liveControllers.some((controller) => controllerGenerating(controller, nowMs))) {
    return { queued: false, activity: null, reason: 'agent-generating' };
  }
  if (summary
    ? Number(summary.activeExecutionCount || 0) > 0
    : sessionRecords.some((record) => (
        record.activityType !== 'project-idle-reminder' &&
        ['queued', 'running'].includes(String(record.executionStatus || ''))
      ))) {
    return { queued: false, activity: null, reason: 'execution-active' };
  }
  const nonReminderDeliveries = activeDeliveries.filter((delivery) => (
    activityById.get(delivery.activityId)?.activityType !== 'project-idle-reminder'
  ));
  if (nonReminderDeliveries.some((delivery) => delivery.status === 'blocked')) {
    return { queued: false, activity: null, reason: 'delivery-blocked' };
  }
  if (nonReminderDeliveries.some((delivery) => delivery.status === 'pending')) {
    return { queued: false, activity: null, reason: 'delivery-pending' };
  }
  if (nonReminderDeliveries.some((delivery) => (
    delivery.status === 'sending' && Number(delivery.claimUntilMs || 0) > nowMs
  ))) {
    return { queued: false, activity: null, reason: 'delivery-sending' };
  }
  if (runtimeOperations.some((record) => (
    ['queued', 'claimed', 'running'].includes(String(record.status || record.state || '').trim().toLowerCase())
  ))) {
    return { queued: false, activity: null, reason: 'runtime-active' };
  }
  if (!idleEpochMs || nowMs - idleEpochMs < thresholdMs) {
    return { queued: false, activity: null, reason: 'idle-threshold', idleEpochMs, thresholdMs };
  }

  const projectState = await loadProjectState(store, route.workspaceId, { taskQueueId: routeTaskQueueId(route) });
  if (!v2ProjectStateHasActiveTasks(projectState)) {
    return { queued: false, activity: null, reason: 'task-queue-empty' };
  }
  const materializedReminderIds = new Set(
    await store.listProjectIdleReminderIds(
      route.workspaceId,
      activitySessionScope(route).sessionScopeKey
    )
  );
  let record = null;
  let activityRecord = null;
  let deliveryInput = null;
  let reminderCount = 0;
  for (; reminderCount < AGENT_IDLE_REMINDER_LIMIT; reminderCount += 1) {
    const candidate = v2IdleReminderActivityRecord(
      route,
      projectState,
      idleEpochMs,
      thresholdMs,
      nowMs,
      reminderCount,
      summary?.lastProcessedCommand || null
    );
    if (!candidate) {
      return { queued: false, activity: null, reason: 'reminder-backoff', idleEpochMs, reminderCount };
    }

    const [stampedCandidate] = stampActivityRecordsForRoute([candidate], route);
    if (materializedReminderIds.has(stampedCandidate.id)) continue;

    record = candidate;
    activityRecord = stampedCandidate;
    const reminderOrdinal = Math.max(0, Number(candidate.source?.reminderOrdinal || 1) - 1);
    const reminderText = projectReminderText(projectState, {
      id: candidate.id,
      lastProcessedCommand: summary?.lastProcessedCommand || null,
      showBlockHint: reminderOrdinal >= 1
    });
    deliveryInput = {
      text: reminderText,
      files: [],
      confirmNeedles: [`id: ${candidate.id}`, 'END_ITERA_PROJECT_REMINDER']
    };
    break;
  }
  if (!activityRecord) {
    return {
      queued: false,
      activity: null,
      reason: 'reminder-limit',
      idleEpochMs,
      reminderCount: AGENT_IDLE_REMINDER_LIMIT
    };
  }
  const existingDelivery = await store.getDelivery(route.workspaceId, deliveryInput.deliveryId);
  if (existingDelivery) {
    return {
      queued: false,
      activity: compactActivityRecord({ ...activityRecord, deliveryId: existingDelivery.id }),
      reason: 'already-materialized'
    };
  }
  const saved = await saveV2ActivityWithDelivery(store, route, activityRecord, deliveryInput);
  const activity = saved.activity;
  const delivery = saved.delivery;

  await store.emit('activity.v2.record.saved', v2ActivityAuditPayload(activity, route));
  await store.emit('activity.v2.project-reminder.queued', {
    workspaceId: route.workspaceId,
    activityId: activity.id,
    deliveryId: delivery.id,
    idleEpochMs,
    idleAfterMs: thresholdMs,
    session: route.session,
    binding: route.binding
  });
  await tracePromptDelivery(store, {
    workspaceId: route.workspaceId,
    sessionKey: route.session?.sessionKey || null,
    trigger: 'agent-idle',
    pack: 'reminder',
    text: saved.body.text,
    status: 'queued',
    detail: {
      activityId: activity.id,
      deliveryId: delivery.id,
      idleEpochMs,
      idleAfterMs: thresholdMs
    }
  });
  return { queued: true, activity, reason: 'idle' };
}

// Трейс доставок промптов: best-effort запись в prompt_deliveries —
// сбой трейса не должен ломать основной поток доставки.
async function tracePromptDelivery(store, entry) {
  try {
    await store.recordPromptDelivery(entry);
  } catch (error) {
    console.warn('[prompt-trace] failed to record delivery:', error?.message || error);
  }
}

function promptDeliveryFromRenderedPack(rendered = {}, { sessionKey = null, trigger, status = 'rendered', detail = null, agentsMdHash = null } = {}) {
  const blocks = (Array.isArray(rendered.blocks) ? rendered.blocks : []).map((block) => ({ id: block.id, chars: block.chars }));
  // Хэш AGENTS.md пишем только когда пакет реально несёт этот блок:
  // по нему проверка agents-md-changed решает «что сессия видела последним».
  const carriesAgentsMd = agentsMdHash && blocks.some((block) => block.id === 'agents_md' && block.chars > 0);
  const fullDetail = carriesAgentsMd ? { ...(detail || {}), agentsMdHash } : detail;
  return {
    workspaceId: rendered.workspaceId,
    sessionKey,
    trigger,
    pack: rendered.pack,
    blocks,
    chars: rendered.chars,
    budgetChars: rendered.budgetChars ?? null,
    overBudget: rendered.overBudget === true,
    text: rendered.text || '',
    contractVersion: rendered.contractVersion || null,
    status,
    detail: fullDetail
  };
}

// Триггеры agents-md-changed и contract-version-changed: проверяются при
// каждом claim доставки отчёта (см. TRIGGERS в prompt-registry). Возвращает
// Падение превью уже лежит в runtime-записи (observed.state=failed + logs) —
// producer'а заводить не нужно. Рендерим его в текст для агента.
function previewFailureText(observed = {}) {
  const logs = Array.isArray(observed.logs) ? observed.logs : [];
  const csi = new RegExp(String.fromCharCode(27) + '?[[][0-9;?]*[A-Za-z]', 'g');
  const ctrl = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']', 'g');
  const tail = logs
    .map((entry) => String((entry && entry.text) || '').replace(csi, '').replace(ctrl, ' ').replace(/ +/g, ' ').trim())
    .filter((text) => text.length > 1)
    .slice(-20);
  const error = String(observed.error || '').trim();
  if (!error && !tail.length) return null;

  const marker = 'ITERA_PREVIEW_FAILED_V1';
  return [
    marker,
    'Превью не поднялось после последнего применения — рестарт вышел до готовности.',
    error ? ('Итог: ' + error) : null,
    tail.length ? 'Хвост лога превью:' : null,
    ...tail.map((text) => '  ' + text),
    'Почини так, чтобы превью снова стартовало, затем продолжай.',
    'END_ITERA_PREVIEW_FAILED'
  ].filter((line) => line !== null).join('\n');
}

// Одно delivery-правило: open-падение превью (observed=failed) с generation
// новее уже доставленного этой сессии → дошить как error-пакет. Дедуп берём
// из самого трейса доставки (previewFailedGeneration), без отдельного маркера.
async function previewFailureRefresher({ store, workspaceId, sessionKey }) {
  const records = await store.listRecords(workspaceId, 'runtime');
  const runtime = (Array.isArray(records) ? records : []).find((record) => String(record?.id || '') === 'runtime');
  const observed = runtime?.observed;
  if (!observed || String(observed.state || '').trim().toLowerCase() !== 'failed') return null;

  const generation = Number(observed.generation || 0) || 0;
  if (!generation) return null;

  const lastDelivered = Number(await store.latestPromptDeliveryDetail(workspaceId, sessionKey, 'previewFailedGeneration') || 0) || 0;
  if (lastDelivered >= generation) return null;

  const text = previewFailureText(observed);
  if (!text) return null;

  return {
    text,
    entry: {
      workspaceId,
      sessionKey,
      trigger: 'preview-failed',
      pack: 'error',
      text,
      status: 'attached',
      detail: { previewFailedGeneration: generation }
    }
  };
}

// тексты, которые дошиваются к projectReminder, + записи для трейса.
async function promptRefreshersForClaim({
  store,
  workspaceRegistry,
  runnerClient,
  workspaceId,
  sessionKey,
  deliveryOrdinal = 1
}) {
  const extras = [];
  if (!sessionKey) return extras;

  const ordinal = Math.max(1, Number(deliveryOrdinal) || 1);
  let referenceCarriesAgentsMd = false;

  try {
    const lastVersion = await store.latestPromptContractVersion(workspaceId, sessionKey);
    if (lastVersion && lastVersion !== PROMPT_CONTRACT_VERSION) {
      const context = await buildPackContext({ workspaceRegistry, store, workspaceId, runnerClient });
      const rendered = renderPack('reference', context);
      const text = [
        `Инструкции платформы обновились (${lastVersion} → ${PROMPT_CONTRACT_VERSION}). Актуальная версия:`,
        rendered.text
      ].join('\n\n');
      const agentsMdHash = context.agentsMd?.hash || null;
      extras.push({
        text,
        entry: promptDeliveryFromRenderedPack(rendered, {
          sessionKey,
          trigger: 'contract-version-changed',
          status: 'attached',
          detail: {
            previousVersion: lastVersion,
            ...(agentsMdHash ? { agentsMdDeliveryOrdinal: ordinal } : {})
          },
          agentsMdHash
        })
      });
      referenceCarriesAgentsMd = Boolean(agentsMdHash);
    }
  } catch (error) {
    console.warn('[prompt-trace] contract-version check failed:', error?.message || error);
  }

  if (!referenceCarriesAgentsMd) {
    try {
      const workspace = workspaceRegistry.get(workspaceId);
      // Always read the canonical workspace at the delivery boundary. This also
      // catches manual edits made outside Gate apply; no file watcher or cache.
      const agentsMd = await loadAgentsMd(workspace, runnerClient, store);
      if (agentsMd.hash) {
        const lastHash = await store.latestPromptDeliveryDetail(workspaceId, sessionKey, 'agentsMdHash');
        const lastOrdinal = Math.max(0, Number(
          await store.latestPromptDeliveryDetail(workspaceId, sessionKey, 'agentsMdDeliveryOrdinal')
        ) || 0);
        const every = Math.max(
          1,
          Number(triggerById('agents-md-changed')?.cadence?.fullEveryN) || 10
        );
        const reason = !lastHash
          ? 'initial'
          : lastHash !== agentsMd.hash
            ? 'changed'
            : ordinal - lastOrdinal >= every
              ? 'periodic'
              : null;

        if (reason) {
          const text = agentsMdUpdateText(agentsMd, reason);
          if (text) {
            extras.push({
              text,
              entry: {
                workspaceId,
                sessionKey,
                trigger: 'agents-md-changed',
                pack: 'agents_md',
                text,
                status: 'attached',
                detail: {
                  agentsMdHash: agentsMd.hash,
                  agentsMdDeliveryOrdinal: ordinal,
                  previousHash: lastHash || null,
                  reason
                }
              }
            });
          }
        }
      }
    } catch (error) {
      console.warn('[prompt-trace] AGENTS.md refresh check failed:', error?.message || error);
    }
  }

  try {
    const failure = await previewFailureRefresher({ store, workspaceId, sessionKey });
    if (failure) extras.push(failure);
  } catch (error) {
    console.warn('[prompt-trace] preview-failed check failed:', error?.message || error);
  }

  if (reminderPeriodicForOrdinal(ordinal)) {
    try {
      const report = await collectWorkspaceObservability({
        workspaceRegistry,
        runnerClient,
        store,
        workspaceId,
        gateRuntimeState
      });
      const text = observabilityText(report);
      if (text) {
        extras.push({
          text,
          entry: {
            workspaceId,
            sessionKey,
            trigger: 'observability',
            pack: 'observability',
            text,
            status: 'attached',
            detail: { ordinal, periodic: true }
          }
        });
      }
    } catch (error) {
      console.warn('[observability] periodic collection failed:', error?.message || error);
    }
  }

  return extras;
}

// Причина по умолчанию для пакетов, которые расширение забирает через
// /api/agent-contract; явный ?trigger= в запросе имеет приоритет.
const PACK_DEFAULT_TRIGGERS = {
  boot: 'session-start',
  error: 'error-report',
  environment: 'extension-request',
  file_tree: 'extension-request',
  reference: 'extension-request'
};

function v2ActivityTimeline(record = {}, status = '', stage = '', detail = null) {
  const history = Array.isArray(record.timeline) ? record.timeline.slice(-24) : [];
  const nowMs = Date.now();
  const step = {
    at: new Date(nowMs).toISOString(),
    atMs: nowMs,
    status,
    stage,
    detail: detail || null
  };
  const last = history[history.length - 1] || {};
  if (last.status !== step.status || last.stage !== step.stage || last.detail !== step.detail) history.push(step);
  return history.slice(-24);
}

function v2ActivityAuditPayload(activity = {}, route = {}) {
  return {
    workspaceId: route.workspaceId,
    activityId: activity.id || activity.activityId || null,
    commandId: activity.commandId || null,
    marker: activity.marker || null,
    activityType: activity.activityType || null,
    status: activity.status || null,
    executionStatus: activity.executionStatus || null,
    deliveryId: activity.deliveryId || null,
    session: route.session,
    binding: route.binding,
    activity: compactActivityForAudit(activity)
  };
}

async function saveV2ActivityWithDelivery(store, route = {}, record = {}, report = null, deployPlan = []) {
  const [stamped] = stampActivityRecordsForRoute([record], route);
  const reportInput = report && typeof report === 'object' && !Array.isArray(report) && String(report.text || '').trim()
    ? {
        text: String(report.text).trim(),
        files: Array.isArray(report.files) ? report.files : [],
        confirmNeedles: Array.isArray(report.confirmNeedles) ? report.confirmNeedles : [],
        priority: Number.isFinite(Number(report.priority)) ? Number(report.priority) : null
      }
    : null;

  let saved;
  if (!reportInput) {
    // The store owns the Activity split (compact record + payload + snapshots).
    // Compacting here as well silently dropped everything the payload keeps.
    const storedActivity = await store.upsertRecord(route.workspaceId, 'activity', stamped);
    saved = { activity: storedActivity, delivery: null, body: null, payload: null };
  } else {
    const body = deliveryBodyRecord(reportInput.text, {
      workspaceId: route.workspaceId,
      position: stamped.position,
      createdAt: stamped.createdAt,
      updatedAt: stamped.updatedAt
    });
    const delivery = deliveryRecord({
      id: deliveryIdForActivity(stamped.id),
      activityId: stamped.id,
      workspaceId: route.workspaceId,
      sessionScopeKey: stamped.sessionScopeKey,
      status: 'pending',
      bodyId: body.id,
      files: reportInput.files,
      confirmNeedles: reportInput.confirmNeedles,
      deployPlan: Array.isArray(deployPlan) ? deployPlan : [],
      priority: reportInput.priority ?? (stamped.activityType === 'thread-message' ? 0 : 100),
      activityType: stamped.activityType || null,
      position: stamped.position,
      createdAt: stamped.createdAt,
      updatedAt: stamped.updatedAt
    });
    const stored = await store.saveActivityWithDelivery(
      route.workspaceId,
      { ...stamped, deliveryId: delivery.id },
      delivery,
      body
    );
    saved = {
      activity: stored.activity,
      delivery: stored.delivery,
      body: stored.body,
      payload: deliveryPayload(stored.delivery, stored.body)
    };
  }

  await store.emit('activity.v2.record.saved', v2ActivityAuditPayload(saved.activity, route));
  return saved;
}

async function saveV2ActivityRecord(store, route = {}, record = {}) {
  return (await saveV2ActivityWithDelivery(store, route, record)).activity;
}


function findV2CommandActivityRecord(records = [], commandId = '') {
  const wanted = String(commandId || '').trim();
  if (!wanted) return null;
  return (Array.isArray(records) ? records : []).find((record) => {
    const logicalCommandId = String(record.commandId || '').trim();
    return record.id === wanted ||
      record.activityId === wanted ||
      logicalCommandId === wanted ||
      (logicalCommandId && `v2-command:${logicalCommandId}` === wanted);
  }) || null;
}

function eventMatchesV2Activity(event = {}, activity = {}) {
  const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : {};
  const snapshot = payload.activity && typeof payload.activity === 'object' && !Array.isArray(payload.activity) ? payload.activity : {};
  const ids = new Set([
    activity.id,
    activity.activityId,
    activity.commandId,
    activity.deliveryId
  ].filter(Boolean).map(String));
  const candidates = [
    payload.activityId,
    payload.commandId,
    payload.deliveryId,
    snapshot.id,
    snapshot.activityId,
    snapshot.commandId,
    snapshot.deliveryId
  ].filter(Boolean).map(String);
  return candidates.some((value) => ids.has(value));
}

async function v2ActivityInspectEventsByPaging(store, workspaceId, maxEvents) {
  const pageLimit = 500;
  let before = 0;
  const pages = [];

  while (pages.reduce((count, page) => count + page.length, 0) < maxEvents) {
    const page = await store.eventsAfter(0, { workspaceId, before, limit: pageLimit });
    const events = Array.isArray(page.events) ? page.events : [];
    if (!events.length) break;
    pages.unshift(events);
    if (!page.hasMore && !page.hasMoreBefore) break;
    before = Number(page.nextBefore || events[0]?.id) || 0;
    if (!before) break;
  }

  return pages.flat();
}

async function v2ActivityInspectEvents(store, workspaceId, activity = {}, options = {}) {
  const maxEvents = Math.min(Math.max(Number(options.maxEvents) || 2000, 1), 10000);
  const ids = [
    activity.id,
    activity.activityId,
    activity.commandId,
    activity.deliveryId
  ].filter(Boolean).map(String);
  if (!ids.length) return [];

  // The id match now happens in SQLite over a bounded, index-backed window of
  // recent events instead of paging every payload into memory first. The JS
  // filter stays as the authority on what counts as a match, so a row the SQL
  // predicate lets through on a path this code no longer considers relevant is
  // still rejected here. Stores without the query keep the old paging read.
  const events = typeof store.listEventsMatchingActivityIds === 'function'
    ? await store.listEventsMatchingActivityIds(workspaceId, ids, {
        scanLimit: Math.max(maxEvents * 3, 5000),
        limit: maxEvents
      })
    : await v2ActivityInspectEventsByPaging(store, workspaceId, maxEvents);

  return events
    .filter((event) => eventMatchesV2Activity(event, activity))
    .slice(-maxEvents);
}

function v2InspectQueryFromSearch(url = {}) {
  const searchParams = url.searchParams;
  const hydrateFiles = ['1', 'true', 'yes'].includes(
    String(searchParams.get('hydrateFiles') || '').trim().toLowerCase()
  );
  return {
    commandId: searchParams.get('commandId') || searchParams.get('command') || '',
    activityId: searchParams.get('activityId') || searchParams.get('activity') || '',
    deliveryId: searchParams.get('deliveryId') || searchParams.get('delivery') || '',
    maxEvents: searchParams.get('maxEvents') || searchParams.get('limit') || '',
    hydrateFiles
  };
}

async function v2InspectPayload(runtime, route = {}, query = {}) {
  const { store } = runtime;
  const scopeKey = activitySessionScope(route).sessionScopeKey;
  const commandId = String(query.commandId || '').trim();
  const activityId = String(query.activityId || '').trim();
  const deliveryId = String(query.deliveryId || '').trim();
  const requestedDelivery = deliveryId
    ? await store.getDelivery(route.workspaceId, deliveryId)
    : null;
  const scopedDelivery = requestedDelivery?.sessionScopeKey === scopeKey
    ? requestedDelivery
    : null;
  const activity = commandId
    ? await store.getActivityRecordByCommandId(route.workspaceId, scopeKey, commandId)
    : deliveryId
      ? scopedDelivery
        ? await store.getRecord(route.workspaceId, 'activity', scopedDelivery.activityId)
        : null
      : await store.getActivityRecordByIdentity(route.workspaceId, scopeKey, activityId);
  if (!activity) {
    throw new HttpError(404, 'V2 activity record not found for inspect query.', query, 'V2_ACTIVITY_INSPECT_NOT_FOUND');
  }
  const canonicalDelivery = scopedDelivery || (
    activity.deliveryId
      ? await store.getDelivery(route.workspaceId, activity.deliveryId)
      : null
  );
  const joined = canonicalDelivery
    ? await store.getDeliveryPayload(route.workspaceId, canonicalDelivery.id)
    : null;
  const delivery = joined
    ? {
        ...joined.payload,
        status: joined.delivery.status,
        attempt: joined.delivery.attempt,
        retryAtMs: joined.delivery.retryAtMs || null,
        retryCode: joined.delivery.retryCode || null,
        code: joined.delivery.code || null,
        error: joined.delivery.error || null
      }
    : null;
  const events = await v2ActivityInspectEvents(store, route.workspaceId, activity, { maxEvents: query.maxEvents });
  const hydratedFiles = query.hydrateFiles === true && delivery
    ? await hydrateV2DeliveryFiles(runtime, route.workspaceId, delivery.files || [])
    : null;
  return {
    ok: true,
    workspaceId: route.workspaceId,
    ...operatorReadOnlyPayload(route),
    commandId: activity.commandId || null,
    activityId: activity.id,
    deliveryId: canonicalDelivery?.id || null,
    activity: {
      ...activity,
      deliveryStatus: canonicalDelivery ? canonicalDelivery.status : 'none'
    },
    delivery: delivery && hydratedFiles
      ? { ...delivery, files: hydratedFiles }
      : delivery,
    events,
    eventCount: events.length
  };
}

function eventMatchesChange(event = {}, record = {}) {
  const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : {};
  const change = payload.change && typeof payload.change === 'object' && !Array.isArray(payload.change) ? payload.change : {};
  const ids = new Set([
    record.id,
    record.payloadId,
    record.changeId,
    record.appliedVersion,
    record.lastAppliedUpdate?.payloadId,
    record.lastAppliedUpdate?.changeId
  ].filter(Boolean).map(String));
  const candidates = [
    payload.id,
    payload.changeId,
    payload.payloadId,
    payload.appliedVersion,
    payload.lastAppliedUpdate?.payloadId,
    payload.lastAppliedUpdate?.changeId,
    change.id,
    change.changeId,
    change.payloadId,
    change.appliedVersion,
    change.lastAppliedUpdate?.payloadId,
    change.lastAppliedUpdate?.changeId
  ].filter(Boolean).map(String);
  return candidates.some((value) => ids.has(value));
}

async function changeInspectEvents(store, workspaceId, record = {}, options = {}) {
  const maxEvents = Math.min(Math.max(Number(options.maxEvents) || 2000, 1), 10000);
  const pageLimit = 500;
  let before = 0;
  const pages = [];

  while (pages.reduce((count, page) => count + page.length, 0) < maxEvents) {
    const page = await store.eventsAfter(0, { workspaceId, before, limit: pageLimit });
    const events = Array.isArray(page.events) ? page.events : [];
    if (!events.length) break;
    pages.unshift(events);
    if (!page.hasMore && !page.hasMoreBefore) break;
    before = Number(page.nextBefore || events[0]?.id) || 0;
    if (!before) break;
  }

  return pages.flat()
    .filter((event) => eventMatchesChange(event, record))
    .slice(-maxEvents);
}

function v2ExecutionReportFromPatch(patch = {}) {
  const report = patch.report && typeof patch.report === 'object' && !Array.isArray(patch.report)
    ? patch.report
    : {};
  return {
    text: String(report.text || '').trim(),
    files: Array.isArray(report.files) ? report.files : [],
    confirmNeedles: Array.isArray(report.confirmNeedles) ? report.confirmNeedles : []
  };
}

function v2CommandRecordWithExecutionStatus(record = {}, status = '', patch = {}) {
  const executionStatus = String(status || '').trim();
  if (!['queued', 'running', 'done', 'failed'].includes(executionStatus)) {
    throw new HttpError(400, `Unsupported execution status: ${executionStatus || '(missing)'}.`, undefined, 'V2_EXECUTION_STATUS_UNSUPPORTED');
  }
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  return {
    ...record,
    executionStatus,
    status: executionStatus,
    terminalExecution: patch.terminalExecution && typeof patch.terminalExecution === 'object' && !Array.isArray(patch.terminalExecution)
      ? {
          ...(record.terminalExecution && typeof record.terminalExecution === 'object' ? record.terminalExecution : {}),
          ...patch.terminalExecution
        }
      : record.terminalExecution || null,
    error: executionStatus === 'failed' ? String(patch.error || patch.detail || 'Execution failed.').slice(0, 1000) : null,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: v2ActivityTimeline(record, executionStatus, `execution.${executionStatus}`, patch.error || patch.detail || null)
  };
}

function v2CommandPayloadFromRecord(record = {}) {
  const rawText = String(record.rawText || '').trim();
  if (!rawText) return {};
  return protocolCommandPayload(rawText, record.commandId || null);
}

// `ignored` — поля, которые принимаются молча, но не рекламируются в подсказке:
// исторические артефакты, из-за которых команда падала целиком, хотя ничего не
// значила. Учить им новые сессии не нужно, отклонять — тоже.
function assertKnownCommandFields(value = {}, supported = [], label = 'command', ignored = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const supportedFields = [...supported];
  const acceptedSet = new Set([...supportedFields, ...ignored]);
  const unknownFields = Object.keys(value).filter((field) => !acceptedSet.has(field));
  if (!unknownFields.length) return;

  throw new HttpError(
    400,
    `${label} contains unsupported field${unknownFields.length === 1 ? '' : 's'}: ${unknownFields.join(', ')}. Supported fields: ${supportedFields.join(', ')}.`,
    { label, unknownFields, supportedFields },
    'V2_COMMAND_UNKNOWN_FIELD'
  );
}

// Список полей приходит из editor-tools — того же модуля, который эти ops
// исполняет. Раньше он дублировался здесь и успел разойтись с исполнителем.
function validateV2EditOps(payload = {}) {
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  ops.forEach((op, index) => {
    const type = String(op?.op || '').trim();
    const supported = EDIT_OP_FIELDS[type];
    // Без этой ветки неопознанный op молча попадал в insert_*, и агент получал
    // «Supported fields: op, anchor, text» — список от угаданной операции.
    if (!supported) {
      throw new HttpError(
        400,
        `payload.ops[${index}].op must be one of: ${EDIT_OP_TYPES.join(', ')}.`,
        { index, op: type || null, supported: EDIT_OP_TYPES },
        'EDIT_UNSUPPORTED_OP'
      );
    }
    assertKnownCommandFields(op, supported, `payload.ops[${index}]`);
  });
}

function validateV2TaskOps(payload = {}) {
  const supported = [
    'op', 'id', 'title', 'userNotes', 'agentNotes', 'status', 'origin', 'index', 'before', 'after',
    'appendAgentNotes', 'attachments', 'addAttachments', 'createIfMissing', 'matchTitle'
  ];
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  ops.forEach((op, index) => {
    assertKnownCommandFields(op, supported, `payload.ops[${index}]`);
    const action = String(op?.op || '').trim().toLowerCase();
    if (op?.origin !== undefined && !['create', 'add'].includes(action)) {
      throw new HttpError(
        400,
        `payload.ops[${index}].origin may only be set when creating a task.`,
        { index, action: action || null },
        'TASK_ORIGIN_IMMUTABLE'
      );
    }
  });
}

function validateV2IdeaOps(payload = {}) {
  const supported = [
    'op', 'id', 'ideaId', 'title', 'text', 'message', 'messageId', 'replyToMessageId',
    'index', 'before', 'after', 'matchTitle'
  ];
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  ops.forEach((op, index) => {
    assertKnownCommandFields(op, supported, `payload.ops[${index}]`);
  });
}

function validateV2UpdatePayload(payload = {}) {
  const update = payload.changePackage;
  if (!update || typeof update !== 'object' || Array.isArray(update)) return;
  assertKnownCommandFields(
    update,
    ['schema', 'payloadId', 'changeId', 'summary', 'version', 'changes'],
    'payload.changePackage'
  );
  const changes = Array.isArray(update.changes) ? update.changes : [];
  changes.forEach((change, index) => {
    assertKnownCommandFields(change, ['path', 'mode', 'content'], `payload.changePackage.changes[${index}]`);
  });
}

// Половина реальных команд шлёт "project": "itera" — протокольный namespace из
// CONSTITUTION, который агенты принимают за поле конверта. Целевой воркспейс
// всегда решает серверная привязка сессии, поэтому поле инертно: Gate его не
// читает и не даёт ему ничего переопределить. Раньше оно роняло всю команду.
const V2_COMMAND_ENVELOPE_IGNORED_FIELDS = Object.freeze(['project']);

const V2_COMMAND_PAYLOAD_FIELDS = Object.freeze({
  terminal: ['summary', 'id', 'command', 'args', 'cwd', 'timeoutMs', 'stdin'],
  context: ['summary', 'id', 'requestId', 'paths', 'include', 'depth', 'maxChars', 'executionId'],
  snapshot: ['summary', 'id', 'requestId', 'paths', 'include', 'depth', 'maxChars'],
  edit: ['summary', 'id', 'path', 'ops', 'version', 'baseSha256', 'strictBaseSha'],
  update: ['summary', 'id', 'changePackage', 'sources', 'source'],
  tasks: ['summary', 'id', 'ops'],
  ideas: ['summary', 'id', 'ops'],
  threads: ['summary', 'id', 'threadId', 'replyToMessageId', 'text', 'files', 'attachments'],
  smoke: ['summary', 'id'],
  noop: ['summary', 'id']
});

function validateV2CommandShape(marker = '', envelope = {}, payload = {}, kind = '') {
  if (marker !== V2_COMMAND_MARKER) {
    throw new HttpError(
      400,
      `Command execution requires ${V2_COMMAND_MARKER}.`,
      { marker: marker || null, supportedMarker: V2_COMMAND_MARKER },
      'V2_COMMAND_MARKER_REQUIRED'
    );
  }

  assertKnownCommandFields(
    envelope,
    ['id', 'kind', 'action', 'payload'],
    'command envelope',
    V2_COMMAND_ENVELOPE_IGNORED_FIELDS
  );

  const supported = V2_COMMAND_PAYLOAD_FIELDS[kind];
  if (!supported) {
    throw new HttpError(
      400,
      `Unsupported command kind: ${kind || '(missing)'}. Supported kinds: ${Object.keys(V2_COMMAND_PAYLOAD_FIELDS).join(', ')}.`,
      { kind: kind || null, supportedKinds: Object.keys(V2_COMMAND_PAYLOAD_FIELDS) },
      'V2_COMMAND_KIND_UNSUPPORTED'
    );
  }

  assertKnownCommandFields(payload, supported, 'payload');
  if (kind === 'edit') validateV2EditOps(payload);
  if (kind === 'tasks') validateV2TaskOps(payload);
  if (kind === 'ideas') validateV2IdeaOps(payload);
  if (kind === 'update') validateV2UpdatePayload(payload);
}

// Единственная точка нормализации kind. Синонимы приводятся ко входу, а не
// заводят второй kind — иначе каждая ветка ниже обязана знать оба написания.
const V2_COMMAND_KIND_ALIASES = Object.freeze({ task: 'tasks' });

function normalizeV2CommandKind(value = '') {
  const kind = String(value || '').trim().toLowerCase();
  return V2_COMMAND_KIND_ALIASES[kind] || kind;
}

function v2CommandExecutionShape(record = {}) {
  const marker = v2CommandBlockMarker(record.rawText || '');
  const envelope = v2CommandPayloadFromRecord(record);
  const payload = envelope.payload && typeof envelope.payload === 'object' && !Array.isArray(envelope.payload)
    ? envelope.payload
    : {};
  const kind = normalizeV2CommandKind(envelope.kind);
  const action = String(envelope.action || '').trim().toLowerCase();

  validateV2CommandShape(marker, envelope, payload, kind);
  return {
    marker,
    payload: { ...payload, id: payload.id || envelope.id },
    kind,
    action
  };
}

function v2CommandIsTerminal(shape = {}) {
  const kind = String(shape.kind || '').trim().toLowerCase();
  const action = String(shape.action || '').trim().toLowerCase();
  return kind === 'terminal' && (!action || ['exec', 'run', 'execute'].includes(action));
}

function v2CommandIsContext(shape = {}) {
  const kind = String(shape.kind || '').trim().toLowerCase();
  const action = String(shape.action || '').trim().toLowerCase();
  if (kind === 'context') return !action || ['request', 'read', 'attach'].includes(action);
  if (kind === 'snapshot') return !action || ['request', 'read', 'snapshot'].includes(action);
  return false;
}

function v2CommandIsSmokeNoop(shape = {}) {
  const kind = String(shape.kind || '').trim().toLowerCase();
  const action = String(shape.action || '').trim().toLowerCase();
  return (kind === 'smoke' || kind === 'noop') && (!action || action === 'noop' || action === 'smoke');
}

function v2MutationKind(shape = {}) {
  const kind = String(shape.kind || '').trim().toLowerCase();
  const action = String(shape.action || '').trim().toLowerCase();

  if (kind === 'edit' && (!action || ['apply', 'edit', 'execute', 'run'].includes(action))) return 'edit';
  if (kind === 'update' && (!action || ['apply', 'update', 'execute', 'run'].includes(action))) return 'update';
  if (kind === 'tasks' && (!action || ['update', 'apply', 'execute', 'run', 'create', 'start', 'complete', 'park', 'move'].includes(action))) return 'tasks';
  if (kind === 'ideas' && (!action || ['update', 'apply', 'execute', 'run', 'create', 'move', 'message', 'reply', 'mark_seen'].includes(action))) return 'ideas';
  if (kind === 'threads' && action === 'reply') return 'threads';
  return null;
}

function v2UpdateEnvelope(payload = {}, projectId = '') {
  const candidate = payload.changePackage;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new HttpError(400, 'V2 update requires payload.changePackage.', undefined, 'V2_UPDATE_PACKAGE_REQUIRED');
  }
  // Отсутствующий payloadId — не повод отказывать: id команды уже уникален и
  // именно его агент дублирует в пакет. Отказ здесь стоил лишнего круга ни за
  // что. Неверный формат по-прежнему падает — его молча чинить нельзя.
  const payloadId = candidate.payloadId || candidate.changeId || String(payload.id || '').trim();
  return { ...candidate, ...(payloadId ? { payloadId } : {}), projectId };
}

async function executeDirectEditMutation(runtime, route = {}, body = {}, sourceType = 'v2-command-edit') {
  const { engine, store } = runtime;
  const project = runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID);
  const projectId = project.id;
  const editPath = stripWorkspaceRootPrefix(project, normalizeRelativePath(body.path || body.file || body.filePath));
  const payloadId = String(body.id || body.payloadId || body.changeId || '').trim();
  const existing = payloadId && typeof store.findByProjectWorkspacePayloadId === 'function'
    ? await store.findByProjectWorkspacePayloadId(projectId, route.workspaceId, payloadId)
    : null;

  if (existing) {
    const finalRecord = await engine.apply(existing.id, true);
    const applied = finalRecord._alreadyApplied !== true;
    const previewApp = null;
    const runtimeState = await runtimeStateForRoute(store, route);
    const existingEdit = existing.source?.edit && typeof existing.source.edit === 'object'
      ? existing.source.edit
      : {};

    return {
      ok: true,
      kind: 'edit',
      mode: 'direct-edit',
      duplicate: true,
      alreadyApplied: finalRecord._alreadyApplied === true,
      applied,
      workspaceId: route.workspaceId,
      runtimeState,
      lastAppliedUpdate: finalRecord.lastAppliedUpdate || runtimeState.lastAppliedUpdate || null,
      edit: {
        path: existingEdit.path || finalRecord.files?.[0]?.path || editPath,
        changed: applied,
        operations: Array.isArray(existingEdit.ops) ? existingEdit.ops : [],
        results: Array.isArray(existingEdit.results) ? existingEdit.results : [],
        warnings: Array.isArray(existingEdit.warnings) ? existingEdit.warnings : []
      },
      previewApp,
      change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
      deployPlan: applied ? (finalRecord.deployPlan || []) : []
    };
  }

  const file = await engine.readDiskState(project, editPath);
  const built = buildDirectEditEnvelope({ ...body, path: editPath, projectId }, file);

  const record = await engine.preview({
    envelope: built.envelope,
    source: {
      ...(body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {}),
      type: sourceType,
      edit: {
        path: built.request.path,
        ops: built.edit.operations,
        results: built.edit.results,
        warnings: built.warnings
      },
      workspaceId: route.workspaceId,
      sessionBinding: route.binding
    },
    workspaceId: route.workspaceId
  });

  const duplicate = record._duplicate === true;
  let finalRecord = record;
  let applied = false;
  let previewApp = null;

  if (record.status === 'pending') {
    if (record.checks.some((check) => check.status === 'fail')) {
      const failureSummary = failingChecksSummary(record.checks);
      await engine.reject(record.id, failureSummary).catch(() => {});
      throw new HttpError(
        422,
        `Direct edit validation failed; workspace files were not changed. ${failureSummary}`,
        { changeId: record.id, checks: record.checks, warnings: built.warnings },
        'DIRECT_EDIT_VALIDATION_FAILED'
      );
    }
    finalRecord = await engine.apply(record.id, true);
    applied = finalRecord._alreadyApplied !== true;

  }

  const runtimeState = await runtimeStateForRoute(store, route);
  return {
    ok: true,
    kind: 'edit',
    mode: 'direct-edit',
    duplicate,
    alreadyApplied: finalRecord.status === 'applied' && (duplicate || finalRecord._alreadyApplied === true),
    applied,
    workspaceId: route.workspaceId,
    runtimeState,
    lastAppliedUpdate: finalRecord.lastAppliedUpdate || runtimeState.lastAppliedUpdate || null,
    edit: {
      path: built.request.path,
      changed: built.edit.changed,
      operations: built.edit.operations,
      results: built.edit.results,
      warnings: built.warnings
    },
    previewApp,
    change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
    deployPlan: applied ? (finalRecord.deployPlan || []) : []
  };
}

async function executeUpdateMutation(runtime, route = {}, payload = {}, options = {}) {
  const { engine, store } = runtime;
  const projectId = runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID).id;
  const envelope = v2UpdateEnvelope(payload, projectId);
  const sourceType = String(options.sourceType || 'v2-command-update').trim() || 'v2-command-update';
  const refreshRuntime = options.refreshRuntime !== false;
  const record = await engine.preview({
    envelope,
    sources: payload.sources || {},
    source: {
      ...(payload.source && typeof payload.source === 'object' && !Array.isArray(payload.source) ? payload.source : {}),
      type: sourceType,
      workspaceId: route.workspaceId,
      sessionBinding: route.binding
    },
    workspaceId: route.workspaceId
  });

  const duplicate = record._duplicate === true;
  let finalRecord = record;
  let applied = false;
  let previewApp = null;

  if (record.status === 'pending') {
    if (record.checks.some((check) => check.status === 'fail')) {
      const failureSummary = failingChecksSummary(record.checks);
      await engine.reject(record.id, failureSummary).catch(() => {});
      throw new HttpError(
        422,
        `Update validation failed; workspace files were not changed. ${failureSummary}`,
        { changeId: record.id, checks: record.checks },
        'V2_UPDATE_VALIDATION_FAILED'
      );
    }
    finalRecord = await engine.apply(record.id, true);
    applied = finalRecord._alreadyApplied !== true;

  }

  const runtimeState = await runtimeStateForRoute(store, route);
  return {
    ok: true,
    kind: 'update',
    duplicate,
    alreadyApplied: finalRecord.status === 'applied' && (duplicate || finalRecord._alreadyApplied === true),
    applied,
    workspaceId: route.workspaceId,
    runtimeState,
    lastAppliedUpdate: finalRecord.lastAppliedUpdate || runtimeState.lastAppliedUpdate || null,
    previewApp,
    change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
    deployPlan: applied ? (finalRecord.deployPlan || []) : []
  };
}

function canonicalArtifactSourceUrl(value = '') {
  const raw = String(value || '').trim().slice(0, 2000);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function canonicalArtifactRecord(spec = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const id = String(spec.id || '').trim().slice(0, 180);
  const serverFile = String(spec.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!id || spec.encoding !== 'server-file' || !serverFile.startsWith('attachments/artifact/')) return null;
  const fileName = String(spec.fileName || spec.name || 'artifact.bin').trim().slice(0, 180) || 'artifact.bin';
  const createdAt = String(spec.createdAt || spec.updatedAt || new Date().toISOString());
  return {
    id,
    title: String(spec.title || fileName).trim().slice(0, 180) || fileName,
    fileName,
    mimeType: String(spec.mimeType || spec.type || 'application/octet-stream').trim().slice(0, 160) || 'application/octet-stream',
    encoding: 'server-file',
    serverFile,
    size: Math.max(0, Number(spec.size || spec.originalBytes || 0) || 0),
    originalBytes: Math.max(0, Number(spec.originalBytes || spec.size || 0) || 0),
    sourceUrl: canonicalArtifactSourceUrl(spec.sourceUrl || spec.url),
    sourceTitle: String(spec.sourceTitle || '').trim().slice(0, 180),
    createdAt,
    updatedAt: String(spec.updatedAt || createdAt)
  };
}

function canonicalArtifactRecords(items = []) {
  return (Array.isArray(items) ? items : [])
    .map(canonicalArtifactRecord)
    .filter(Boolean)
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
}

function newArtifactId() {
  return `artifact-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
}

function canonicalTaskAttachment(spec = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const serverFile = String(spec.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (spec.encoding !== 'server-file' || !serverFile.startsWith('attachments/task/')) return null;
  return {
    fileName: String(spec.fileName || spec.name || 'attachment.bin').trim().slice(0, 180) || 'attachment.bin',
    mimeType: String(spec.mimeType || spec.type || 'application/octet-stream').trim().slice(0, 160) || 'application/octet-stream',
    encoding: 'server-file',
    serverFile,
    size: Math.max(0, Number(spec.size || spec.originalBytes || 0) || 0),
    originalBytes: Math.max(0, Number(spec.originalBytes || spec.size || 0) || 0)
  };
}

function taskAttachmentKey(spec = {}) {
  return String(spec?.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function taskAttachmentRefs(tasks = []) {
  return (Array.isArray(tasks) ? tasks : [])
    .flatMap((task) => Array.isArray(task?.attachments) ? task.attachments : [])
    .map(canonicalTaskAttachment)
    .filter(Boolean);
}

function assertTaskAttachmentLimits(tasks = []) {
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const attachments = Array.isArray(task?.attachments) ? task.attachments : [];
    if (attachments.length > MAX_USER_MESSAGE_FILES) {
      throw new HttpError(413, `Task ${task.id || task.title || ''} supports at most ${MAX_USER_MESSAGE_FILES} attachments.`, undefined, 'TASK_ATTACHMENTS_TOO_MANY');
    }
    const totalBytes = attachments.reduce((sum, file) => sum + Math.max(0, Number(file?.size || file?.originalBytes || 0) || 0), 0);
    if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) {
      throw new HttpError(413, `Task ${task.id || task.title || ''} attachments exceed ${MAX_USER_MESSAGE_TOTAL_BYTES} bytes in total.`, undefined, 'TASK_ATTACHMENTS_TOO_LARGE');
    }
  }
}

async function prepareTaskAttachmentOperations(dataDir, ops = [], existingAttachments = []) {
  const prepared = [];
  const created = [];
  const allowedReferences = new Set(
    (Array.isArray(existingAttachments) ? existingAttachments : [])
      .map(taskAttachmentKey)
      .filter(Boolean)
  );

  try {
    for (const rawOp of Array.isArray(ops) ? ops : []) {
      const op = { ...rawOp };
      for (const field of ['attachments', 'addAttachments']) {
        if (op[field] === undefined) continue;
        if (!Array.isArray(op[field])) {
          throw new HttpError(400, `${field} must be an array.`, undefined, 'TASK_ATTACHMENTS_INVALID');
        }

        const references = [];
        const uploads = [];
        for (const spec of op[field]) {
          const reference = canonicalTaskAttachment(spec);
          if (reference) {
            if (!allowedReferences.has(taskAttachmentKey(reference))) {
              throw new HttpError(403, 'Task attachment reference does not belong to this workspace.', undefined, 'TASK_ATTACHMENT_REFERENCE_FORBIDDEN');
            }
            references.push(reference);
          } else if (spec && typeof spec === 'object' && !Array.isArray(spec) && String(spec.contentBase64 || '').trim()) uploads.push(spec);
          else throw new HttpError(400, 'Task attachment must be an existing task server-file reference or a base64 upload.', undefined, 'TASK_ATTACHMENT_INVALID');
        }

        const saved = uploads.length
          ? await saveTaskAttachments(dataDir, op.id || op.taskId || op.title || 'task', uploads)
          : [];
        created.push(...saved);
        op[field] = [...references, ...saved];
      }
      prepared.push(op);
    }
    return { ops: prepared, created };
  } catch (error) {
    await deleteTaskAttachments(dataDir, created);
    throw error;
  }
}

async function executeTaskMutation(runtime, route = {}, shape = {}, options = {}) {
  const { store, sessionBindings } = runtime;
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload) ? shape.payload : {};
  const origin = String(options.origin || '').trim().toLowerCase();
  if (!['agent', 'user'].includes(origin)) {
    throw new HttpError(
      500,
      'Task mutation origin must be supplied by the Gate entry point.',
      undefined,
      'TASK_MUTATION_ORIGIN_REQUIRED'
    );
  }
  const explicitOps = taskOperations(payload);
  const rawOps = explicitOps.length
    ? explicitOps
    : shape.action
      ? [{ ...payload, op: shape.action }]
      : [];
  if (!rawOps.length) throw new HttpError(400, 'Task command requires at least one operation.', undefined, 'TASK_OPS_REQUIRED');

  const requestedTaskQueueId = String(payload.taskQueueId || '').trim();
  const taskQueueId = requestedTaskQueueId
    ? normalizeTaskQueueId(requestedTaskQueueId)
    : routeTaskQueueId(route);
  const queueState = requestedTaskQueueId
    ? await taskQueueState(store, sessionBindings, route.workspaceId)
    : null;
  if (queueState && !queueState.queues.some((queue) => queue.id === taskQueueId)) {
    throw new HttpError(404, `Task queue "${taskQueueId}" does not exist.`, { taskQueueId }, 'TASK_QUEUE_NOT_FOUND');
  }
  const allTasks = queueState?.tasks || normalizeTasks(await store.listRecords(route.workspaceId, 'task'));
  const queueTasks = taskRecordsForQueue(allTasks, taskQueueId);
  const previousAttachments = taskAttachmentRefs(allTasks);
  const prepared = await prepareTaskAttachmentOperations(store.dataDir, rawOps, previousAttachments);
  const ops = prepared.ops.map((op) => {
    const action = String(op?.op || op?.action || '').trim().toLowerCase();
    const createsTask = ['add', 'create'].includes(action) || op?.createIfMissing === true;
    return createsTask ? { ...op, queueId: taskQueueId, origin } : op;
  });
  const createCount = ops.filter((op) => ['add', 'create'].includes(String(op?.op || op?.action || '').trim().toLowerCase())).length;
  const reservedTaskIds = createCount
    ? await store.reserveTaskIds(route.workspaceId, createCount)
    : [];
  let reservedTaskIdIndex = 0;
  const result = applyTaskOperations({
    tasks: queueTasks,
    ops,
    allocateTaskId: () => reservedTaskIds[reservedTaskIdIndex++]
  });

  if (result.failedCount) {
    await deleteTaskAttachments(store.dataDir, prepared.created);
    throw new HttpError(422, 'Task command contains invalid operations; nothing was changed.', { results: result.results }, 'TASK_OPERATION_FAILED');
  }

  let savedAllTasks;
  try {
    const nextAllTasks = result.tasksChanged
      ? [
          ...allTasks.filter((task) => normalizeTaskQueueId(task.queueId) !== taskQueueId),
          ...result.tasks
        ]
      : allTasks;
    assertTaskAttachmentLimits(nextAllTasks);
    savedAllTasks = result.tasksChanged
      ? await store.setRecords(route.workspaceId, 'task', nextAllTasks)
      : allTasks;
  } catch (error) {
    await deleteTaskAttachments(store.dataDir, prepared.created);
    throw error;
  }

  const savedTasks = taskRecordsForQueue(savedAllTasks, taskQueueId);
  const retained = new Set(taskAttachmentRefs(savedAllTasks).map(taskAttachmentKey));
  const removed = [
    ...previousAttachments,
    ...prepared.created
  ].filter((file) => !retained.has(taskAttachmentKey(file)));
  await deleteTaskAttachments(store.dataDir, removed);

  if (result.tasksChanged) {
    await store.emit('records.task.patch', {
      workspaceId: route.workspaceId,
      kind: 'task',
      total: savedAllTasks.length,
      taskQueueId,
      operations: ops,
      results: result.results,
      session: route.session,
      binding: route.binding
    });
  }

  const nextPriorityTasks = savedTasks
    .filter((task) => ['todo', 'doing'].includes(String(task.status || 'todo').toLowerCase()))
    .slice(0, 5);
  return {
    ok: true,
    kind: 'tasks',
    appliedCount: result.appliedCount,
    failedCount: 0,
    results: result.results,
    total: savedTasks.length,
    taskQueueId,
    tasks: savedTasks,
    nextPriorityTasks
  };
}

async function executeIdeaMutation(runtime, route = {}, shape = {}) {
  const { store } = runtime;
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload) ? shape.payload : {};
  const explicitOps = taskOperations(payload);
  const ops = explicitOps.length
    ? explicitOps
    : shape.action
      ? [{ ...payload, op: shape.action }]
      : [];
  if (!ops.length) throw new HttpError(400, 'Idea command requires at least one operation.', undefined, 'IDEA_OPS_REQUIRED');

  const ideas = normalizeIdeas(await store.listRecords(route.workspaceId, 'idea'));
  const result = applyIdeaOperations({ ideas, ops });
  if (result.failedCount) {
    throw new HttpError(422, 'Idea command contains invalid operations; nothing was changed.', { results: result.results }, 'IDEA_OPERATION_FAILED');
  }

  const savedIdeas = result.changed
    ? await store.setRecords(route.workspaceId, 'idea', result.ideas)
    : ideas;
  if (result.changed) {
    await store.emit('records.idea.patch', {
      workspaceId: route.workspaceId,
      kind: 'idea',
      total: savedIdeas.length,
      operations: ops,
      results: result.results,
      session: route.session,
      binding: route.binding
    });
  }

  return {
    ok: true,
    kind: 'ideas',
    appliedCount: result.appliedCount,
    failedCount: 0,
    results: result.results,
    total: savedIdeas.length,
    ideas: savedIdeas
  };
}

async function executeThreadMutation(runtime, route = {}, shape = {}) {
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload)
    ? shape.payload
    : {};
  const activity = await runtime.store.getThreadActivityRecord(
    route.workspaceId,
    payload.threadId,
    payload.replyToMessageId
  );
  const result = await replyToThreadTurn(runtime, route, payload, activity ? [activity] : []);
  await runtime.store.emit('activity.v2.record.saved', v2ActivityAuditPayload(result.activity, route));
  return result;
}

async function executeV2Mutation(runtime, route = {}, shape = {}) {
  const kind = v2MutationKind(shape);
  if (kind === 'edit') return executeDirectEditMutation(runtime, route, shape.payload || {});
  if (kind === 'update') return executeUpdateMutation(runtime, route, shape.payload || {});
  if (kind === 'tasks') return executeTaskMutation(runtime, route, shape, { origin: 'agent' });
  if (kind === 'ideas') return executeIdeaMutation(runtime, route, shape);
  if (kind === 'threads') return executeThreadMutation(runtime, route, shape);
  throw new HttpError(400, 'Unsupported V2 mutation.', undefined, 'V2_MUTATION_UNSUPPORTED');
}

function v2MutationSuccessReport(record = {}, shape = {}, result = {}) {
  const id = String(shape.payload?.id || shape.payload?.payloadId || record.commandId || 'unknown');

  if (result.kind === 'edit') {
    const end = 'END_ITERA_EDIT_REPORT';
    return {
      text: [
        'ITERA_EDIT_REPORT_V1',
        `id: ${id}`,
        `changeId: ${result.change?.id || ''}`,
        `status: ${result.change?.status || (result.applied ? 'applied' : 'completed')}`,
        `applied: ${result.applied === true}`,
        'atomic: true',
        `path: ${result.edit?.path || ''}`,
        `summary: ${result.change?.summary || ''}`,
        `generatedAt: ${new Date().toISOString()}`,
        end
      ].join('\n'),
      files: [],
      confirmNeedles: [`id: ${id}`, end]
    };
  }

  if (result.kind === 'update') {
    const end = 'END_ITERA_APPLY_REPORT';
    return {
      text: [
        'ITERA_APPLY_REPORT_V1',
        `changeId: ${result.change?.id || ''}`,
        `payloadId: ${result.change?.payloadId || id}`,
        `project: ${result.change?.projectId || 'itera'}`,
        `status: ${result.change?.status || (result.applied ? 'applied' : 'completed')}`,
        `summary: ${result.change?.summary || ''}`,
        result.change?.appliedVersion ? `lastAppliedVersion: ${result.change.appliedVersion}` : '',
        `generatedAt: ${new Date().toISOString()}`,
        'files:',
        ...(result.change?.files || []).map((file) => `- ${file.path}`),
        end
      ].filter(Boolean).join('\n'),
      files: [],
      confirmNeedles: [`payloadId: ${result.change?.payloadId || id}`, end]
    };
  }

  if (result.kind === 'ideas') {
    const end = 'END_ITERA_IDEAS_REPORT';
    return {
      text: [
        'ITERA_IDEAS_REPORT_V1',
        `commandId: ${id}`,
        'status: applied',
        `appliedCount: ${result.appliedCount || 0}`,
        'failedCount: 0',
        `total: ${result.total || 0}`,
        `generatedAt: ${new Date().toISOString()}`,
        end
      ].join('\n'),
      files: [],
      confirmNeedles: [`commandId: ${id}`, end]
    };
  }

  const end = 'END_ITERA_TASKS_REPORT';
  const current = result.tasks?.find((task) => String(task.status || '').toLowerCase() === 'doing') || null;
  const next = result.tasks?.find((task) => String(task.status || 'todo').toLowerCase() === 'todo') || null;
  return {
    text: [
      'ITERA_TASKS_REPORT_V1',
      `commandId: ${id}`,
      'status: applied',
      `appliedCount: ${result.appliedCount || 0}`,
      'failedCount: 0',
      `total: ${result.total || 0}`,
      current ? `currentTaskId: ${current.id || ''}` : '',
      current ? `currentTaskTitle: ${current.title || ''}` : '',
      next ? `nextTaskId: ${next.id || ''}` : '',
      next ? `nextTaskTitle: ${next.title || ''}` : '',
      `generatedAt: ${new Date().toISOString()}`,
      end
    ].filter(Boolean).join('\n'),
    files: [],
    confirmNeedles: [`commandId: ${id}`, end]
  };
}

const MAX_EDIT_FAILURE_NEARBY_LINES = 5;

// editor-tools уже считает hint и похожие строки файла с номерами, но отчёт
// брал из ошибки только message и выбрасывал их. Именно эти строки отвечают
// на «а что тогда в файле есть», из-за чего повтор той же правки был вслепую.
function v2EditFailureDetailLines(error = {}) {
  const details = error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
    ? error.details
    : {};
  const failedIndex = Number(details.edit?.failedIndex);
  const matchCount = Number(details.matchCount);
  const matchLines = Array.isArray(details.matchLines) ? details.matchLines : [];
  const nearby = Array.isArray(details.nearby) ? details.nearby.slice(0, MAX_EDIT_FAILURE_NEARBY_LINES) : [];
  return [
    Number.isInteger(failedIndex) ? `failedOp: payload.ops[${failedIndex}]` : '',
    details.fieldName ? `field: ${details.fieldName}` : '',
    Number.isFinite(matchCount) ? `matchCount: ${matchCount}` : '',
    matchLines.length ? `matchLines: ${matchLines.join(', ')}` : '',
    details.hint ? `hint: ${details.hint}` : '',
    ...(nearby.length
      ? ['nearby (строки текущего файла):', ...nearby.map((item) => `  ${item.line}: ${String(item.text || '').trimEnd()}`)]
      : [])
  ].filter(Boolean);
}

// Разбор ошибки рендерит prompt-registry — тот же блок, что отдаёт pack=error
// странице оператора. Он идёт ПОСЛЕ end-маркера отчёта: структура отчёта и его
// confirmNeedles не меняются, а агент всё равно читает подсказку.
function v2FailureReportWithExplain(text = '', errorCommand = '', error = {}) {
  const explain = errorExplainText({
    errorReason: String(error?.message || error || '').replace(/\s+/g, ' ').trim(),
    errorCommand
  });
  return explain ? `${text}\n\n${explain}` : text;
}

function v2MutationFailureReport(record = {}, shape = {}, error = {}) {
  const kind = v2MutationKind(shape) || 'mutation';
  const id = String(shape.payload?.id || shape.payload?.payloadId || record.commandId || 'unknown');
  const markers = {
    edit: ['ITERA_EDIT_REPORT_V1', 'END_ITERA_EDIT_REPORT'],
    update: ['ITERA_APPLY_REPORT_V1', 'END_ITERA_APPLY_REPORT'],
    tasks: ['ITERA_TASKS_REPORT_V1', 'END_ITERA_TASKS_REPORT'],
    ideas: ['ITERA_IDEAS_REPORT_V1', 'END_ITERA_IDEAS_REPORT'],
    threads: ['ITERA_THREADS_REPORT_V1', 'END_ITERA_THREADS_REPORT']
  }[kind] || ['ITERA_V2_REPORT', 'END_ITERA_V2_REPORT'];
  const text = [
    markers[0],
    `id: ${id}`,
    `status: failed`,
    `error: ${String(error.message || error || 'Mutation failed.').replace(/\s+/g, ' ').trim()}`,
    error.code ? `code: ${error.code}` : '',
    ...(kind === 'edit' ? v2EditFailureDetailLines(error) : []),
    `generatedAt: ${new Date().toISOString()}`,
    markers[1]
  ].filter(Boolean).join('\n');
  return {
    text: v2FailureReportWithExplain(text, kind, error),
    files: [],
    confirmNeedles: [`id: ${id}`, markers[1]]
  };
}

function v2SmokeNoopRunnerRequest(record = {}, shape = {}) {
  const script = [
    'const result = {',
    '  ok: true,',
    "  executor: 'v2-runner-smoke',",
    '  commandId: ' + JSON.stringify(record.commandId || null) + ',',
    '  id: ' + JSON.stringify(shape.payload?.id || null) + ',',
    '  kind: ' + JSON.stringify(shape.kind || null) + ',',
    '  action: ' + JSON.stringify(shape.action || 'noop') + ',',
    '  at: new Date().toISOString()',
    '};',
    'console.log(JSON.stringify(result));'
  ].join('\n');
  return {
    commandId: record.commandId || record.id || null,
    command: 'node',
    args: ['-e', script],
    timeoutMs: 30000
  };
}

function v2TerminalExecutionIdentity(shape = {}, record = {}) {
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload) ? shape.payload : {};
  const requestId = String(
    record.terminalExecution?.requestId ||
    payload.id ||
    record.commandId ||
    record.id ||
    ''
  ).trim();
  if (!requestId) {
    throw new HttpError(400, 'Terminal command requires a durable requestId.', undefined, 'TERMINAL_REQUEST_ID_REQUIRED');
  }
  const executionId = String(record.terminalExecution?.executionId || '').trim() ||
    `terminal-${sha256(Buffer.from(requestId)).slice(0, 32)}`;
  return { requestId, executionId };
}

function v2TerminalRunnerRequest(shape = {}, record = {}) {
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload) ? shape.payload : {};
  return {
    commandId: payload.id || record.commandId || record.id || null,
    command: payload.command || payload.cmd,
    args: payload.args || payload.arguments,
    cwd: payload.cwd || payload.dir,
    timeoutMs: payload.timeoutMs || payload.timeout,
    stdin: payload.stdin
  };
}

function v2TerminalReportText(record = {}, shape = {}, runnerResult = {}) {
  const start = ['ITERA', 'TERMINAL', 'REPORT', 'V1'].join('_');
  const end = ['END', 'ITERA', 'TERMINAL', 'REPORT'].join('_');
  const result = runnerResult?.result && typeof runnerResult.result === 'object' ? runnerResult.result : {};
  const terminalError = result.error && typeof result.error === 'object' && !Array.isArray(result.error)
    ? result.error
    : null;
  const executionId = String(runnerResult.executionId || runnerResult.terminalExecution?.executionId || '').trim();
  const commandLine = [runnerResult.command || '', ...(runnerResult.args || [])].join(' ').trim();
  return [
    start,
    'id: ' + (shape.payload?.id || record.commandId || record.id || 'unknown'),
    'status: ' + (runnerResult.success === true ? 'success' : 'failed'),
    'exitCode: ' + (result.code ?? -1),
    'timedOut: ' + (result.timedOut === true),
    ...(terminalError ? [
      'error: ' + String(terminalError.message || terminalError.name || 'Terminal spawn failed.').replace(/\s+/g, ' ').trim().slice(0, 1000),
      ...(terminalError.code ? ['errorCode: ' + String(terminalError.code).trim().slice(0, 200)] : [])
    ] : []),
    'workspaceId: ' + (runnerResult.workspaceId || record.workspaceId || ''),
    'executionId: ' + executionId,
    'runtimeTarget: ' + (runnerResult.runtimeTarget || ''),
    'command: ' + commandLine,
    'durationMs: ' + (runnerResult.durationMs ?? null),
    'stdoutChars: ' + (result.stdoutChars ?? 0),
    'stdoutBytes: ' + (result.stdoutBytes ?? 0),
    'stdoutTruncated: ' + (result.stdoutTruncated === true),
    'stdout:',
    String(result.stdoutPreview || '').trimEnd(),
    'stderrChars: ' + (result.stderrChars ?? 0),
    'stderrBytes: ' + (result.stderrBytes ?? 0),
    'stderrTruncated: ' + (result.stderrTruncated === true),
    'stderr:',
    String(result.stderrPreview || '').trimEnd(),
    'fullOutput: context/request include terminal_output with executionId ' + executionId,
    'generatedAt: ' + (runnerResult.finishedAt || new Date().toISOString()),
    end
  ].join('\n');
}

function contextIncludeNames(request = {}) {
  const source = Array.isArray(request.include)
    ? request.include
    : protocolInlineList(request.include || '', { splitWhitespace: true });
  return new Set(source.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
}

const CONTEXT_INCLUDE_PACKS = Object.freeze({
  environment: 'environment',
  file_tree: 'file_tree',
  agent_instruction: 'reference'
});

function contextRequestedPromptPacks(request = {}) {
  const includes = contextIncludeNames(request);
  const supported = new Set(['task_queue', 'project_state', 'observability', 'terminal_output', ...Object.keys(CONTEXT_INCLUDE_PACKS)]);
  const unsupported = [...includes].filter((name) => !supported.has(name));
  if (unsupported.length) {
    throw new HttpError(
      400,
      `Unsupported context include${unsupported.length === 1 ? '' : 's'}: ${unsupported.join(', ')}. Supported includes: ${[...supported].join(', ')}.`,
      { unsupported, supported: [...supported] },
      'CONTEXT_INCLUDE_UNSUPPORTED'
    );
  }

  return [...includes]
    .filter((name) => CONTEXT_INCLUDE_PACKS[name])
    .map((name) => ({ section: name, pack: CONTEXT_INCLUDE_PACKS[name] }));
}

function contextTaskQueuePayload(tasks = [], taskQueueId = MAIN_TASK_QUEUE_ID) {
  const queueId = normalizeTaskQueueId(taskQueueId);
  const items = taskRecordsForQueue(tasks, queueId)
    .filter((task) => task && typeof task === 'object' && !Array.isArray(task));
  const activeTasks = items.filter((task) => !['done', 'parked'].includes(String(task.status || 'todo').toLowerCase()));
  const completedTasks = items.filter((task) => ['done', 'parked'].includes(String(task.status || '').toLowerCase()));
  const updatedAt = items.reduce((latest, task) => {
    const value = String(task.updatedAt || task.createdAt || '').trim();
    if (!value) return latest;
    return !latest || Date.parse(value) > Date.parse(latest) ? value : latest;
  }, null);
  const activeLimit = 20;
  const completedLimit = 10;

  return {
    ok: true,
    taskQueueId: queueId,
    updatedAt,
    total: items.length,
    activeCount: activeTasks.length,
    completedCount: completedTasks.length,
    nextPriorityTasks: activeTasks.slice(0, 5),
    activeTasks: activeTasks.slice(0, activeLimit),
    activeOverflowCount: Math.max(0, activeTasks.length - activeLimit),
    recentCompletedTasks: completedTasks.slice(-completedLimit).reverse()
  };
}

async function loadContextTaskQueue(store, workspaceId, taskQueueId = MAIN_TASK_QUEUE_ID) {
  return contextTaskQueuePayload(await store.listRecords(workspaceId, 'task'), taskQueueId);
}

function contextSectionText(name = '', value = {}) {
  const sectionName = String(name || '').trim();
  const begin = `<<<${['ITERA', 'SECTION', 'BEGIN'].join('_')}:${sectionName}>>>`;
  const end = `<<<${['ITERA', 'SECTION', 'END'].join('_')}:${sectionName}>>>`;
  const content = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return [
    `SECTION ${sectionName}`,
    begin,
    content,
    end
  ].join('\n');
}

function v2ContextSafeFilePart(value = '', fallback = 'context') {
  return String(value || fallback)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || fallback;
}

function v2ContextResponseText(execution = {}, request = {}) {
  const payload = execution.payload && typeof execution.payload === 'object' ? execution.payload : {};
  const files = Array.isArray(payload.files) ? payload.files : [];
  const taskQueue = payload.taskQueue && typeof payload.taskQueue === 'object' && !Array.isArray(payload.taskQueue)
    ? payload.taskQueue
    : null;
  const projectState = payload.projectState && typeof payload.projectState === 'object' && !Array.isArray(payload.projectState)
    ? payload.projectState
    : null;
  const contextSections = payload.contextSections && typeof payload.contextSections === 'object' && !Array.isArray(payload.contextSections)
    ? payload.contextSections
    : {};
  const requestId = String(payload.requestId || request.requestId || request.id || 'context');
  const projectId = String(payload.projectId || request.projectId || request.project || 'itera');
  const workspaceId = String(payload.workspaceId || request.workspaceId || request.workspace || '');
  const responseStart = ['ITERA', 'CONTEXT', 'RESPONSE', 'V2'].join('_');
  const responseEnd = ['END', 'ITERA', 'CONTEXT', 'RESPONSE'].join('_');
  const jsonBegin = ['<<<ITERA', 'JSON', 'BEGIN>>>'].join('_');
  const jsonEnd = ['<<<ITERA', 'JSON', 'END>>>'].join('_');
  const index = {
    schema: 'itera.context.v2',
    requestId,
    projectId,
    workspaceId,
    generatedAt: payload.generatedAt || new Date().toISOString(),
    requestedPaths: payload.requestedPaths || request.paths || request.files || [],
    sections: [taskQueue ? 'task_queue' : null, projectState ? 'project_state' : null, ...Object.keys(contextSections), 'source_files'].filter(Boolean),
    files: files.map((file) => ({
      path: file.path,
      ok: file.ok === true,
      language: file.language || 'text',
      chars: Number(file.chars || String(file.text || '').length) || 0,
      lines: Number(file.lines || 0) || 0,
      sha256: file.sha256 || null,
      error: file.error || null
    }))
  };
  const parts = [
    responseStart,
    `requestId: ${requestId}`,
    `project: ${projectId}`,
    `workspace: ${workspaceId}`,
    `generatedAt: ${index.generatedAt}`,
    `files: ${files.length}`,
    '',
    'INDEX_JSON',
    jsonBegin,
    JSON.stringify(index, null, 2),
    jsonEnd
  ];

  if (taskQueue) parts.push('', contextSectionText('task_queue', taskQueue));
  if (projectState) parts.push('', contextSectionText('project_state', projectState));
  for (const [name, value] of Object.entries(contextSections)) {
    if (String(value || '').trim()) parts.push('', contextSectionText(name, value));
  }

  for (const file of files) {
    const filePath = String(file.path || 'unknown');
    const fileBegin = `<<<${['ITERA', 'FILE', 'BEGIN'].join('_')}:${filePath}>>>`;
    const fileEnd = `<<<${['ITERA', 'FILE', 'END'].join('_')}:${filePath}>>>`;
    parts.push(
      '',
      `FILE ${filePath}`,
      `path: ${filePath}`,
      `language: ${file.language || 'text'}`,
      `chars: ${Number(file.chars || String(file.text || '').length) || 0}`,
      `lines: ${Number(file.lines || 0) || 0}`
    );
    if (file.sha256) parts.push(`sha256: ${file.sha256}`);
    if (file.error) parts.push(`error: ${String(file.error).replace(/\s+/g, ' ').trim()}`);
    parts.push(
      fileBegin,
      file.ok === true ? String(file.text || '') : `[Could not read file: ${file.error || 'unknown error'}]`,
      fileEnd
    );
  }

  parts.push('', responseEnd);
  return parts.join('\n');
}

async function v2ContextDeliveryReport(store, record = {}, shape = {}, route = {}, execution = {}) {

  const payload = execution.payload && typeof execution.payload === 'object' ? execution.payload : {};
  const request = execution.request && typeof execution.request === 'object' ? execution.request : shape.payload || {};
  const requestId = String(payload.requestId || request.requestId || request.id || shape.payload?.id || record.commandId || 'context');
  const projectId = String(payload.projectId || request.projectId || request.project || 'itera');
  const workspaceId = String(payload.workspaceId || route.workspaceId || '');
  const markerStart = ['ITERA', 'CONTEXT', 'ATTACHMENT', 'V1'].join('_');
  const markerEnd = ['END', 'ITERA', 'CONTEXT', 'ATTACHMENT'].join('_');
  let files = Array.isArray(payload.attachments) ? payload.attachments.slice() : [];

  if (execution.kind === 'context') {
    const content = v2ContextResponseText(execution, request);
    files = [{
      fileName: `itera-context-response-${v2ContextSafeFilePart(requestId)}.txt`,
      mimeType: 'text/plain;charset=utf-8',
      encoding: 'text',
      content,
      size: Buffer.byteLength(content, 'utf8')
    }];
    if (payload.terminalOutput && typeof payload.terminalOutput === 'object') {
      files.push(payload.terminalOutput);
    }
  }
  else if (payload.taskQueue) {
    const content = v2ContextResponseText({
      payload: {
        ...payload,
        files: [],
        attachments: []
      }
    }, request);
    files.push({
      fileName: `itera-context-task-queue-${v2ContextSafeFilePart(requestId)}.txt`,
      mimeType: 'text/plain;charset=utf-8',
      encoding: 'text',
      content,
      size: Buffer.byteLength(content, 'utf8')
    });
  }

  const inlineFiles = files.filter((file) => (
    file?.encoding === 'text' ||
    file?.encoding === 'base64' ||
    Object.prototype.hasOwnProperty.call(file || {}, 'content') ||
    Object.prototype.hasOwnProperty.call(file || {}, 'contentBase64')
  ));
  if (inlineFiles.length) {
    const storedInlineFiles = await saveContextAttachments(
      store.dataDir,
      requestId,
      inlineFiles.map((file) => ({
        fileName: file.fileName || file.name,
        mimeType: file.mimeType || file.type || 'application/octet-stream',
        contentBase64: file.contentBase64 || Buffer.from(String(file.content || ''), 'utf8').toString('base64')
      }))
    );
    let storedIndex = 0;
    files = files.map((file) => {
      const inline = (
        file?.encoding === 'text' ||
        file?.encoding === 'base64' ||
        Object.prototype.hasOwnProperty.call(file || {}, 'content') ||
        Object.prototype.hasOwnProperty.call(file || {}, 'contentBase64')
      );
      return inline ? storedInlineFiles[storedIndex++] : file;
    });
  }

  const names = files.map((file) => String(file.fileName || file.name || 'attachment')).filter(Boolean);
  const text = [
    markerStart,
    `requestId: ${requestId}`,
    `project: ${projectId}`,
    `workspace: ${workspaceId}`,
    `files: ${names.length}`,
    ...names.map((name, index) => `file${index + 1}: ${name}`),
    `generatedAt: ${payload.generatedAt || new Date().toISOString()}`,
    execution.kind === 'attach'
      ? 'note: Requested workspace file(s) are attached as original file attachments.'
      : 'note: Context response is attached as file attachment(s). Use the attached file(s) as the source of truth.',
    markerEnd
  ].join('\n');

  return {
    text,
    files,
    confirmNeedles: [markerStart, `requestId: ${requestId}`, markerEnd]
  };
}

function v2ContextFailureReport(record = {}, shape = {}, errorMessage = '') {
  const requestId = String(shape.payload?.requestId || shape.payload?.id || record.commandId || 'context');
  const markerStart = ['ITERA', 'CONTEXT', 'ERROR', 'V1'].join('_');
  const markerEnd = ['END', 'ITERA', 'CONTEXT', 'ERROR'].join('_');
  return {
    text: [
      markerStart,
      `requestId: ${requestId}`,
      'status: failed',
      `error: ${String(errorMessage || 'Context request failed.').replace(/\s+/g, ' ').trim()}`,
      `generatedAt: ${new Date().toISOString()}`,
      markerEnd
    ].join('\n'),
    files: [],
    confirmNeedles: [`requestId: ${requestId}`, markerEnd]
  };
}

function v2SmokeNoopReportText(record = {}, shape = {}, runnerResult = {}) {
  const start = ['ITERA', 'V2', 'REPORT'].join('_');
  const end = ['END', 'ITERA', 'V2', 'REPORT'].join('_');
  const fence = String.fromCharCode(96).repeat(3);
  const stdout = String(runnerResult?.result?.stdout || '').trim();
  const stderr = String(runnerResult?.result?.stderr || '').trim();
  return [
    start,
    'id: ' + (shape.payload?.id || record.commandId || record.id || 'unknown'),
    'status: done',
    'kind: smoke',
    'action: noop',
    '',
    'Runtime execution:',
    '- success: ' + (runnerResult.success === true),
    '- command: ' + [runnerResult.command || '', ...(runnerResult.args || [])].join(' ').trim(),
    '- durationMs: ' + (runnerResult.durationMs ?? null),
    '',
    stdout ? 'stdout:' : '',
    stdout ? fence : '',
    stdout,
    stdout ? fence : '',
    stderr ? 'stderr:' : '',
    stderr ? fence : '',
    stderr,
    stderr ? fence : '',
    end
  ].filter((line) => line !== '').join('\n');
}

// Отчёт строится и тогда, когда команду не удалось разобрать, поэтому kind
// достаётся best-effort: нет — разбор просто выйдет без шаблона команды.
function v2FailedCommandKind(record = {}) {
  try {
    return normalizeV2CommandKind(v2CommandPayloadFromRecord(record).kind);
  } catch {
    return '';
  }
}

function v2GenericFailureReport(record = {}, errorInput = '') {
  const start = ['ITERA', 'V2', 'REPORT'].join('_');
  const end = ['END', 'ITERA', 'V2', 'REPORT'].join('_');
  const commandId = String(record.commandId || record.activityId || record.id || 'unknown').trim();
  const error = String(errorInput?.message || errorInput || 'V2 command execution failed.').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const code = String(errorInput?.code || '').trim();
  const text = [start, `id: ${commandId}`, 'status: failed', `error: ${error}`, code ? `code: ${code}` : '', end].filter(Boolean).join('\n');
  return {
    text: v2FailureReportWithExplain(text, v2FailedCommandKind(record), errorInput),
    files: [],
    confirmNeedles: [`id: ${commandId}`, 'status: failed', end]
  };
}

async function failV2QueuedCommand(runtime, route = {}, record = {}, errorInput = '', report = null) {
  const { store } = runtime;
  const errorMessage = String(errorInput?.message || errorInput || 'V2 command execution failed.').slice(0, 1000);
  const failureReport = report && typeof report === 'object'
    ? report
    : v2GenericFailureReport(record, errorInput);
  const saved = await saveV2ActivityWithDelivery(
    store,
    route,
    v2CommandRecordWithExecutionStatus(record, 'failed', { error: errorMessage }),
    failureReport
  );
  const failed = saved.activity;
  const delivery = saved.payload;
  await store.emit('activity.v2.command.failed', {
    workspaceId: route.workspaceId,
    activityId: failed.id,
    commandId: failed.commandId,
    deliveryId: delivery ? delivery.deliveryId : null,
    session: route.session,
    binding: route.binding
  });
  return { ok: true, failed: true, commandId: failed.commandId, activity: failed, delivery };
}

async function completeV2RunnerCommand(runtime, route = {}, record = {}, shape = {}, runnerResult = {}, executionLabel = 'terminal') {
  const { store } = runtime;
  const succeeded = runnerResult.success === true;
  const executionStatus = succeeded ? 'done' : 'failed';
  const terminal = v2CommandIsTerminal(shape);
  const reportText = terminal
    ? v2TerminalReportText(record, shape, runnerResult)
    : v2SmokeNoopReportText(record, shape, runnerResult);
  const reportId = String(shape.payload?.id || record.commandId || '').trim();
  const reportEndMarker = terminal ? 'END_ITERA_TERMINAL_REPORT' : 'END_ITERA_V2_REPORT';
  const report = {
    text: reportText,
    files: [],
    confirmNeedles: [reportId ? 'id: ' + reportId : '', reportEndMarker].filter(Boolean)
  };
  const saved = await saveV2ActivityWithDelivery(
    store,
    route,
    v2CommandRecordWithExecutionStatus(record, executionStatus, {
      error: succeeded ? null : 'Runtime ' + executionLabel + ' command failed.',
      terminalExecution: runnerResult.terminalExecution || null
    }),
    report
  );
  const completed = saved.activity;
  const delivery = saved.payload;
  await store.emit(`activity.v2.command.${executionStatus}`, {
    workspaceId: route.workspaceId,
    activityId: completed.id,
    commandId: completed.commandId,
    deliveryId: delivery ? delivery.deliveryId : null,
    executionId: runnerResult.executionId || null,
    executionState: runnerResult.executionState || null,
    session: route.session,
    binding: route.binding
  });
  return {
    ok: true,
    failed: !succeeded,
    commandId: completed.commandId,
    activity: completed,
    delivery,
    runner: runnerResult
  };
}

function v2ThreadReplyMatchesPendingMessage(shape = {}, message = {}) {
  const kind = String(shape.kind || '').trim().toLowerCase();
  const action = String(shape.action || '').trim().toLowerCase();
  const payload = shape.payload && typeof shape.payload === 'object' && !Array.isArray(shape.payload)
    ? shape.payload
    : {};

  return (
    kind === 'threads' &&
    action === 'reply' &&
    String(payload.threadId || '').trim() === String(message.threadId || '').trim() &&
    String(payload.replyToMessageId || '').trim() === String(message.id || '').trim()
  );
}

async function pendingDeliveredThreadMessagesForRoute(runtime = {}, route = {}) {
  const store = runtime.store;
  if (!store || typeof store.listThreadMessages !== 'function') return [];

  const workspaceId = String(route.workspaceId || '').trim();
  const providerId = String(route.session?.providerId || route.binding?.providerId || '').trim();
  const sessionKey = String(route.session?.sessionKey || route.binding?.sessionKey || '').trim();
  if (!workspaceId || !providerId || !sessionKey) return [];

  const messages = await store.listThreadMessages(workspaceId);
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => (
      message?.role === 'user' &&
      message?.state === 'delivered' &&
      String(message.providerId || '').trim() === providerId &&
      String(message.sessionKey || '').trim() === sessionKey
    ))
    .sort((left, right) => {
      const leftTime = Date.parse(String(left?.createdAt || '')) || 0;
      const rightTime = Date.parse(String(right?.createdAt || '')) || 0;
      return leftTime - rightTime || String(left?.id || '').localeCompare(String(right?.id || ''));
    });
}

async function assertV2ThreadReplyPriority(runtime = {}, route = {}, shape = {}) {
  const pending = await pendingDeliveredThreadMessagesForRoute(runtime, route);
  if (!pending.length) return null;

  const addressed = pending.find((message) => v2ThreadReplyMatchesPendingMessage(shape, message));
  if (addressed) return addressed;

  const target = pending[0];
  throw new HttpError(
    409,
    `Addressed Thread message ${target.id} must be answered before any other command in this session.`,
    {
      threadId: target.threadId,
      replyToMessageId: target.id,
      pendingCount: pending.length,
      providerId: target.providerId,
      sessionKey: target.sessionKey
    },
    'THREAD_REPLY_REQUIRED'
  );
}

function workspaceSnapshotChanged(before = {}, after = {}) {
  return String(before.head || '') !== String(after.head || '') ||
    String(before.fingerprint || '') !== String(after.fingerprint || '');
}

function workspaceSnapshotDeltaPaths(before = {}, after = {}) {
  const beforeEntries = before.entries && typeof before.entries === 'object' ? before.entries : {};
  const afterEntries = after.entries && typeof after.entries === 'object' ? after.entries : {};
  return [...new Set([...Object.keys(beforeEntries), ...Object.keys(afterEntries)])]
    .filter((filePath) => beforeEntries[filePath] !== afterEntries[filePath])
    .sort();
}

async function resolveWorkspaceLifecycleAdapter(runtime, workspace, project) {
  if (typeof runtime.workspaceLifecycleAdapterForWorkspace === 'function') {
    const adapter = await runtime.workspaceLifecycleAdapterForWorkspace(workspace, project);
    if (adapter?.git) return adapter;
  }
  throw new HttpError(
    500,
    `Workspace lifecycle adapter is not configured for ${workspace?.id || project?.workspaceId || '(unknown)'}.`,
    { workspaceId: workspace?.id || project?.workspaceId || null },
    'WORKSPACE_LIFECYCLE_ADAPTER_MISSING'
  );
}

async function captureWorkspaceCommandLifecycle(runtime, route = {}) {
  const workspace = runtime.workspaceRegistry.get(route.workspaceId);
  const mode = String(workspace?.runner?.mode || '').trim().toLowerCase();
  if (mode !== 'container') {
    return { skipped: true, reason: 'workspace-git-lifecycle-requires-container', workspaceId: route.workspaceId };
  }

  const project = runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID);
  const adapter = await resolveWorkspaceLifecycleAdapter(runtime, workspace, project);
  const before = await adapter.git.snapshot();
  if (!before?.ok) {
    throw new HttpError(
      409,
      `Cannot establish Git workspace state before Gate command: ${before?.reason || 'snapshot failed'}.`,
      { workspaceId: route.workspaceId, git: before || null },
      'WORKSPACE_GIT_SNAPSHOT_FAILED'
    );
  }
  return { skipped: false, workspaceId: route.workspaceId, adapter, before };
}

async function workspaceCommandLifecycleFromRecord(runtime, route = {}, record = {}) {
  const stored = record.workspaceLifecycle && typeof record.workspaceLifecycle === 'object'
    ? record.workspaceLifecycle
    : null;
  if (!stored) return captureWorkspaceCommandLifecycle(runtime, route);
  if (stored.skipped === true) {
    return {
      skipped: true,
      reason: stored.reason || 'workspace-git-lifecycle-requires-container',
      workspaceId: route.workspaceId
    };
  }
  if (!stored.before || typeof stored.before !== 'object') {
    throw new HttpError(
      409,
      'Running Gate command has no durable workspace baseline.',
      { workspaceId: route.workspaceId, commandId: record.commandId || null },
      'WORKSPACE_LIFECYCLE_BASELINE_MISSING'
    );
  }
  const workspace = runtime.workspaceRegistry.get(route.workspaceId);
  const project = runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID);
  const adapter = await resolveWorkspaceLifecycleAdapter(runtime, workspace, project);
  return { skipped: false, workspaceId: route.workspaceId, adapter, before: stored.before };
}

async function finalizeWorkspaceCommandLifecycle(runtime, route = {}, lifecycle = {}) {
  if (lifecycle?.skipped === true) return { changed: false, skipped: true, reason: lifecycle.reason || 'skipped' };
  const git = lifecycle?.adapter?.git;
  if (!git) throw new HttpError(500, 'Workspace GitPort is missing.', undefined, 'WORKSPACE_GIT_PORT_MISSING');

  const after = await git.snapshot();
  if (!after?.ok) {
    throw new HttpError(
      409,
      `Cannot establish workspace state after Gate command: ${after?.reason || 'snapshot failed'}.`,
      { workspaceId: route.workspaceId, snapshot: after || null },
      'WORKSPACE_SNAPSHOT_FAILED'
    );
  }
  if (!workspaceSnapshotChanged(lifecycle.before, after)) {
    return { changed: false, workspaceId: route.workspaceId, before: lifecycle.before, after };
  }

  const deltaPaths = workspaceSnapshotDeltaPaths(lifecycle.before, after);
  validateGateRuntimeChange(runtime, route.workspaceId, deltaPaths);
  const headChanged = String(lifecycle.before.head || '') !== String(after.head || '');
  const workspace = runtime.workspaceRegistry.get(route.workspaceId);
  const arenaOwnedPreview = String(workspace?.runner?.preview?.owner || '').trim().toLowerCase() === 'arena';

  if (arenaOwnedPreview && headChanged && deltaPaths.length === 0) {
    return {
      changed: false,
      skipped: true,
      reason: 'arena-owned-head-shift',
      workspaceId: route.workspaceId,
      before: lifecycle.before,
      after,
      ownership: 'arena'
    };
  }

  const previewApp = await runtime.runtimeOrchestrator.afterApply(route.workspaceId);
  return {
    changed: true,
    workspaceId: route.workspaceId,
    paths: deltaPaths,
    before: lifecycle.before,
    after,
    previewApp,
    ownership: 'itera-gate-command-window'
  };
}

async function executeV2QueuedCommand(runtime, route = {}, record = {}) {
  let shape;
  try {
    shape = v2CommandExecutionShape(record);
  } catch (error) {
    return failV2QueuedCommand(runtime, route, record, error);
  }

  const terminal = v2CommandIsTerminal(shape);
  const context = v2CommandIsContext(shape);
  const mutation = v2MutationKind(shape);
  const smokeNoop = v2CommandIsSmokeNoop(shape);
  if (!terminal && !context && !mutation && !smokeNoop) {
    return failV2QueuedCommand(
      runtime,
      route,
      record,
      'Unsupported command executor: marker=' + (shape.marker || '(missing)') + ', kind=' + (shape.kind || '(missing)') + ', action=' + (shape.action || '(missing)')
    );
  }

  try {
    await assertV2ThreadReplyPriority(runtime, route, shape);
  } catch (error) {
    return failV2QueuedCommand(runtime, route, record, error);
  }

  const executionLabel = context
    ? 'context'
    : mutation || (terminal ? 'terminal' : 'smoke/noop');
  const { store } = runtime;
  const terminalIdentity = terminal ? v2TerminalExecutionIdentity(shape, record) : null;
  const running = await saveV2ActivityRecord(store, route, v2CommandRecordWithExecutionStatus(record, 'running', {
    detail: executionLabel + ' execution started.',
    terminalExecution: terminalIdentity ? {
      ...terminalIdentity,
      state: 'queued',
      workerPid: null,
      childPid: null,
      queuedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    } : null
  }));
  await store.emit('activity.v2.command.running', {
    workspaceId: route.workspaceId,
    activityId: running.id,
    commandId: running.commandId,
    session: route.session,
    binding: route.binding
  });

  if (mutation) {
    let execution;
    try {
      execution = await executeV2Mutation(runtime, route, shape);
    } catch (error) {
      return failV2QueuedCommand(
        runtime,
        route,
        running,
        error.message,
        v2MutationFailureReport(running, shape, error)
      );
    }

    const silent = execution.kind === 'threads';
    const mutationReport = silent ? null : v2MutationSuccessReport(running, shape, execution);
    const saved = await saveV2ActivityWithDelivery(
      store,
      route,
      v2CommandRecordWithExecutionStatus(running, 'done', silent
        ? { detail: 'Thread reply stored in Gate.' }
        : {}),
      mutationReport,
      execution.deployPlan
    );
    const completed = saved.activity;
    const delivery = silent ? null : saved.payload;
    await store.emit('activity.v2.command.done', {
      workspaceId: route.workspaceId,
      activityId: completed.id,
      commandId: completed.commandId,
      deliveryId: delivery ? delivery.deliveryId : null,
      mutation,
      silent,
      session: route.session,
      binding: route.binding
    });
    return {
      ok: true,
      failed: false,
      commandId: completed.commandId,
      activity: completed,
      delivery,
      mutation: execution
    };
  }

  if (context) {
    let execution;
    try {
      execution = await executeProjectContext(runtime, route, {
        ...(shape.payload && typeof shape.payload === 'object' ? shape.payload : {}),
        kind: shape.kind,
        action: shape.action,
        id: shape.payload?.id || shape.payload?.requestId || running.commandId,
        requestId: shape.payload?.requestId || shape.payload?.id || running.commandId,
        projectId: runtime.workspaceRegistry.registryForWorkspace(route.workspaceId).get(CANONICAL_PROJECT_ID).id
      });
    } catch (error) {
      return failV2QueuedCommand(
        runtime,
        route,
        running,
        error.message,
        v2ContextFailureReport(running, shape, error.message)
      );
    }

    const contextReport = await v2ContextDeliveryReport(store, running, shape, route, execution);
    const saved = await saveV2ActivityWithDelivery(
      store,
      route,
      v2CommandRecordWithExecutionStatus(running, 'done'),
      contextReport
    );
    const completed = saved.activity;
    const delivery = saved.payload;
    await store.emit('activity.v2.command.done', {
      workspaceId: route.workspaceId,
      activityId: completed.id,
      commandId: completed.commandId,
      deliveryId: delivery ? delivery.deliveryId : null,
      session: route.session,
      binding: route.binding
    });
    return {
      ok: true,
      failed: false,
      commandId: completed.commandId,
      activity: completed,
      delivery,
      context: execution.payload
    };
  }

  let runnerResult;
  let runnerRecord = running;
  try {
    const runnerRequest = terminal ? {
      ...v2TerminalRunnerRequest(shape, running),
      ...v2TerminalExecutionIdentity(shape, running)
    } : v2SmokeNoopRunnerRequest(running, shape);
    runnerResult = await executeTerminalInRuntime(runtime, route, runnerRequest, {
      onJob: async (job) => {
        runnerRecord = await saveV2ActivityRecord(store, route, v2CommandRecordWithExecutionStatus(runnerRecord, 'running', {
          detail: `Runtime terminal execution ${job.state || 'running'}.`,
          terminalExecution: terminalExecutionSnapshot(job)
        }));
      }
    });
  } catch (error) {
    return failV2QueuedCommand(runtime, route, runnerRecord, error.message);
  }

  return completeV2RunnerCommand(runtime, route, runnerRecord, shape, runnerResult, executionLabel);
}

async function processV2QueuedCommandUnlocked(runtime, route = {}, record = {}) {
  let lifecycle;
  try {
    lifecycle = await workspaceCommandLifecycleFromRecord(runtime, route, record);
  } catch (error) {
    return failV2QueuedCommand(runtime, route, record, error.message);
  }

  const preparedRecord = record.workspaceLifecycle
    ? record
    : await saveV2ActivityRecord(runtime.store, route, {
        ...record,
        workspaceLifecycle: lifecycle.skipped === true
          ? { skipped: true, reason: lifecycle.reason || 'skipped', capturedAt: new Date().toISOString() }
          : { skipped: false, before: lifecycle.before, capturedAt: new Date().toISOString() }
      });

  let result;
  try {
    result = await executeV2QueuedCommand(runtime, route, preparedRecord);
  } catch (error) {
    // A malformed recovered command must not take down Gate itself. In
    // particular, oversized inline context attachments can fail while the
    // delivery report is being built, outside the executor's inner catches.
    return failV2QueuedCommand(runtime, route, preparedRecord, error?.message || String(error));
  }
  let workspaceChange;
  try {
    workspaceChange = await finalizeWorkspaceCommandLifecycle(runtime, route, lifecycle, {
      commandId: result?.commandId || preparedRecord.commandId || preparedRecord.id,
      summary: preparedRecord.summary || preparedRecord.detail || preparedRecord.commandId || preparedRecord.id
    });
  } catch (error) {
    if (error?.code === 'GATE_RUNTIME_SYNTAX_INVALID') {
      return failV2QueuedCommand(runtime, route, result?.activity || preparedRecord, error.message);
    }
    // Lifecycle finalization is post-execution bookkeeping: snapshot the
    // workspace, then refresh the preview if files moved. When the command
    // itself already finished and produced a report, failing the whole activity
    // here rewrote a completed record as `failed` and replaced the real
    // terminal output with a generic error — so the agent re-ran work that had
    // in fact succeeded. A bookkeeping failure must never erase a finished
    // execution; degrade to a recorded warning and keep the real report.
    const executionStatus = String(result?.activity?.executionStatus || '').trim();
    // The report body lives on the canonical Delivery, not on the Activity.
    const finishedWithReport = ['done', 'failed'].includes(executionStatus)
      && Boolean(result?.delivery?.text);
    if (!finishedWithReport) {
      return failV2QueuedCommand(runtime, route, result?.activity || preparedRecord, error.message);
    }
    workspaceChange = {
      changed: false,
      finalized: false,
      workspaceId: route.workspaceId,
      error: String(error?.message || error || 'Workspace lifecycle finalization failed.').slice(0, 1000),
      code: String(error?.code || '').trim() || null
    };
    await runtime.store.emit('activity.v2.command.lifecycle-unfinalized', {
      workspaceId: route.workspaceId,
      activityId: result?.activity?.id || null,
      commandId: result?.activity?.commandId || null,
      executionStatus,
      error: workspaceChange.error,
      code: workspaceChange.code,
      session: route.session,
      binding: route.binding
    });
  }

  if (!result || typeof result !== 'object') return result;
  result.workspaceChange = workspaceChange;
  if (result.mutation && typeof result.mutation === 'object') {
    result.mutation.workspaceChange = workspaceChange;
    if (workspaceChange.previewApp) result.mutation.previewApp = workspaceChange.previewApp;
  }
  // Lifecycle bookkeeping is known only after execution, so the Activity is
  // saved once more with it. The Delivery is canonical and already written —
  // this save must never touch it.
  if (result.activity && typeof result.activity === 'object') {
    result.activity = await saveV2ActivityRecord(runtime.store, route, {
      ...result.activity,
      workspaceChange
    });
  }
  return result;
}


async function withWorkspaceCommandLock(runtime = {}, workspaceId, operation) {
  if (!(runtime.workspaceCommandLocks instanceof Map)) runtime.workspaceCommandLocks = new Map();
  const key = String(workspaceId || '').trim();
  if (!key) return operation();

  const previous = runtime.workspaceCommandLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  runtime.workspaceCommandLocks.set(key, current);
  await previous.catch(() => null);

  try {
    return await operation();
  } finally {
    release();
    if (runtime.workspaceCommandLocks.get(key) === current) runtime.workspaceCommandLocks.delete(key);
  }
}

async function processV2QueuedCommand(runtime, route = {}, record = {}) {
  return withWorkspaceCommandLock(
    runtime,
    route.workspaceId,
    () => processV2QueuedCommandUnlocked(runtime, route, record)
  );
}

async function processV2PendingCommands(runtime, route = {}, options = {}) {
  const { store } = runtime;
  const limit = Math.max(1, Math.min(Number(options.limit || 20) || 20, 100));
  const queued = await store.listQueuedV2CommandRecords(
    route.workspaceId,
    activitySessionScope(route).sessionScopeKey,
    limit
  );
  const results = [];
  for (const record of queued) results.push(await processV2QueuedCommand(runtime, route, record));
  return {
    ok: true,
    workspaceId: route.workspaceId,
    queuedCount: queued.length,
    processedCount: results.length,
    failedCount: results.filter((item) => item.failed === true).length,
    deliveries: results.map((item) => item.delivery).filter(Boolean),
    activities: results.map((item) => item.activity).filter(Boolean),
    results
  };
}

async function processV2IngestedCommand(runtime, route = {}, record = {}) {
  const queued = record?.activityType === 'v2-command' && record?.executionStatus === 'queued';
  if (!queued) {
    return {
      ok: true,
      workspaceId: route.workspaceId,
      queuedCount: 0,
      processedCount: 0,
      failedCount: 0,
      deliveries: [],
      activities: [],
      results: []
    };
  }

  const result = await processV2QueuedCommand(runtime, route, record);
  return {
    ok: true,
    workspaceId: route.workspaceId,
    queuedCount: 1,
    processedCount: 1,
    failedCount: result.failed === true ? 1 : 0,
    deliveries: result.delivery ? [result.delivery] : [],
    activities: result.activity ? [result.activity] : [],
    results: [result]
  };
}

function storedActivityRoute(sessionBindings, workspaceId, record = {}) {
  const session = record.session && typeof record.session === 'object' && !Array.isArray(record.session)
    ? record.session
    : {};
  const binding = record.binding && typeof record.binding === 'object' && !Array.isArray(record.binding)
    ? record.binding
    : {};
  const providerId = String(record.providerId || session.providerId || binding.providerId || '').trim();
  const sessionKey = String(record.sessionKey || session.sessionKey || binding.sessionKey || '').trim();
  if (!providerId || !sessionKey) return null;

  const identity = {
    providerId,
    sessionKey,
    title: session.title || binding.title || null,
    url: session.url || binding.url || null
  };
  return {
    workspaceId,
    session: identity,
    binding: sessionBindings?.resolve?.(identity) || binding || {
      providerId,
      sessionKey,
      workspaceId
    }
  };
}

function trackTerminalRecovery(runtime = {}, promise) {
  if (!runtime.terminalRecoveryPromises) runtime.terminalRecoveryPromises = new Set();
  runtime.terminalRecoveryPromises.add(promise);
  promise.finally(() => runtime.terminalRecoveryPromises.delete(promise));
  return promise;
}

async function recoverTerminalCommand(runtime, route = {}, record = {}, shape = {}) {
  const { store } = runtime;
  const lifecycle = await workspaceCommandLifecycleFromRecord(runtime, route, record);
  let runnerRecord = record;
  const runnerRequest = {
    ...v2TerminalRunnerRequest(shape, record),
    ...v2TerminalExecutionIdentity(shape, record)
  };
  const runnerResult = await executeTerminalInRuntime(runtime, route, runnerRequest, {
    resumeOnly: true,
    onJob: async (job) => {
      runnerRecord = await saveV2ActivityRecord(store, route, v2CommandRecordWithExecutionStatus(runnerRecord, 'running', {
        detail: `Recovered runtime terminal execution ${job.state || 'running'}.`,
        terminalExecution: terminalExecutionSnapshot(job)
      }));
    }
  });
  const workspaceChange = await finalizeWorkspaceCommandLifecycle(runtime, route, lifecycle, {
    commandId: runnerRecord.commandId || record.commandId || record.id,
    summary: record.summary || record.detail || record.commandId || record.id
  });
  runnerResult.workspaceChange = workspaceChange;
  const result = await completeV2RunnerCommand(runtime, route, runnerRecord, shape, runnerResult, 'terminal');
  // The Delivery was written by completeV2RunnerCommand and stays untouched here.
  if (result?.activity) {
    result.activity = await saveV2ActivityRecord(store, route, {
      ...result.activity,
      workspaceChange
    });
  }
  result.workspaceChange = workspaceChange;
  return result;
}

async function recoverInterruptedV2Commands(runtime = {}) {
  const { workspaceRegistry, sessionBindings, store } = runtime;
  if (!workspaceRegistry || !store || typeof store.listRecords !== 'function') return [];

  const results = [];
  for (const workspace of workspaceRegistry.listPublic()) {
    const workspaceId = String(workspace?.id || '').trim();
    if (!workspaceId) continue;

    const candidates = await store.listUnfinishedV2CommandRecords(workspaceId);
    const recoverable = candidates.filter((record) => (
      record?.activityType === 'v2-command' &&
      ['queued', 'running'].includes(record?.executionStatus)
    ));

    for (const record of recoverable) {
      const route = storedActivityRoute(sessionBindings, workspaceId, record);
      if (!route) {
        results.push({ commandId: record.commandId || null, recovered: false, reason: 'session-missing' });
        continue;
      }

      let shape;
      try {
        shape = v2CommandExecutionShape(record);
      } catch (error) {
        const failed = await failV2QueuedCommand(runtime, route, record, error.message);
        results.push({ commandId: record.commandId || null, recovered: false, failed: true, result: failed });
        continue;
      }

      if (record.executionStatus === 'running' && v2CommandIsTerminal(shape)) {
        const identity = v2TerminalExecutionIdentity(shape, record);
        const recoveryRecord = record.terminalExecution?.executionId
          ? record
          : await saveV2ActivityRecord(store, route, v2CommandRecordWithExecutionStatus(record, 'running', {
              detail: 'Recovered deterministic runtime execution identity after Gate restart.',
              terminalExecution: {
                ...identity,
                state: 'queued',
                workerPid: null,
                childPid: null,
                queuedAt: record.updatedAt || new Date().toISOString(),
                updatedAt: new Date().toISOString()
              }
            }));

        const recovery = trackTerminalRecovery(runtime, recoverTerminalCommand(runtime, route, recoveryRecord, shape).catch(async (error) => {
          return failV2QueuedCommand(
            runtime,
            route,
            recoveryRecord,
            `Could not recover runtime terminal execution ${identity.executionId}: ${error.message}`
          );
        }));
        results.push({
          commandId: record.commandId || null,
          executionId: identity.executionId,
          recovered: true,
          failed: false,
          monitoring: true,
          recovery
        });
        continue;
      }

      const queued = record.executionStatus === 'queued'
        ? record
        : await saveV2ActivityRecord(store, route, v2CommandRecordWithExecutionStatus(record, 'queued', {
            detail: 'Recovered after Gate restart.'
          }));
      const result = await processV2QueuedCommand(runtime, route, queued);
      results.push({ commandId: record.commandId || null, recovered: true, failed: result.failed === true, result });
    }
  }

  if (results.length) {
    await store.emit('activity.v2.recovery.completed', {
      workspaceId: 'itera-core',
      interruptedCount: results.length,
      recoveredCount: results.filter((item) => item.recovered === true).length,
      failedCount: results.filter((item) => item.failed === true).length,
      results: results.map((item) => ({
        commandId: item.commandId,
        recovered: item.recovered,
        failed: item.failed === true,
        reason: item.reason || null,
        executionId: item.executionId || null,
        monitoring: item.monitoring === true
      }))
    });
  }

  return results;
}

function activityStreamSend(ws, value = {}) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(value));
  return true;
}

async function attachActivityStreamConnection(runtime, ws, route = {}) {
  const { store } = runtime;
  let closed = false;
  let snapshotSent = false;
  let heartbeat = null;
  const bufferedUpdates = [];

  const recordKey = (record = {}) => String(record.id || record.activityId || '').trim();
  const recordVersion = (record = {}) => {
    const numeric = Number(record.updatedAtMs || record.createdAtMs || 0) || 0;
    if (numeric) return numeric;
    return Date.parse(String(record.updatedAt || record.createdAt || '')) || 0;
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    store.off('event', onEvent);
  };
  const onEvent = (event = {}) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    const workspaceId = String(event?.payload?.workspaceId || event?.workspaceId || '').trim();
    if (
      workspaceId !== route.workspaceId ||
      !['activity.v2.record.saved', 'activity.v2.record.removed'].includes(event.type)
    ) return;

    const candidate = event?.payload?.activity;
    const item = activityRecordsForRoute(candidate ? [candidate] : [], route)[0] || null;
    if (event.type === 'activity.v2.record.saved' && !item) return;

    const message = event.type === 'activity.v2.record.removed'
      ? {
          type: 'activity.removed',
          workspaceId: route.workspaceId,
          event: {
            id: event.id || null,
            type: event.type,
            at: event.at || null
          },
          activityId: event?.payload?.activityId || null
        }
      : {
          type: 'activity.updated',
          workspaceId: route.workspaceId,
          event: {
            id: event.id || null,
            type: event.type,
            at: event.at || null
          },
          item
        };
    if (!snapshotSent) bufferedUpdates.push(message);
    else activityStreamSend(ws, message);
  };

  heartbeat = setInterval(() => {
    activityStreamSend(ws, { type: 'activity.ping', at: new Date().toISOString() });
  }, 30_000);
  store.on('event', onEvent);
  ws.on('close', cleanup);
  ws.on('error', cleanup);

  try {
    const snapshot = await activityStreamSnapshot(store, route);
    if (closed) return;
    activityStreamSend(ws, snapshot);

    const snapshotVersions = new Map(
      (Array.isArray(snapshot.activityRecords) ? snapshot.activityRecords : [])
        .map((record) => [recordKey(record), recordVersion(record)])
        .filter(([key]) => key)
    );
    snapshotSent = true;

    for (const message of bufferedUpdates) {
      const key = recordKey(message.item);
      const snapshotVersion = snapshotVersions.get(key) || 0;
      if (recordVersion(message.item) < snapshotVersion) continue;
      activityStreamSend(ws, message);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function handlePreviewUpgrade(runtime, request, socket, head = Buffer.alloc(0)) {
  const url = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
  const pathname = decodeURIComponent(url.pathname);
  const match = pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
  if (!match) throw new HttpError(404, 'Unknown preview WebSocket path.', undefined, 'PREVIEW_NOT_FOUND');

  const workspaceId = String(match[1] || '').trim();
  const rest = match[2] || '/';
  const { runner } = publicPreviewWorkspace(runtime.workspaceRegistry, workspaceId);
  if (runner.app.enabled !== true) {
    throw new HttpError(
      404,
      'This public preview has no WebSocket application.',
      { workspaceId },
      'PREVIEW_WEBSOCKET_UNAVAILABLE'
    );
  }

  const targetUrl = runnerAppProxyUrl(runner, `${rest}${url.search}`);
  if (!targetUrl) {
    throw new HttpError(502, 'Workspace runner URL is missing.', { workspaceId }, 'RUNNER_URL_MISSING');
  }
  await proxyWebSocketUpgrade({ request, socket, head, targetUrl });
}

async function handleActivityStreamUpgrade(runtime, request, socket, head = Buffer.alloc(0), activityWss = null) {
  const { sessionBindings, auth } = runtime;
  const url = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
  const pathname = decodeURIComponent(url.pathname);
  if (pathname !== '/api/v2/activity/stream') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  auth.assertAuthorized(websocketAuthorizationHeader(request, url));
  const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
  const wss = activityWss || new WebSocketServer({ noServer: true });
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request, route);
  });
}

async function runtimeStateForRoute(store, route = {}) {
  const workspaceId = String(route?.workspaceId || 'itera-core').trim() || 'itera-core';
  try {
    const state = await store.getRuntimeState(workspaceId);
    return {
      ok: true,
      ...state,
    };
  } catch (error) {
    return {
      ok: false,
      schema: 'itera.runtime-state.v1',
      workspaceId,
      error: error.message,
    };
  }
}

function normalizeTerminalExecRequest(body = {}) {
  const command = cleanTerminalCommand(body.command || body.cmd);

  const args = Array.isArray(body.args)
    ? body.args.map((arg) => String(arg)).filter((arg) => arg !== '')
    : Array.isArray(body.arguments)
      ? body.arguments.map((arg) => String(arg)).filter((arg) => arg !== '')
      : [];

  const cwdRaw = String(body.cwd || body.dir || '').trim();
  const cwd = cwdRaw ? normalizeRelativePath(cwdRaw) : undefined;
  const timeoutMs = Math.max(1000, Math.min(Number(body.timeoutMs || body.timeout || 120000), 10 * 60 * 1000));
  const stdin = body.stdin === undefined || body.stdin === null ? undefined : String(body.stdin);

  return { command, args, cwd, timeoutMs, stdin };
}

function terminalExecutionSnapshot(job = {}) {
  return {
    requestId: job.requestId || null,
    executionId: job.executionId || null,
    state: job.state || null,
    workerPid: job.workerPid || null,
    childPid: job.childPid || null,
    queuedAt: job.queuedAt || null,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    durationMs: job.durationMs ?? null,
    updatedAt: job.updatedAt || null
  };
}

function terminalJobFinished(job = {}) {
  return ['completed', 'failed', 'lost'].includes(String(job.state || ''));
}

function terminalOutputReference(execution = {}) {
  const executionId = cleanExecutionId(execution.executionId);
  return {
    fileName: `itera-terminal-output-${v2ContextSafeFilePart(executionId)}.txt`,
    mimeType: 'text/plain;charset=utf-8',
    encoding: 'terminal-output',
    executionId,
    runtimeTarget: execution.runtimeTarget || null
  };
}

function terminalOutputMetadataText(execution = {}) {
  const result = execution.result && typeof execution.result === 'object' ? execution.result : {};
  return [
    'ITERA_TERMINAL_OUTPUT_REFERENCE_V1',
    `workspaceId: ${execution.workspaceId || ''}`,
    `executionId: ${execution.executionId || ''}`,
    `runtimeTarget: ${execution.runtimeTarget || ''}`,
    `state: ${execution.state || ''}`,
    `exitCode: ${result.code ?? -1}`,
    `timedOut: ${result.timedOut === true}`,
    `stdoutChars: ${Number(result.stdoutChars || 0) || 0}`,
    `stderrChars: ${Number(result.stderrChars || 0) || 0}`,
    'delivery: canonical output is hydrated from its runtime owner when this response is claimed',
    'END_ITERA_TERMINAL_OUTPUT_REFERENCE'
  ].join('\n');
}

function terminalOutputText(execution = {}) {
  const result = execution.result && typeof execution.result === 'object' ? execution.result : {};
  return [
    'ITERA_TERMINAL_OUTPUT_V1',
    `workspaceId: ${execution.workspaceId || ''}`,
    `executionId: ${execution.executionId || ''}`,
    `runtimeTarget: ${execution.runtimeTarget || ''}`,
    `state: ${execution.state || ''}`,
    `command: ${execution.command || ''}`,
    `args: ${JSON.stringify(Array.isArray(execution.args) ? execution.args : [])}`,
    `exitCode: ${result.code ?? -1}`,
    `timedOut: ${result.timedOut === true}`,
    `stdoutChars: ${Number(result.stdoutChars || String(result.stdout || '').length) || 0}`,
    `stderrChars: ${Number(result.stderrChars || String(result.stderr || '').length) || 0}`,
    '',
    '--- STDOUT ---',
    '',
    String(result.stdout || ''),
    '',
    '--- STDERR ---',
    '',
    String(result.stderr || ''),
    '',
    'END_ITERA_TERMINAL_OUTPUT'
  ].join('\n');
}

const MAX_WEBCONTAINER_OUTPUT_CHUNK_BYTES = 128 * 1024;

function webContainerTerminalOutputPaths(dataDir, workspaceId, rawExecutionId) {
  const executionId = cleanExecutionId(rawExecutionId);
  const workspacePart = String(workspaceId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  if (!workspacePart) {
    throw new HttpError(400, 'workspaceId is required for WebContainer terminal output.', undefined, 'WORKSPACE_REQUIRED');
  }
  const directory = path.resolve(dataDir, 'terminal-output', 'webcontainer', workspacePart, executionId);
  return {
    executionId,
    directory,
    stdout: path.join(directory, 'stdout.log'),
    stderr: path.join(directory, 'stderr.log')
  };
}

async function readCanonicalOutputFile(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function readWebContainerTerminalOutput(dataDir, workspaceId, executionId) {
  const paths = webContainerTerminalOutputPaths(dataDir, workspaceId, executionId);
  const [stdout, stderr] = await Promise.all([
    readCanonicalOutputFile(paths.stdout),
    readCanonicalOutputFile(paths.stderr)
  ]);
  return { stdout, stderr };
}

async function writeWebContainerTerminalOutput(dataDir, workspaceId, input = {}) {
  const paths = webContainerTerminalOutputPaths(dataDir, workspaceId, input.executionId);
  await fs.mkdir(paths.directory, { recursive: true });

  if (input.reset === true) {
    await Promise.all([
      fs.writeFile(paths.stdout, ''),
      fs.writeFile(paths.stderr, '')
    ]);
    return { executionId: paths.executionId, reset: true, bytes: 0 };
  }

  const stream = String(input.stream || '').trim().toLowerCase();
  if (!['stdout', 'stderr'].includes(stream)) {
    throw new HttpError(400, 'Terminal output stream must be stdout or stderr.', undefined, 'WEBCONTAINER_OUTPUT_STREAM_INVALID');
  }
  const encoded = String(input.contentBase64 || '').trim();
  if (!encoded) {
    throw new HttpError(400, 'Terminal output chunk is required.', undefined, 'WEBCONTAINER_OUTPUT_CHUNK_REQUIRED');
  }
  const chunk = Buffer.from(encoded, 'base64');
  if (!chunk.length || chunk.length > MAX_WEBCONTAINER_OUTPUT_CHUNK_BYTES) {
    throw new HttpError(
      413,
      `WebContainer terminal output chunk must be between 1 and ${MAX_WEBCONTAINER_OUTPUT_CHUNK_BYTES} bytes.`,
      { bytes: chunk.length, maxBytes: MAX_WEBCONTAINER_OUTPUT_CHUNK_BYTES },
      'WEBCONTAINER_OUTPUT_CHUNK_TOO_LARGE'
    );
  }
  const offset = Number(input.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HttpError(400, 'Terminal output offset must be a non-negative integer.', undefined, 'WEBCONTAINER_OUTPUT_OFFSET_INVALID');
  }

  const filePath = paths[stream];
  const current = await fs.stat(filePath).catch((error) => {
    if (error.code === 'ENOENT') return { size: 0 };
    throw error;
  });
  if (Number(current.size || 0) !== offset) {
    throw new HttpError(
      409,
      'WebContainer terminal output chunk is out of order.',
      { stream, expectedOffset: Number(current.size || 0), receivedOffset: offset },
      'WEBCONTAINER_OUTPUT_OFFSET_CONFLICT'
    );
  }
  await fs.appendFile(filePath, chunk);
  return {
    executionId: paths.executionId,
    stream,
    offset,
    bytes: chunk.length,
    nextOffset: offset + chunk.length
  };
}

async function canonicalTerminalExecution(runtime = {}, workspaceId, rawExecutionId, options = {}) {
  const executionId = cleanExecutionId(rawExecutionId);
  const workspace = runtime.workspaceRegistry.get(workspaceId);
  const runtimeTarget = String(workspace?.runner?.mode || '').trim().toLowerCase();

  if (runtimeTarget === 'container') {
    if (!runtime.runnerClient) {
      throw new HttpError(500, 'Runner client is required for terminal output.', undefined, 'RUNNER_CLIENT_MISSING');
    }
    const job = await runtime.runnerClient.terminalJobStatus(workspace, executionId);
    if (!terminalJobFinished(job)) {
      throw new HttpError(
        409,
        'Terminal execution is not finished yet.',
        { workspaceId, executionId, state: job?.state || null },
        'RUNNER_TERMINAL_EXECUTION_PENDING'
      );
    }
    const result = { ...(job.result || {}) };
    if (options.includeOutput === true) {
      if (typeof runtime.runnerClient.terminalJobOutput !== 'function') {
        throw new HttpError(
          500,
          'Runner client cannot read canonical terminal output.',
          undefined,
          'RUNNER_TERMINAL_OUTPUT_CLIENT_MISSING'
        );
      }
      const [stdout, stderr] = await Promise.all([
        runtime.runnerClient.terminalJobOutput(workspace, executionId, 'stdout'),
        runtime.runnerClient.terminalJobOutput(workspace, executionId, 'stderr')
      ]);
      result.stdout = stdout;
      result.stderr = stderr;
      result.stdoutChars = Number(result.stdoutChars ?? stdout.length) || 0;
      result.stderrChars = Number(result.stderrChars ?? stderr.length) || 0;
      result.stdoutBytes = Number(result.stdoutBytes ?? Buffer.byteLength(stdout, 'utf8')) || 0;
      result.stderrBytes = Number(result.stderrBytes ?? Buffer.byteLength(stderr, 'utf8')) || 0;
    }
    return {
      workspaceId,
      executionId,
      runtimeTarget,
      state: job.state || null,
      command: job.command || null,
      args: Array.isArray(job.args) ? job.args : [],
      result
    };
  }

  if (runtimeTarget === 'webcontainer') {
    const operationId = `process:${executionId}`;
    const operation = (await runtime.store.listRecords(workspaceId, 'runtime_operation'))
      .find((item) => item.id === operationId && item.type === 'process.exec');
    if (!operation) {
      throw new HttpError(
        404,
        'WebContainer terminal execution was not found.',
        { workspaceId, executionId, operationId },
        'WEBCONTAINER_PROCESS_NOT_FOUND'
      );
    }
    if (operation.status !== 'completed') {
      throw new HttpError(
        409,
        `WebContainer terminal execution is not completed: ${operation.status || '(missing)'}.`,
        { workspaceId, executionId, operationId, status: operation.status || null },
        'WEBCONTAINER_PROCESS_PENDING'
      );
    }
    const result = { ...(operation.result || {}) };
    if (options.includeOutput === true) {
      const output = await readWebContainerTerminalOutput(runtime.store.dataDir, workspaceId, executionId);
      result.stdout = output.stdout;
      result.stderr = output.stderr;
      result.stdoutBytes = Buffer.byteLength(output.stdout, 'utf8');
      result.stderrBytes = Buffer.byteLength(output.stderr, 'utf8');
      result.stdoutChars = Number(result.stdoutChars ?? output.stdout.length) || 0;
      result.stderrChars = Number(result.stderrChars ?? output.stderr.length) || 0;
    }
    return {
      workspaceId,
      executionId,
      runtimeTarget,
      state: operation.result?.state || operation.status,
      command: operation.request?.command || null,
      args: Array.isArray(operation.request?.args) ? operation.request.args : [],
      result
    };
  }

  throw new HttpError(
    409,
    `Workspace ${workspaceId} has no canonical terminal output owner.`,
    { workspaceId, executionId, runtimeTarget: runtimeTarget || null },
    'RUNTIME_TARGET_UNSUPPORTED'
  );
}

async function hydrateV2DeliveryFiles(runtime = {}, workspaceId, files = []) {
  return Promise.all((Array.isArray(files) ? files : []).map(async (file) => {
    if (file?.encoding !== 'terminal-output') {
      return hydrateServerFileAttachment(runtime.store.dataDir, file);
    }
    const execution = await canonicalTerminalExecution(runtime, workspaceId, file.executionId, { includeOutput: true });
    const content = terminalOutputText(execution);
    return {
      ...file,
      encoding: 'text',
      content,
      size: Buffer.byteLength(content, 'utf8'),
      originalBytes: Buffer.byteLength(content, 'utf8')
    };
  }));
}

async function pollTerminalJob(runnerClient, workspace, executionId, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs || 120000)) + TERMINAL_JOB_MONITOR_GRACE_MS;
  while (true) {
    const job = await runnerClient.terminalJobStatus(workspace, executionId);
    if (terminalJobFinished(job)) return job;
    if (Date.now() >= deadline) {
      const error = new HttpError(
        504,
        'Runner terminal job did not reach a durable terminal state before the monitor deadline.',
        { executionId, state: job.state || null },
        'RUNNER_TERMINAL_MONITOR_TIMEOUT'
      );
      error.terminalJob = job;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, TERMINAL_JOB_POLL_INTERVAL_MS));
  }
}

async function executeTerminalInRuntime(runtime, route, body = {}, options = {}) {
  const { workspaceRegistry, runnerClient, store } = runtime;
  const workspace = workspaceRegistry.get(route.workspaceId);
  if (!store || typeof store.emit !== 'function') {
    throw new HttpError(500, 'Store is not configured for terminal audit.', undefined, 'STORE_MISSING');
  }

  const runtimeTarget = String(workspace?.runner?.mode || '').trim().toLowerCase();
  let runtimeAdapter = null;

  if (runtimeTarget === 'container') {
    assertContainerRunner(workspace);
    if (
      !runnerClient ||
      typeof runnerClient.startTerminalJob !== 'function' ||
      typeof runnerClient.terminalJobStatus !== 'function'
    ) {
      throw new HttpError(500, 'Runner terminal job client is not configured.', undefined, 'RUNNER_CLIENT_MISSING');
    }
  } else if (runtimeTarget === 'webcontainer') {
    runtimeAdapter = createWorkspaceRuntimeAdapter({ workspace, store, runnerClient });
    if (!runtimeAdapter.process || typeof runtimeAdapter.process.exec !== 'function') {
      throw new HttpError(
        500,
        'WebContainer ProcessPort is not configured.',
        undefined,
        'WEBCONTAINER_PROCESS_PORT_MISSING'
      );
    }
  } else {
    throw new HttpError(
      409,
      `Workspace ${route.workspaceId} has no supported terminal runtime.`,
      { workspaceId: route.workspaceId, runtimeTarget: runtimeTarget || null },
      'RUNTIME_TARGET_UNSUPPORTED'
    );
  }

  const terminal = normalizeTerminalExecRequest(body);
  const requestId = String(body.requestId || body.commandId || body.executionId || '').trim();
  if (!requestId) {
    throw new HttpError(400, 'Durable terminal execution requires requestId.', undefined, 'TERMINAL_REQUEST_ID_REQUIRED');
  }

  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  const resumeOnly = options.resumeOnly === true;
  let created = false;
  let reused = resumeOnly;
  let job;

  if (runtimeTarget === 'container') {
    if (resumeOnly) {
      const executionId = String(body.executionId || '').trim();
      if (!executionId) {
        throw new HttpError(400, 'Terminal recovery requires executionId.', undefined, 'RUNNER_EXECUTION_ID_REQUIRED');
      }
      job = await runnerClient.terminalJobStatus(workspace, executionId);
    } else {
      const started = await runnerClient.startTerminalJob(workspace, {
        requestId,
        executionId: body.executionId,
        command: terminal.command,
        args: terminal.args,
        cwd: terminal.cwd,
        timeoutMs: terminal.timeoutMs,
        stdin: terminal.stdin
      });
      created = started.created === true;
      reused = started.reused === true;
      job = started.job;
    }
  } else {
    const executionId = String(body.executionId || '').trim() ||
      `terminal-${sha256(Buffer.from(requestId)).slice(0, 32)}`;
    created = !resumeOnly;
    reused = resumeOnly;
    job = {
      requestId,
      executionId,
      state: 'running',
      command: terminal.command,
      args: terminal.args,
      cwd: terminal.cwd || null,
      timeoutMs: terminal.timeoutMs,
      queuedAt: startedAtIso,
      startedAt: startedAtIso,
      updatedAt: startedAtIso
    };
  }

  if (!job?.executionId) {
    throw new HttpError(
      502,
      'Runtime did not return executionId for terminal execution.',
      undefined,
      'RUNTIME_EXECUTION_ID_MISSING'
    );
  }
  if (typeof options.onJob === 'function') await options.onJob(job);

  const auditBase = {
    workspaceId: route.workspaceId,
    session: route.session,
    binding: route.binding,
    requestId,
    executionId: job.executionId,
    command: terminal.command,
    args: terminal.args,
    cwd: terminal.cwd || null,
    timeoutMs: terminal.timeoutMs,
    stdin: terminal.stdin === undefined ? null : terminal.stdin,
    startedAt: job.startedAt || startedAtIso,
    created,
    reused,
    resumed: resumeOnly,
    runtimeTarget
  };
  const startedEvent = await store.emit('terminal.exec.started', auditBase);

  try {
    if (runtimeTarget === 'container') {
      job = terminalJobFinished(job)
        ? (resumeOnly ? job : await runnerClient.terminalJobStatus(workspace, job.executionId))
        : await pollTerminalJob(runnerClient, workspace, job.executionId, terminal.timeoutMs);
    } else {
      const processResult = await runtimeAdapter.process.exec(
        terminal.command,
        terminal.args,
        {
          requestId,
          executionId: job.executionId,
          cwd: terminal.cwd,
          timeoutMs: terminal.timeoutMs,
          stdin: terminal.stdin,
          resumeOnly
        }
      );
      const processState = String(processResult?.state || '').trim() ||
        (processResult?.timedOut === true ? 'failed' : 'completed');
      const finishedAt = processResult?.finishedAt || new Date().toISOString();
      job = {
        ...job,
        state: processState,
        startedAt: processResult?.startedAt || job.startedAt || startedAtIso,
        finishedAt,
        durationMs: processResult?.durationMs ?? Math.max(0, Date.parse(finishedAt) - startedAt),
        updatedAt: finishedAt,
        result: {
          code: Number(processResult?.code ?? -1),
          timedOut: processResult?.timedOut === true,
          stdoutPreview: String(processResult?.stdoutPreview || ''),
          stderrPreview: String(processResult?.stderrPreview || ''),
          stdoutChars: Number(processResult?.stdoutChars || 0) || 0,
          stdoutBytes: Number(processResult?.stdoutBytes || 0) || 0,
          stdoutTruncated: processResult?.stdoutTruncated === true,
          stderrChars: Number(processResult?.stderrChars || 0) || 0,
          stderrBytes: Number(processResult?.stderrBytes || 0) || 0,
          stderrTruncated: processResult?.stderrTruncated === true
        }
      };
    }
    if (typeof options.onJob === 'function') await options.onJob(job);

    const canonicalResult = job.result && typeof job.result === 'object'
      ? { ...job.result }
      : { code: -1, timedOut: false, stdoutPreview: '', stderrPreview: '' };
    const result = terminalResultSummary(canonicalResult);
    const finishedAt = Date.now();
    const success = job.state === 'completed' && Number(canonicalResult.code ?? -1) === 0 && canonicalResult.timedOut !== true;
    const response = {
      ok: true,
      workspaceId: route.workspaceId,
      requestId,
      executionId: job.executionId,
      executionState: job.state,
      terminalExecution: terminalExecutionSnapshot(job),
      runtimeTarget,
      command: terminal.command,
      args: terminal.args,
      cwd: terminal.cwd || null,
      success,
      result,
      startedAt: job.startedAt || startedAtIso,
      finishedAt: job.finishedAt || new Date(finishedAt).toISOString(),
      durationMs: job.durationMs ?? Math.max(0, finishedAt - startedAt)
    };
    await store.emit('terminal.exec.finished', {
      ...auditBase,
      startedEventId: startedEvent?.id || null,
      success,
      executionState: job.state,
      result,
      finishedAt: response.finishedAt,
      durationMs: response.durationMs
    });
    return response;
  } catch (error) {
    const finishedAt = Date.now();
    await store.emit('terminal.exec.monitor_failed', {
      ...auditBase,
      startedEventId: startedEvent?.id || null,
      terminalExecution: error.terminalJob ? terminalExecutionSnapshot(error.terminalJob) : terminalExecutionSnapshot(job),
      error: {
        name: error.name || 'Error',
        message: error.message || String(error),
        code: error.code || null
      },
      finishedAt: new Date(finishedAt).toISOString(),
      durationMs: finishedAt - startedAt
    });
    throw error;
  }
}

function assertRouteMatchesChange(route, record) {
  const recordWorkspaceId = String(record?.workspaceId || 'itera-core').trim();
  if (recordWorkspaceId !== route.workspaceId) {
    throw new HttpError(
      403,
      `Change belongs to ${recordWorkspaceId}, but source session is bound to ${route.workspaceId}.`,
      {
        changeId: record?.id || null,
        payloadId: record?.payloadId || null,
        recordWorkspaceId,
        boundWorkspaceId: route.workspaceId,
      },
      'CHANGE_WORKSPACE_MISMATCH'
    );
  }
}

async function contextTaskAttachmentByServerFile(store, workspaceId, serverFile = '') {
  const wanted = String(serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!wanted.startsWith('attachments/task/')) return null;

  const tasks = normalizeTasks(await store.listRecords(workspaceId, 'task'));
  const attachment = tasks
    .flatMap((task) => Array.isArray(task.attachments) ? task.attachments : [])
    .map(canonicalTaskAttachment)
    .find((file) => file?.serverFile === wanted);
  if (!attachment) {
    throw new HttpError(
      404,
      `Task attachment not found: ${wanted}.`,
      { workspaceId, serverFile: wanted },
      'TASK_ATTACHMENT_NOT_FOUND'
    );
  }

  return hydrateServerFileAttachment(store.dataDir, attachment);
}

async function buildProjectContext(registry, workspaceRegistry, runnerClient, request = {}, store = null) {
  const projectId = String(request.projectId || request.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');

  const requestedPaths = uniqueContextPaths(request.paths || request.files || []);
  if (!requestedPaths.length) throw new HttpError(400, 'At least one context path is required.', undefined, 'PATHS_REQUIRED');
  const globalAgentContractInfo = globalAgentContract();

  const workspaceId = workspaceIdFromRequest(request);
  const workspace = workspaceRegistry.get(workspaceId);
  const project = workspaceRegistry.registryForWorkspace(workspaceId).get(projectId);
  const filesPort = await createWebContainerGateSnapshotFilesPort({ workspace, store }) ||
    createWorkspaceFilesPort({ workspace, runnerClient, store });

  // Models often echo repo-root paths (workspaces/<id>/…) back into context
  // requests; ordinary source paths are workspace-relative. Task attachment
  // serverFile values are a separate Gate-owned namespace and must never fall
  // through to workspace FS lookup: the task record is the authorization source.
  const maxFileBytes = Math.max(1024, Number(project.maxFileBytes || workspace.maxFileBytes || 2 * 1024 * 1024));
  const files = [];

  for (const requestedPath of requestedPaths) {
    let relativePath = String(requestedPath || '');
    try {
      const taskAttachment = relativePath.startsWith('attachments/task/')
        ? await contextTaskAttachmentByServerFile(store, workspaceId, relativePath)
        : null;
      let text;
      let hash = null;

      if (taskAttachment) {
        const content = Buffer.from(String(taskAttachment.contentBase64 || ''), 'base64');
        if (content.length > maxFileBytes) {
          throw new HttpError(
            413,
            `File exceeds maxFileBytes: ${relativePath}.`,
            { workspaceId, path: relativePath, bytes: content.length, maxFileBytes },
            'RUNTIME_FILE_TOO_LARGE'
          );
        }
        text = content.toString('utf8');
        hash = sha256(content);
      } else {
        relativePath = normalizeRelativePath(stripWorkspaceRootPrefix(project, requestedPath));
        const pathAllowed = typeof project.isAllowedPath === 'function'
          ? project.isAllowedPath(relativePath)
          : typeof workspace.isAllowedPath === 'function'
            ? workspace.isAllowedPath(relativePath)
            : true;
        if (!pathAllowed) {
          throw new HttpError(
            403,
            `Path is not allowed in workspace: ${relativePath}.`,
            { workspaceId, path: relativePath },
            'RUNTIME_PATH_NOT_ALLOWED'
          );
        }

        const file = await filesPort.read(relativePath);
        if (file?.exists !== true) {
          throw new HttpError(
            404,
            `File not found: ${relativePath}.`,
            { workspaceId, path: relativePath },
            'RUNTIME_FILE_NOT_FOUND'
          );
        }
        const bytes = Number(file.bytes || Buffer.byteLength(String(file.content || ''), 'utf8')) || 0;
        if (bytes > maxFileBytes) {
          throw new HttpError(
            413,
            `File exceeds maxFileBytes: ${relativePath}.`,
            { workspaceId, path: relativePath, bytes, maxFileBytes },
            'RUNTIME_FILE_TOO_LARGE'
          );
        }
        text = String(file.content || '');
        hash = file.hash || sha256(text);
      }

      files.push({
        path: relativePath,
        ok: true,
        language: contextLanguageFromPath(relativePath),
        chars: text.length,
        lines: text ? text.split('\n').length : 0,
        sha256: hash,
        text,
        content: text,
        error: null
      });
    } catch (error) {
      files.push({
        path: relativePath,
        ok: false,
        language: contextLanguageFromPath(relativePath),
        chars: 0,
        lines: 0,
        sha256: null,
        text: '',
        content: '',
        error: error.message || String(error),
        code: error.code || 'RUNTIME_FILE_READ_FAILED'
      });
    }
  }

  return {
    ok: true,
    requestId: request.requestId || request.id || null,
    projectId: project.id,
    projectLabel: project.projectLabel || project.id,
    workspaceId: project.workspaceId || workspace.id,
    workspaceLabel: project.workspaceLabel || project.label || workspace.name || workspace.id,
    workspaceRoot: project.workspaceRootRelative || null,
    generatedAt: new Date().toISOString(),
    requestedPaths,
    files,
    runtime: {
      target: String(workspace.runner?.mode || '').trim() || null
    },
    globalAgentContract: globalAgentContractInfo
  };
}

async function buildProjectSnapshotContext(workspaceRegistry, runnerClient, request = {}, store = null) {
  const projectId = String(request.projectId || request.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');

  const workspaceId = workspaceIdFromRequest(request);
  const workspace = workspaceRegistry.get(workspaceId);
  const project = workspaceRegistry.registryForWorkspace(workspaceId).get(projectId);
  const runtimeTarget = String(workspace.runner?.mode || '').trim().toLowerCase();
  let runtimePayload;

  if (runtimeTarget === 'container') {
    assertContainerRunner(workspace);
    if (!runnerClient) throw new HttpError(500, 'Runner client is not configured.', undefined, 'RUNNER_CLIENT_MISSING');
    if (typeof runnerClient.fetchSnapshot !== 'function') {
      throw new HttpError(500, 'Runner client is invalid.', undefined, 'RUNNER_CLIENT_INVALID');
    }
    runtimePayload = await runnerClient.fetchSnapshot(workspace, {
      ...request,
      projectId: project.id,
      project: project.id,
      projectLabel: project.projectLabel || project.id,
      workspaceId: project.workspaceId,
      workspace: project.workspaceId,
      workspaceLabel: project.workspaceLabel || project.label || workspace.name || workspace.id,
      workspaceRoot: project.workspaceRootRelative || null,
      maxFileBytes: project.maxFileBytes,
      allowed: project.allowed,
      denied: project.denied,
    });
  } else if (runtimeTarget === 'webcontainer') {
    const filesPort = await createWebContainerGateSnapshotFilesPort({ workspace, store });
    runtimePayload = await buildProjectSnapshotFromFilesPort({
      ...project,
      label: project.projectLabel || project.label || project.id,
      runtimeTarget
    }, filesPort, {
      ...request,
      projectId: project.id,
      project: project.id,
      runtimeTarget
    });
  } else {
    throw new HttpError(
      409,
      `Workspace ${workspace.id || workspaceId} has no supported snapshot runtime.`,
      { workspaceId, runtimeTarget: runtimeTarget || null },
      'RUNTIME_TARGET_UNSUPPORTED'
    );
  }

  return {
    ...runtimePayload,
    projectId: project.id,
    projectLabel: project.projectLabel || runtimePayload.projectLabel || project.id,
    workspaceId: project.workspaceId || workspace.id,
    workspaceLabel: project.workspaceLabel || runtimePayload.workspaceLabel || project.label || workspace.name || workspace.id,
    workspaceRoot: project.workspaceRootRelative || runtimePayload.workspaceRoot || null,
    requestedPaths: runtimePayload.requestedPaths || runtimePayload.requestedPaths === null
      ? runtimePayload.requestedPaths
      : runtimePayload.files?.map((file) => file.path) || [],
    runtime: {
      target: runtimeTarget
    }
  };
}

function contextKindForRequest(request = {}) {
  const explicitKind = String(request.kind || request.type || '').trim().toLowerCase();
  const action = String(request.action || request.op || '').trim().toLowerCase();
  if (explicitKind === 'context' && action === 'attach') return 'attach';
  return explicitKind === 'snapshot' || requestIncludesSnapshot(request) ? 'snapshot' : 'context';
}

function emptyProjectContextPayload(workspaceRegistry, workspaceId, request = {}) {
  const projectId = String(request.projectId || request.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');
  const workspace = workspaceRegistry.get(workspaceId);
  const project = workspaceRegistry.registryForWorkspace(workspaceId).get(projectId);
  return {
    requestId: request.requestId || request.id || null,
    generatedAt: new Date().toISOString(),
    requestedPaths: [],
    files: [],
    projectId: project.id,
    projectLabel: project.projectLabel || project.id,
    workspaceId: project.workspaceId || workspaceId,
    workspaceLabel: project.workspaceLabel || project.label || workspace.name || workspace.id,
    workspaceRoot: project.workspaceRootRelative || workspace.root || null
  };
}

const CONTEXT_ATTACHMENT_SOURCE_ONLY_DENIED_PATTERNS = new Set([
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.webp',
  '*.zip'
]);

function contextAttachmentPathAllowed(project = {}, workspace = {}, relativePath = '') {
  const denied = [...new Set([
    ...(Array.isArray(workspace.denied) ? workspace.denied : []),
    ...(Array.isArray(project.denied) ? project.denied : [])
  ])].filter((pattern) => !CONTEXT_ATTACHMENT_SOURCE_ONLY_DENIED_PATTERNS.has(String(pattern || '').trim().toLowerCase()));
  return !matchesAny(relativePath, denied);
}

function contextAttachmentMimeType(filePath = '') {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  return ({
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain;charset=utf-8',
    '.md': 'text/markdown;charset=utf-8',
    '.json': 'application/json;charset=utf-8',
    '.html': 'text/html;charset=utf-8',
    '.css': 'text/css;charset=utf-8',
    '.js': 'text/javascript;charset=utf-8',
    '.mjs': 'text/javascript;charset=utf-8',
    '.ts': 'text/plain;charset=utf-8',
    '.zip': 'application/zip',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  })[extension] || 'application/octet-stream';
}

async function buildProjectContextAttachments(workspaceRegistry, runnerClient, request = {}, store = null) {
  const projectId = String(request.projectId || request.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');

  const requestedPaths = uniqueContextPaths(request.paths || request.files || []);
  if (!requestedPaths.length) throw new HttpError(400, 'At least one attachment path is required.', undefined, 'PATHS_REQUIRED');
  if (requestedPaths.length > MAX_USER_MESSAGE_FILES) {
    throw new HttpError(413, `Context attach supports at most ${MAX_USER_MESSAGE_FILES} files.`, undefined, 'CONTEXT_ATTACH_TOO_MANY_FILES');
  }

  const workspaceId = workspaceIdFromRequest(request);
  const workspace = workspaceRegistry.get(workspaceId);
  const project = workspaceRegistry.registryForWorkspace(workspaceId).get(projectId);
  const filesPort = createWorkspaceFilesPort({ workspace, runnerClient, store });
  if (!filesPort || typeof filesPort.readBinary !== 'function') {
    throw new HttpError(500, 'Workspace FilesPort does not support binary reads.', undefined, 'RUNTIME_BINARY_READ_MISSING');
  }

  const workspacePaths = [...new Set(requestedPaths.map((relativePath) => stripWorkspaceRootPrefix(project, relativePath)))];
  const maxFileBytes = Math.max(
    64 * 1024,
    Math.min(Number(project.maxFileBytes || workspace.maxFileBytes || MAX_CONTEXT_ATTACHMENT_FILE_BYTES) || MAX_CONTEXT_ATTACHMENT_FILE_BYTES, MAX_CONTEXT_ATTACHMENT_FILE_BYTES)
  );
  const files = [];
  let totalBytes = 0;

  for (const requestedPath of workspacePaths) {
    const relativePath = normalizeRelativePath(requestedPath);
    if (!contextAttachmentPathAllowed(project, workspace, relativePath)) {
      throw new HttpError(403, `Path is not allowed in workspace: ${relativePath}.`, { workspaceId, path: relativePath }, 'RUNTIME_PATH_NOT_ALLOWED');
    }

    const file = await filesPort.readBinary(relativePath, { maxBytes: maxFileBytes });
    if (file?.exists !== true) {
      throw new HttpError(404, `File not found: ${relativePath}.`, { workspaceId, path: relativePath }, 'RUNTIME_FILE_NOT_FOUND');
    }
    const bytes = Math.max(0, Number(file.bytes || 0) || 0);
    if (bytes > maxFileBytes) {
      throw new HttpError(413, `File exceeds context attachment limit: ${relativePath}.`, { workspaceId, path: relativePath, bytes, maxFileBytes }, 'RUNTIME_FILE_TOO_LARGE');
    }
    totalBytes += bytes;
    if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) {
      throw new HttpError(413, `Context attachments exceed ${MAX_USER_MESSAGE_TOTAL_BYTES} bytes in total.`, undefined, 'CONTEXT_ATTACH_TOTAL_TOO_LARGE');
    }
    files.push({
      fileName: path.basename(relativePath),
      mimeType: contextAttachmentMimeType(relativePath),
      contentBase64: String(file.contentBase64 || '')
    });
  }

  const requestId = String(request.requestId || request.id || `context-${Date.now().toString(36)}`).trim();
  const attachments = await saveContextAttachments(store.dataDir, requestId, files);
  return {
    ok: true,
    requestId,
    projectId: project.id,
    projectLabel: project.projectLabel || project.id,
    workspaceId: project.workspaceId || workspace.id,
    workspaceLabel: project.workspaceLabel || project.label || workspace.name || workspace.id,
    workspaceRoot: project.workspaceRootRelative || null,
    generatedAt: new Date().toISOString(),
    requestedPaths: workspacePaths,
    attachments,
    runtime: {
      target: String(workspace.runner?.mode || '').trim() || null
    }
  };
}

async function executeProjectContext(runtime, route = {}, request = {}) {
  const { registry, workspaceRegistry, runnerClient, store } = runtime;
  const routedRequest = {
    ...(request && typeof request === 'object' && !Array.isArray(request) ? request : {}),
    workspaceId: route.workspaceId,
    workspace: route.workspaceId
  };
  const kind = contextKindForRequest(routedRequest);
  const startedAt = Date.now();
  const requestedEvent = await store.emit('context.requested', {
    workspaceId: route.workspaceId,
    session: route.session,
    binding: route.binding,
    kind,
    requestId: routedRequest.requestId || routedRequest.id || null,
    projectId: routedRequest.projectId || routedRequest.project || null,
    paths: uniqueContextPaths(routedRequest.paths || routedRequest.files || []),
    include: Array.isArray(routedRequest.include) ? routedRequest.include : null,
    request: routedRequest,
    requestedAt: new Date(startedAt).toISOString()
  });

  try {
    const requestedPaths = uniqueContextPaths(routedRequest.paths || routedRequest.files || []);
    const includes = contextIncludeNames(routedRequest);
    const promptPacks = kind === 'context' ? contextRequestedPromptPacks(routedRequest) : [];
    const includeOnly = kind === 'context' && requestedPaths.length === 0 && includes.size > 0;
    let payload;

    if (kind === 'attach') {
      payload = await buildProjectContextAttachments(workspaceRegistry, runnerClient, routedRequest, store);
    } else if (includeOnly) {
      payload = emptyProjectContextPayload(workspaceRegistry, route.workspaceId, routedRequest);
    } else {
      payload = kind === 'snapshot'
        ? await buildProjectSnapshotContext(workspaceRegistry, runnerClient, routedRequest, store)
        : await buildProjectContext(registry, workspaceRegistry, runnerClient, routedRequest, store);
    }

    const packContext = kind !== 'attach' && promptPacks.length
      ? await buildPackContext({
          workspaceRegistry,
          store,
          workspaceId: route.workspaceId,
          taskQueueId: routeTaskQueueId(route),
          runnerClient,
          treeDepth: routedRequest.depth
        })
      : null;
    const contextSections = {};
    let terminalOutput = null;
    if (includes.has('observability')) {
      const report = await collectWorkspaceObservability({
        workspaceRegistry,
        runnerClient,
        store,
        workspaceId: route.workspaceId,
        gateRuntimeState
      });
      const text = observabilityText(report);
      if (text) contextSections.observability = text;
    }
    if (includes.has('terminal_output')) {
      const executionId = cleanExecutionId(routedRequest.executionId || routedRequest.terminalExecutionId || '');
      const execution = await canonicalTerminalExecution(runtime, route.workspaceId, executionId, { includeOutput: false });
      terminalOutput = terminalOutputReference(execution);
      contextSections.terminal_output = terminalOutputMetadataText(execution);
    }
    if (packContext) {
      for (const { section, pack } of promptPacks) {
        const rendered = renderPack(pack, packContext);
        contextSections[section] = rendered.text;
        await tracePromptDelivery(store, promptDeliveryFromRenderedPack(rendered, {
          sessionKey: route.session?.sessionKey || null,
          trigger: 'agent-request',
          detail: { section, requestId: routedRequest.requestId || routedRequest.id || null },
          agentsMdHash: packContext.agentsMd?.hash || null
        }));
      }
    }
    if (kind !== 'attach') {
      const [taskQueue, projectState] = await Promise.all([
        loadContextTaskQueue(store, route.workspaceId, routeTaskQueueId(route)),
        packContext
          ? Promise.resolve(packContext.projectState)
          : loadProjectState(store, route.workspaceId, { taskQueueId: routeTaskQueueId(route) })
      ]);
      payload = {
        ...payload,
        taskQueue,
        projectState,
        contextSections,
        terminalOutput,
        sections: [...new Set([
          ...(Array.isArray(payload.sections) ? payload.sections : []),
          'task_queue',
          'project_state',
          ...Object.keys(contextSections)
        ])]
      };
    }
    const finishedAt = Date.now();
    await store.emit('context.responded', {
      workspaceId: route.workspaceId,
      session: route.session,
      binding: route.binding,
      kind,
      requestId: routedRequest.requestId || routedRequest.id || payload.requestId || null,
      projectId: payload.projectId || routedRequest.projectId || routedRequest.project || null,
      requestedEventId: requestedEvent?.id || null,
      success: true,
      request: routedRequest,
      response: payload,
      respondedAt: new Date(finishedAt).toISOString(),
      durationMs: finishedAt - startedAt
    });
    return { kind, request: routedRequest, payload };
  } catch (error) {
    const finishedAt = Date.now();
    await store.emit('context.responded', {
      workspaceId: route.workspaceId,
      session: route.session,
      binding: route.binding,
      kind,
      requestId: routedRequest.requestId || routedRequest.id || null,
      projectId: routedRequest.projectId || routedRequest.project || null,
      requestedEventId: requestedEvent?.id || null,
      success: false,
      request: routedRequest,
      error: {
        name: error.name || 'Error',
        message: error.message || String(error),
        code: error.code || null
      },
      respondedAt: new Date(finishedAt).toISOString(),
      durationMs: finishedAt - startedAt
    });
    throw error;
  }
}

async function readArchitectureModelFile(filePath, options = {}) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    const model = JSON.parse(text);
    if (!model || typeof model !== 'object' || Array.isArray(model)) {
      throw new Error('Architecture model root must be an object.');
    }
    return model;
  } catch (error) {
    const relativePath = path.relative(REPOSITORY_ROOT, filePath).replace(/\\/g, '/');
    if (error.code === 'ENOENT' && options.required !== true) return null;
    if (error.code === 'ENOENT') {
      throw new HttpError(
        404,
        'Generated architecture model was not found. Run boundary:architecture.',
        { path: relativePath },
        'ARCHITECTURE_MODEL_NOT_FOUND'
      );
    }
    throw new HttpError(
      500,
      `Could not read architecture model: ${error.message}`,
      { path: relativePath },
      'ARCHITECTURE_MODEL_INVALID'
    );
  }
}

async function serveStatic(request, response, fileName, options = {}) {
  const filePath = path.join(PUBLIC_DIR, fileName);
  const data = await fs.readFile(filePath);
  setCors(request, response);
  response.writeHead(200, {
    'Content-Type': contentType(filePath),
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(options.headers || {}),
    'Content-Security-Policy': options.contentSecurityPolicy || "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  });
  response.end(request.method === 'HEAD' ? undefined : data);
}

function webContainerHostHeaders() {
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Content-Security-Policy': [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' http://127.0.0.1:* http://localhost:* https: ws: wss:",
      "worker-src 'self' blob:",
      "child-src 'self' https://stackblitz.com https://*.stackblitz.com https://*.webcontainer-api.io",
      "frame-src 'self' https://stackblitz.com https://*.stackblitz.com https://*.webcontainer-api.io",
      "frame-ancestors chrome-extension: http://127.0.0.1:* http://localhost:*"
    ].join('; ')
  };
}

function resolveWebContainerHostAsset(pathname) {
  const exact = {
    '/webcontainer-host': 'webcontainer-host.html',
    '/webcontainer-host.js': 'webcontainer-host.js',
    '/webcontainer-boundary-transport.js': 'boundary-transport.js',
    '/webcontainer-preview': 'preview.html',
    '/webcontainer-preview.js': 'preview.js',
    '/extension-sidepanel.css': 'sidepanel.css',
    '/tasks-ui.js': 'tasks-ui.js'
  }[pathname];
  if (exact) return path.join(EXTENSION_NEXT_DIR, exact);

  if (!pathname.startsWith('/vendor/')) return null;
  const relativeVendorPath = normalizeRelativePath(pathname.slice('/vendor/'.length));
  const vendorRoot = path.join(EXTENSION_NEXT_DIR, 'vendor');
  const filePath = path.resolve(vendorRoot, relativeVendorPath);
  if (!pathIsInside(vendorRoot, filePath)) return null;
  return filePath;
}

async function serveWebContainerHostAsset(request, response, pathname) {
  const filePath = resolveWebContainerHostAsset(pathname);
  if (!filePath) throw new HttpError(404, 'Unknown WebContainer host asset.', undefined, 'WEBCONTAINER_HOST_ASSET_NOT_FOUND');

  const data = await fs.readFile(filePath);
  setCors(request, response);
  response.writeHead(200, {
    'Content-Type': contentType(filePath),
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...webContainerHostHeaders()
  });
  response.end(request.method === 'HEAD' ? undefined : data);
}

function requireMaster(auth, request) {
  auth.assertAuthorized(request.headers.authorization);
}

function localOperatorRoute(workspaceRegistry, rawWorkspaceId = '', source = 'operator') {
  const workspaceId = String(rawWorkspaceId || '').trim();
  if (!workspaceId) {
    throw new HttpError(400, 'workspaceId is required.', undefined, 'WORKSPACE_REQUIRED');
  }

  const workspace = workspaceRegistry.get(workspaceId);
  const providerId = 'itera-operator';
  const sessionKey = `local:${String(source || 'operator').trim() || 'operator'}`;
  const session = {
    providerId,
    sessionKey,
    title: 'Itera local operator',
    url: null
  };

  return {
    workspaceId: workspace.id,
    workspace,
    session,
    binding: {
      providerId,
      sessionKey,
      workspaceId: workspace.id,
      source: 'local-operator'
    },
    operatorLocal: true
  };
}

function operatorThreadRoute(runtime = {}, rawWorkspaceId = '') {
  const workspaceId = String(rawWorkspaceId || '').trim();
  if (!workspaceId) {
    throw new HttpError(400, 'workspaceId is required.', undefined, 'WORKSPACE_REQUIRED');
  }

  const workspace = runtime.workspaceRegistry.get(workspaceId);
  const bindings = runtime.sessionBindings.list()
    .filter((binding) => binding.workspaceId === workspace.id);
  const primaryBindings = bindings.filter((binding) => binding.primary === true);
  const binding = primaryBindings.length === 1
    ? primaryBindings[0]
    : primaryBindings.length === 0 && bindings.length === 1
      ? bindings[0]
      : null;

  if (!binding) {
    throw new HttpError(
      409,
      bindings.length
        ? 'Project has multiple chat sessions and no single primary session.'
        : 'Project has no bound chat session.',
      {
        workspaceId: workspace.id,
        bindingCount: bindings.length,
        primaryCount: primaryBindings.length
      },
      bindings.length ? 'THREAD_SESSION_AMBIGUOUS' : 'THREAD_SESSION_UNAVAILABLE'
    );
  }

  return {
    workspaceId: workspace.id,
    workspace,
    session: {
      providerId: binding.providerId,
      sessionKey: binding.sessionKey,
      title: binding.title || null,
      url: binding.url || null
    },
    binding: {
      ...binding,
      source: 'operator-threads'
    },
    operatorLocal: true
  };
}

function telegramInitDataFromRequest(request = {}) {
  return String(request.headers?.['x-telegram-init-data'] || '').trim();
}

function telegramTasksAuthorization(runtime = {}, request = {}) {
  if (!runtime.telegramWebAppAuth || typeof runtime.telegramWebAppAuth.authorize !== 'function') {
    throw new HttpError(503, 'Telegram WebApp auth is unavailable.', undefined, 'TELEGRAM_AUTH_UNAVAILABLE');
  }
  return runtime.telegramWebAppAuth.authorize(telegramInitDataFromRequest(request));
}

async function telegramTasksRoute(runtime = {}, request = {}, rawWorkspaceId = '', authorization = null) {
  const resolvedAuthorization = authorization || telegramTasksAuthorization(runtime, request);
  const workspaceId = String(rawWorkspaceId || '').trim();
  if (!workspaceId) {
    throw new HttpError(400, 'workspaceId is required.', undefined, 'WORKSPACE_REQUIRED');
  }

  const workspace = runtime.workspaceRegistry.get(workspaceId);
  if (resolvedAuthorization.admin !== true && !await telegramProjectAccessGranted(runtime.store, workspace.id, resolvedAuthorization.user.id)) {
    throw new HttpError(403, 'Telegram account does not have access to this project.', { workspaceId: workspace.id, userId: resolvedAuthorization.user.id }, 'TELEGRAM_PROJECT_FORBIDDEN');
  }

  const providerId = 'telegram';
  const sessionKey = 'user:' + resolvedAuthorization.user.id;
  const session = {
    providerId,
    sessionKey,
    title: resolvedAuthorization.user.username
      ? '@' + resolvedAuthorization.user.username
      : [resolvedAuthorization.user.firstName, resolvedAuthorization.user.lastName].filter(Boolean).join(' ') || 'Telegram ' + resolvedAuthorization.user.id,
    url: null
  };

  return {
    authorization: resolvedAuthorization,
    workspaceId: workspace.id,
    workspace,
    session,
    binding: {
      providerId,
      sessionKey,
      workspaceId: workspace.id,
      taskQueueId: MAIN_TASK_QUEUE_ID,
      source: 'telegram-webapp',
      telegramUserId: resolvedAuthorization.user.id
    },
    telegramWebApp: true
  };
}
function publicTaskWorkspaces(workspaceRegistry) {
  return workspaceRegistry.listPublic().map((workspace) => ({
    id: workspace.id,
    name: workspace.name || workspace.label || workspace.id,
    label: workspace.label || workspace.name || workspace.id,
    runtimeTarget: String(workspace.runner?.mode || '').trim() || null,
    previewPublic: workspace.preview?.public === true
  }));
}

async function provisionWorkspace(runtime = {}, input = {}, options = {}) {
  const { workspaceRegistry, store, hostCommands } = runtime;
  const workspace = options.existing === true
    ? await workspaceRegistry.registerExisting(input)
    : await workspaceRegistry.create(input);
  const publicWorkspace = workspaceRegistry.listPublic().find((item) => item.id === workspace.id) || null;
  const provisionedWorkspace = publicWorkspace || workspace;
  let runnerCompose = null;
  let runnerProvisioning = null;

  if (provisionedWorkspace.runner?.mode === 'container') {
    if (!hostCommands || typeof hostCommands.enqueueRunnerEnsure !== 'function') {
      throw new HttpError(500, 'Gate host commands are not configured.', undefined, 'HOST_COMMANDS_MISSING');
    }

    const composePath = path.join(workspaceRegistry.root, 'docker-compose.yml');
    runnerCompose = await ensureRunnerServiceForWorkspace({ composePath, workspace: provisionedWorkspace });
    runnerProvisioning = await hostCommands.enqueueRunnerEnsure(provisionedWorkspace.id);
  }

  await store.emit(options.eventType || 'workspace.created', {
    workspaceId: provisionedWorkspace.id,
    request: input,
    workspace: provisionedWorkspace,
    runnerCompose,
    runnerProvisioning
  });

  return {
    workspace: provisionedWorkspace,
    workspaces: workspaceRegistry.listPublic(),
    runnerCompose,
    runnerProvisioning
  };
}

async function operatorFolderListing(workspaceRegistry, rawPath = '') {
  const fallbackPath = path.resolve(workspaceRegistry?.root || REPOSITORY_ROOT);
  const requestedPath = String(rawPath || '').trim();
  const absolutePath = path.resolve(requestedPath || fallbackPath);

  let stat;
  try {
    stat = await fs.stat(absolutePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new HttpError(404, 'Folder was not found.', { path: absolutePath }, 'OPERATOR_FOLDER_NOT_FOUND');
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new HttpError(403, 'Folder is not readable by Gate.', { path: absolutePath }, 'OPERATOR_FOLDER_FORBIDDEN');
    }
    throw error;
  }

  if (!stat.isDirectory()) {
    throw new HttpError(422, 'Selected path is not a directory.', { path: absolutePath }, 'OPERATOR_FOLDER_NOT_DIRECTORY');
  }

  let entries;
  try {
    entries = await fs.readdir(absolutePath, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new HttpError(403, 'Folder is not readable by Gate.', { path: absolutePath }, 'OPERATOR_FOLDER_FORBIDDEN');
    }
    throw error;
  }

  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      path: path.join(absolutePath, entry.name)
    }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));
  const parentPath = path.dirname(absolutePath);

  return {
    path: absolutePath,
    parentPath: parentPath === absolutePath ? null : parentPath,
    directories
  };
}

// Public project preview is a stable Gate-owned route. Gate resolves the
// workspace from its registry and addresses only that workspace's configured
// runner; there is no token routing, expiry, private-link mode, or runtime
// discovery on individual preview requests.
function publicPreviewUrl(previewPath = '') {
  const configured = String(process.env.ITERA_GATE_PUBLIC_URL || '').trim();
  if (!configured) return null;

  let origin;
  try {
    const parsed = new URL(configured);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error('origin must be an exact HTTPS origin');
    }
    origin = parsed.origin;
  } catch {
    throw new HttpError(
      500,
      'ITERA_GATE_PUBLIC_URL must be the exact HTTPS origin of the public Gate tunnel.',
      { configured: Boolean(configured) },
      'PUBLIC_ORIGIN_INVALID'
    );
  }

  return new URL(String(previewPath || '/'), `${origin}/`).toString();
}

function previewPathForWorkspace(workspaceId) {
  return `/preview/${encodeURIComponent(String(workspaceId || '').trim())}/`;
}

function publicPreviewWorkspace(workspaceRegistry, workspaceId) {
  const workspace = workspaceRegistry.get(workspaceId);
  if (workspace.preview?.public !== true) {
    throw new HttpError(
      404,
      'Public preview is disabled for this workspace.',
      { workspaceId },
      'PREVIEW_NOT_PUBLIC'
    );
  }
  const runner = workspaceRunnerConfig(workspace);
  if (runner.mode !== 'container' || !runner.http.url) {
    throw new HttpError(
      409,
      'Public preview requires a known container runner.',
      { workspaceId, runnerMode: runner.mode },
      'PREVIEW_RUNNER_UNSUPPORTED'
    );
  }
  return { workspace, runner };
}

function rewritePreviewSrcset(value, previewBasePath) {
  return String(value || '').replace(/(^|,\s*)\/(?!\/)([^,\s]+)(\s+[0-9.]+[wx])?/g, (_match, prefix, assetPath, descriptor = '') => {
    return `${prefix}${previewBasePath}${assetPath}${descriptor}`;
  });
}

function rewritePreviewHtml(text, previewBasePath) {
  return String(text || '')
    .replace(/\b([:\w.-]+)=(['"])\/(?!\/)/g, `$1=$2${previewBasePath}`)
    .replace(/\b(srcset)=(['"])([^'"]*)\2/gi, (_match, attr, quote, value) => `${attr}=${quote}${rewritePreviewSrcset(value, previewBasePath)}${quote}`)
    .replace(/url\(\s*(['"]?)\/(?!\/)/gi, `url($1${previewBasePath}`);
}

function rewritePreviewCss(text, previewBasePath) {
  return String(text || '')
    .replace(/url\(\s*(['"]?)\/(?!\/)/gi, `url($1${previewBasePath}`)
    .replace(/(@import\s+)(['"])\/(?!\/)/gi, `$1$2${previewBasePath}`);
}

function rewritePreviewResponse(buffer, contentType, previewBasePath) {
  const type = String(contentType || '').toLowerCase();
  const isHtml = type.includes('text/html');
  const isCss = type.includes('text/css');
  if (!previewBasePath || (!isHtml && !isCss)) return { buffer, contentType };

  const text = Buffer.from(buffer || '').toString('utf8');
  const rewritten = isHtml
    ? rewritePreviewHtml(text, previewBasePath)
    : rewritePreviewCss(text, previewBasePath);

  if (rewritten === text) return { buffer, contentType };
  return { buffer: Buffer.from(rewritten, 'utf8'), contentType };
}

function previewRequestHeaders(request, previewBasePath = '', previewOrigin = '') {
  const headers = {};
  for (const name of [
    'accept',
    'accept-language',
    'authorization',
    'content-type',
    'cookie',
    'origin',
    'referer',
    'user-agent',
    'x-forwarded-host',
    'x-forwarded-proto'
  ]) {
    const value = request.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  if (previewOrigin) {
    const origin = new URL(previewOrigin);
    headers['x-forwarded-host'] = origin.host;
    headers['x-forwarded-proto'] = origin.protocol.slice(0, -1);
  }
  if (previewBasePath) headers['x-forwarded-prefix'] = previewBasePath;
  return headers;
}

function rewritePreviewLocation(value, previewBasePath) {
  const location = String(value || '');
  if (location.startsWith('/') && !location.startsWith('//')) {
    return `${previewBasePath}${location.slice(1)}`;
  }
  return location;
}

function rewritePreviewSetCookie(value, previewBasePath) {
  let cookie = String(value || '');
  if (!cookie) return cookie;
  cookie = cookie.replace(/;\s*domain=[^;]*/ig, '');
  if (/;\s*path=/i.test(cookie)) {
    return cookie.replace(/;\s*path=[^;]*/i, `; Path=${previewBasePath}`);
  }
  return `${cookie}; Path=${previewBasePath}`;
}

function previewRunnerPath(runner, rest = '/', search = '', method = 'GET') {
  const rawPath = String(rest || '/');
  if (runner.app.enabled === true) return `${rawPath}${search}`;
  if (!['GET', 'HEAD'].includes(method)) {
    throw new HttpError(
      405,
      'Static public preview supports GET and HEAD only.',
      { method },
      'PREVIEW_METHOD_UNSUPPORTED'
    );
  }
  let relativePath = rawPath.replace(/^\/+/, '');
  if (!relativePath || relativePath.endsWith('/')) relativePath += 'index.html';
  return `${relativePath}${search}`;
}

async function servePreview(runtime, request, response, pathname) {
  const { runnerClient, workspaceRegistry } = runtime;
  const match = pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
  if (!match) throw new HttpError(404, 'Unknown preview path.', undefined, 'PREVIEW_NOT_FOUND');

  const workspaceId = String(match[1] || '').trim();
  const rest = match[2] || '/';
  const { workspace, runner } = publicPreviewWorkspace(workspaceRegistry, workspaceId);
  if (!runnerClient || typeof runnerClient.fetchPreview !== 'function') {
    throw new HttpError(500, 'Project runner client is not configured.', undefined, 'RUNNER_CLIENT_MISSING');
  }

  const requestUrl = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
  const method = String(request.method || 'GET').toUpperCase();
  const body = ['GET', 'HEAD'].includes(method) ? undefined : await readBodyBytes(request);
  const previewBasePath = previewPathForWorkspace(workspaceId);
  const previewOrigin = new URL(publicPreviewUrl(previewBasePath)).origin;
  const runnerPreview = await runnerClient.fetchPreview(
    workspace,
    previewRunnerPath(runner, rest, requestUrl.search, method),
    {
      method: runner.app.enabled === true ? method : 'GET',
      headers: previewRequestHeaders(request, previewBasePath, previewOrigin),
      body
    }
  );
  const rewrittenPreview = rewritePreviewResponse(
    runnerPreview.buffer,
    runnerPreview.contentType,
    previewBasePath
  );
  const headers = {
    'Content-Type': rewrittenPreview.contentType,
    'Content-Length': rewrittenPreview.buffer.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "frame-ancestors 'self' chrome-extension: http://127.0.0.1:* http://localhost:*;",
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-ItEra-Preview-Route': runnerPreview.route || 'runner',
    'X-ItEra-Runner-Workspace': runnerPreview.workspaceId || workspaceId
  };
  for (const name of ['content-disposition', 'vary', 'www-authenticate']) {
    const value = runnerPreview.headers?.[name];
    if (value) headers[name] = value;
  }
  const location = runnerPreview.headers?.location;
  if (location) headers.Location = rewritePreviewLocation(location, previewBasePath);
  const setCookies = Array.isArray(runnerPreview.setCookies) ? runnerPreview.setCookies : [];
  if (setCookies.length) {
    headers['Set-Cookie'] = setCookies.map((cookie) => rewritePreviewSetCookie(cookie, previewBasePath));
  }
  response.writeHead(runnerPreview.httpStatus || 200, headers);
  response.end(method === 'HEAD' ? Buffer.alloc(0) : rewrittenPreview.buffer);
}

async function authorizeChange(auth, engine, request, id) {
  const record = await engine.getChange(id);
  if (auth.isAuthorized(request.headers.authorization)) return { record, master: true };
  engine.assertReviewToken(record, request.headers['x-itera-review-token']);
  return { record, master: false };
}

// `store` is injectable for the same reason Store itself takes injected
// state/event/prompt stores: tests run against the sqlite test store instead of
// the Postgres instance that only exists inside the docker network.
async function createRuntime(options = {}) {
  const registry = await new ProjectRegistry(CONFIG_FILE).load();
  const workspaceRegistry = await new WorkspaceRegistry(WORKSPACES_CONFIG_FILE).load();
  const store = await (options.store || new Store(DATA_DIR)).init();
  const sessionBindings = await new SessionBindingStore(DATA_DIR, workspaceRegistry).init();
  const auth = await new AuthManager(DATA_DIR).init();
  const validator = new ChangeValidator();
  const runnerClient = new ProjectRunnerClient({ store });
  const hostCommands = createHostCommandBroker({ store });
  const runtimeOrchestrator = new RuntimeOrchestrator({ workspaceRegistry, runnerClient, store });
  const engine = new ChangeEngine({ registry, workspaceRegistry, store, validator, runnerClient });
  const telegramWebAppAuth = new TelegramWebAppAuth();
  const workspaceLifecycleAdapterForWorkspace = (workspace) => createWorkspaceRuntimeAdapter({ workspace, store, runnerClient });
  const runtime = { registry, workspaceRegistry, sessionBindings, store, auth, validator, engine, runnerClient, hostCommands, runtimeOrchestrator, telegramWebAppAuth, workspaceLifecycleAdapterForWorkspace };
  await recoverInterruptedV2Commands(runtime);
  return runtime;
}

async function handleRequest(runtime, request, response) {
  const { registry, workspaceRegistry, sessionBindings, store, auth, engine, runnerClient, hostCommands, runtimeOrchestrator } = runtime;
  const url = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
  const pathname = decodeURIComponent(url.pathname);
  const staticMethod = request.method === 'GET' || request.method === 'HEAD';

  if (request.method === 'OPTIONS') {
    setCors(request, response);
    response.writeHead(204);
    response.end();
    return;
  }

  // One gate for the whole dispatcher: a request that did not arrive on Gate's
  // loopback origin sees only the allowlisted public surface unless it carries
  // the master token. The operator UI and its API are local-only by design.
  const exposure = assertRequestExposure({ auth, request, method: request.method, pathname });

  if (staticMethod && pathname === '/') return serveStatic(request, response, 'index.html');
  if (staticMethod && pathname === '/app.js') return serveStatic(request, response, 'app.js');
  if (staticMethod && pathname === '/boundary-transport.js') return serveStatic(request, response, 'boundary-transport.js');
  if (staticMethod && pathname === '/styles.css') return serveStatic(request, response, 'styles.css');
  if (staticMethod && /^\/review\/[^/]+$/.test(pathname)) return serveStatic(request, response, 'review.html');
  if (staticMethod && pathname === '/review.js') return serveStatic(request, response, 'review.js');
  if (staticMethod && pathname === '/review.css') return serveStatic(request, response, 'review.css');
  if (staticMethod && pathname === '/prompt-map') return serveStatic(request, response, 'prompt-map.html');
  if (staticMethod && pathname === '/prompt-map.js') return serveStatic(request, response, 'prompt-map.js');
  if (staticMethod && pathname === '/prompt-map.css') return serveStatic(request, response, 'prompt-map.css');
  if (staticMethod && pathname === '/architecture') return serveStatic(request, response, 'architecture.html');
  if (staticMethod && pathname === '/architecture.js') return serveStatic(request, response, 'architecture.js');
  if (staticMethod && pathname === '/architecture-layout.js') return serveStatic(request, response, 'architecture-layout.js');
  if (staticMethod && pathname === '/architecture.css') return serveStatic(request, response, 'architecture.css');
  if (staticMethod && pathname === '/tasks') return serveStatic(request, response, 'tasks.html');
  if (staticMethod && pathname === '/tasks.js') return serveStatic(request, response, 'tasks.js');
  if (staticMethod && pathname === '/tasks.css') return serveStatic(request, response, 'tasks.css');
  if (staticMethod && pathname === '/telegram/tasks') {
    return serveStatic(request, response, 'tasks.html', {
      contentSecurityPolicy: [
        "default-src 'self'",
        "style-src 'self'",
        "script-src 'self' https://telegram.org",
        "connect-src 'self'",
        "img-src 'self' data: https:",
        "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
        "base-uri 'none'",
        "object-src 'none'"
      ].join('; ')
    });
  }
  if (staticMethod && (
    pathname === '/webcontainer-host' ||
    pathname === '/webcontainer-host.js' ||
    pathname === '/webcontainer-boundary-transport.js' ||
    pathname === '/webcontainer-preview' ||
    pathname === '/webcontainer-preview.js' ||
    pathname === '/extension-sidepanel.css' ||
    pathname === '/tasks-ui.js' ||
    pathname.startsWith('/vendor/')
  )) {
    return serveWebContainerHostAsset(request, response, pathname);
  }

  if (
    pathname.startsWith('/preview/') &&
    ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method)
  ) {
    return servePreview(runtime, request, response, pathname);
  }

  if (request.method === 'POST' && pathname === '/api/runtime/restart') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    try {
      validateGateRuntimeTree(runtime);
    } catch (error) {
      auditGateRestartBlocked(runtime, error, { source: 'api-runtime-restart' });
      throw error;
    }
    const event = await store.emit('gate.restart.requested', {
      workspaceId: 'itera-core',
      reason: String(body.reason || body.source || 'api').slice(0, 200),
      source: body.source || null,
      gateRuntime: gateRuntimeState(),
      requestedAt: new Date().toISOString()
    });
    const runnerRestarts = await requestProjectRunnerRestarts(runtime, String(body.reason || body.source || 'api').slice(0, 200));
    sendJson(request, response, 202, {
      ok: true,
      restarting: true,
      eventId: event.id || null,
      runnerRestarts,
      gateRuntime: gateRuntimeState()
    });
    scheduleValidatedGateRestart(runtime);
    return;
  }

  if (request.method === 'POST' && pathname === '/api/host/commands/claim') {
    requireMaster(auth, request);
    if (!hostCommands) throw new HttpError(500, 'Gate host commands are not configured.', undefined, 'HOST_COMMANDS_MISSING');
    const body = await readJsonBody(request);
    sendJson(request, response, 200, await hostCommands.claim(body.clientId));
    return;
  }

  if (request.method === 'POST' && pathname === '/api/host/commands/report') {
    requireMaster(auth, request);
    if (!hostCommands) throw new HttpError(500, 'Gate host commands are not configured.', undefined, 'HOST_COMMANDS_MISSING');
    const body = await readJsonBody(request);
    sendJson(request, response, 200, await hostCommands.report(body));
    return;
  }

  if (request.method === 'GET' && pathname === '/api/health') {
    // Health is the one route the edge may probe, so its public form carries
    // liveness only — applied changes, binding counts and runtime detail are
    // for the local operator and the paired extension.
    if (exposure === 'public') {
      sendJson(request, response, 200, {
        ok: true,
        name: 'itera-gate-runner',
        version: '2.0.0',
        time: new Date().toISOString()
      });
      return;
    }

    sendJson(request, response, 200, {
      ok: true,
      name: 'itera-gate-runner',
      version: '2.0.0',
      paired: auth.isPaired,
      workspaceCount: workspaceRegistry.listPublic().length,
      sessionBindingCount: sessionBindings.list().length,
      runtimeState: await runtimeStateForRoute(store, { workspaceId: 'itera-core' }),
      gateRuntime: gateRuntimeState(),
      time: new Date().toISOString(),
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/pair') {
    const body = await readJsonBody(request);
    const extensionId = body.extensionId ? String(body.extensionId).slice(0, 200) : null;
    try {
      const result = await auth.pair(body.code, body.extensionId);
      await store.emit('auth.pair.succeeded', {
        workspaceId: 'itera-core',
        method: 'manual-code',
        extensionId,
        pairedAt: result.pairedAt || null
      });
      sendJson(request, response, 200, { ok: true, ...result });
      return;
    } catch (error) {
      await store.emit('auth.pair.failed', {
        workspaceId: 'itera-core',
        method: 'manual-code',
        extensionId,
        error: {
          code: error.code || null,
          message: error.message || String(error)
        }
      });
      throw error;
    }
  }

  // Zero-step pairing for the itera extension itself (browser-set Origin,
  // fixed extension id from the manifest key). Manual /api/pair stays as the
  // fallback for unknown extension ids.
  if (request.method === 'POST' && pathname === '/api/pair-auto') {
    const origin = String(request.headers.origin || '').trim();
    const extensionId = origin.match(/^chrome-extension:\/\/([a-p]{32})$/)?.[1] || null;
    try {
      const result = await auth.autoPair(origin);
      await store.emit('auth.pair.succeeded', {
        workspaceId: 'itera-core',
        method: result.method || 'auto-origin',
        origin,
        extensionId,
        pairedAt: result.pairedAt || null
      });
      sendJson(request, response, 200, { ok: true, ...result });
      return;
    } catch (error) {
      await store.emit('auth.pair.failed', {
        workspaceId: 'itera-core',
        method: 'auto-origin',
        origin,
        extensionId,
        error: {
          code: error.code || null,
          message: error.message || String(error)
        }
      });
      throw error;
    }
  }

  if (request.method === 'POST' && pathname === '/api/v2/controllers/heartbeat') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    sendJson(request, response, 200, await heartbeatSessionController(store, sessionBindings, body));
    return;
  }

  if (pathname === '/api/telegram/tasks') {
    const authorization = telegramTasksAuthorization(runtime, request);
    const allWorkspaces = publicTaskWorkspaces(workspaceRegistry);
    const workspaces = await filterTelegramTaskWorkspaces(store, allWorkspaces, authorization);

    if (request.method === 'GET') {
      const requestedWorkspaceId = String(url.searchParams.get('workspaceId') || url.searchParams.get('workspace') || '').trim();
      const requestedTaskQueueId = String(url.searchParams.get('taskQueueId') || url.searchParams.get('queue') || '').trim();
      if (requestedWorkspaceId && !workspaces.some((workspace) => workspace.id === requestedWorkspaceId)) {
        throw new HttpError(403, 'Telegram account does not have access to this project.', { workspaceId: requestedWorkspaceId, userId: authorization.user.id }, 'TELEGRAM_PROJECT_FORBIDDEN');
      }
      const workspaceId = requestedWorkspaceId || workspaces[0]?.id || '';
      if (!workspaceId) {
        sendJson(request, response, 200, {
          ok: true,
          workspaceId: '',
          taskQueueId: '',
          workspaces,
          queues: [],
          total: 0,
          items: [],
          allItems: [],
          telegramUser: authorization.user,
          telegramAdmin: authorization.admin === true
        });
        return;
      }

      const route = await telegramTasksRoute(runtime, request, workspaceId, authorization);
      const queueState = await taskQueueState(store, sessionBindings, route.workspaceId);
      const taskQueueId = selectedTaskQueueId(queueState, requestedTaskQueueId);
      const items = taskRecordsForQueue(queueState.tasks, taskQueueId);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        taskQueueId,
        workspaces,
        queues: queueState.queues,
        total: items.length,
        items,
        allItems: queueState.tasks,
        telegramUser: route.authorization.user,
        telegramAdmin: route.authorization.admin === true
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const route = await telegramTasksRoute(runtime, request, body.workspaceId || body.workspace || '', authorization);
      const ops = taskOperations(body);
      if (!ops.length) {
        throw new HttpError(400, 'Task mutation requires at least one operation.', undefined, 'TASK_OPS_REQUIRED');
      }
      validateV2TaskOps({ ops });

      const result = await executeTaskMutation(runtime, route, {
        action: 'update',
        payload: { ops, taskQueueId: body.taskQueueId || body.queue || '' }
      }, { origin: 'user' });
      const state = await taskQueueState(store, sessionBindings, route.workspaceId);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        taskQueueId: result.taskQueueId,
        queues: state.queues,
        appliedCount: result.appliedCount,
        failedCount: result.failedCount,
        total: result.total,
        results: result.results,
        items: result.tasks,
        allItems: state.tasks,
        nextPriorityTasks: result.nextPriorityTasks,
        telegramUser: route.authorization.user,
        telegramAdmin: route.authorization.admin === true
      });
      return;
    }
  }

  if (pathname === '/api/operator/telegram-project-access') {
    if (request.method === 'GET') {
      const workspaceId = String(url.searchParams.get('workspaceId') || url.searchParams.get('workspace') || '').trim();
      const workspace = workspaceRegistry.get(workspaceId);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: workspace.id,
        records: await listTelegramProjectAccess(store, workspace.id)
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const workspace = workspaceRegistry.get(body.workspaceId || body.workspace || '');
      const result = await applyTelegramProjectAccess(
        store,
        workspace.id,
        body,
        { providerId: 'itera-operator' }
      );
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: workspace.id,
        ...result
      });
      return;
    }
  }
  if (request.method === 'GET' && pathname === '/api/operator/folders') {
    const listing = await operatorFolderListing(
      workspaceRegistry,
      url.searchParams.get('path') || ''
    );
    sendJson(request, response, 200, { ok: true, ...listing });
    return;
  }

  if (pathname === '/api/operator/workspaces') {
    if (request.method === 'GET') {
      const workspaces = publicTaskWorkspaces(workspaceRegistry);
      sendJson(request, response, 200, { ok: true, protocolProject: 'itera', workspaces });
      return;
    }

    if (request.method === 'PATCH') {
      const body = await readJsonBody(request);
      const workspaceId = String(body.workspaceId || body.workspace || '').trim();
      const result = await workspaceRegistry.setPreviewPublic(workspaceId, body.previewPublic === true);
      const workspace = workspaceRegistry.listPublic().find((item) => item.id === workspaceId) || result.workspace;
      await store.emit('workspace.preview-public.updated', {
        workspaceId,
        previewPublic: workspace.preview?.public === true,
        changed: result.changed === true,
        source: 'local-operator'
      });
      sendJson(request, response, 200, {
        ok: true,
        protocolProject: 'itera',
        workspaceId,
        workspace,
        workspaces: publicTaskWorkspaces(workspaceRegistry),
        changed: result.changed === true
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const result = await provisionWorkspace(runtime, body, {
        existing: true,
        eventType: 'workspace.registered'
      });
      sendJson(request, response, 201, {
        ok: true,
        protocolProject: 'itera',
        ...result
      });
      return;
    }
  }

  if (pathname === '/api/operator/threads') {
    if (request.method === 'GET') {
      const workspaces = publicTaskWorkspaces(workspaceRegistry);
      const requestedWorkspaceId = String(
        url.searchParams.get('workspaceId') || url.searchParams.get('workspace') || ''
      ).trim();
      const workspaceId = requestedWorkspaceId || workspaces[0]?.id || '';
      if (!workspaceId) {
        sendJson(request, response, 200, {
          ok: true,
          workspaceId: '',
          total: 0,
          unreadCount: 0,
          items: []
        });
        return;
      }

      const route = localOperatorRoute(workspaceRegistry, workspaceId, 'threads-page');
      const threadId = String(
        url.searchParams.get('threadId') || url.searchParams.get('thread') || ''
      ).trim();
      const result = threadId
        ? await threadDetail(store, route, threadId)
        : await listThreadDetails(store, route);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        ...result
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const workspaceId = body.workspaceId || body.workspace || '';
      const action = String(
        body.action || body.op || (body.threadId ? 'append' : 'create')
      ).trim().toLowerCase();

      if (['accept-task', 'accept_task', 'accept'].includes(action)) {
        const route = localOperatorRoute(workspaceRegistry, workspaceId, 'threads-page');
        const detail = await threadDetail(store, route, body.threadId);
        if (detail.thread.contextRef?.kind === 'task') {
          const task = await store.getRecord(
            route.workspaceId,
            'task',
            detail.thread.contextRef.id
          );
          if (!task) {
            throw new HttpError(
              500,
              'Thread points at a missing Task.',
              {
                threadId: detail.thread.id,
                taskId: detail.thread.contextRef.id
              },
              'THREAD_TASK_LINK_BROKEN'
            );
          }
          sendJson(request, response, 200, {
            ok: true,
            workspaceId: route.workspaceId,
            thread: detail.thread,
            task,
            alreadyAccepted: true
          });
          return;
        }
        if (detail.thread.contextRef) {
          throw new HttpError(
            409,
            'Thread already points at another durable context.',
            {
              threadId: detail.thread.id,
              contextRef: detail.thread.contextRef
            },
            'THREAD_CONTEXT_ALREADY_SET'
          );
        }

        const draft = detail.thread.taskDraft;
        if (!draft) {
          throw new HttpError(
            409,
            'Latest agent reply does not contain a valid task-draft block.',
            { threadId: detail.thread.id },
            'THREAD_TASK_DRAFT_MISSING'
          );
        }

        const requestedTaskQueueId = String(
          body.taskQueueId || body.queue || ''
        ).trim();
        const taskQueueId = requestedTaskQueueId
          ? normalizeTaskQueueId(requestedTaskQueueId)
          : routeTaskQueueId(route);
        if (requestedTaskQueueId) {
          const queueState = await taskQueueState(store, sessionBindings, route.workspaceId);
          if (!queueState.queues.some((queue) => queue.id === taskQueueId)) {
            throw new HttpError(
              404,
              `Task queue "${taskQueueId}" does not exist.`,
              { taskQueueId },
              'TASK_QUEUE_NOT_FOUND'
            );
          }
        }

        const accepted = await store.acceptThreadTask(
          route.workspaceId,
          detail.thread.id,
          {
            title: draft.title,
            userNotes: draft.userNotes,
            status: 'todo',
            origin: 'user',
            queueId: taskQueueId
          }
        );
        const refreshed = await taskQueueState(store, sessionBindings, route.workspaceId);
        const items = taskRecordsForQueue(refreshed.tasks, taskQueueId);
        const nextPriorityTasks = items
          .filter((task) => ['todo', 'doing'].includes(String(task.status || 'todo').toLowerCase()))
          .slice(0, 5);

        if (!accepted.alreadyAccepted) {
          await store.emit('records.task.patch', {
            workspaceId: route.workspaceId,
            kind: 'task',
            total: refreshed.tasks.length,
            taskQueueId,
            operations: [{
              op: 'create',
              title: draft.title,
              userNotes: draft.userNotes,
              status: 'todo',
              origin: 'user',
              queueId: taskQueueId
            }],
            results: [{
              ok: true,
              action: 'create',
              id: accepted.task.id,
              title: accepted.task.title
            }],
            session: route.session,
            binding: route.binding
          });
          await store.emit('thread.task.accepted', {
            workspaceId: route.workspaceId,
            threadId: accepted.thread.id,
            taskId: accepted.task.id,
            taskQueueId,
            session: route.session,
            binding: route.binding
          });
        }

        sendJson(request, response, 200, {
          ok: true,
          workspaceId: route.workspaceId,
          thread: accepted.thread,
          taskDraft: draft,
          task: accepted.task,
          taskQueueId,
          queues: refreshed.queues,
          items,
          allItems: refreshed.tasks,
          nextPriorityTasks,
          alreadyAccepted: accepted.alreadyAccepted
        });
        return;
      }

      const prepareTask = ['prepare-task', 'prepare_task', 'draft-task'].includes(action);
      const normalizedBody = prepareTask
        ? {
            ...body,
            text: [
              'Подготовь draft задачи по этому треду.',
              'Сформулируй короткое название, полный контекст, требования и ожидаемый результат.',
              'Когда пользователь позже исправляет draft обычным сообщением, возвращай обновлённый блок снова.',
              'Ответь кратко и заверши ответ ровно одним блоком:',
              '```task-draft',
              '{"title":"Короткое название","userNotes":"Контекст, требования и ожидаемый результат"}',
              '```'
            ].join('\n')
          }
        : body;
      const appendAction = prepareTask || [
        'append',
        'follow-up',
        'followup',
        'message'
      ].includes(action);
      const createAction = ['create', 'send'].includes(action);
      const route = createAction
        ? operatorThreadRoute(runtime, workspaceId)
        : localOperatorRoute(workspaceRegistry, workspaceId, 'threads-page');
      const result = appendAction
        ? await appendThreadTurn(runtime, route, normalizedBody, stampActivityRecordsForRoute)
        : createAction
          ? await createThreadTurn(runtime, route, normalizedBody, stampActivityRecordsForRoute)
          : null;
      if (!result) {
        throw new HttpError(
          400,
          'Thread action must be create, append, prepare-task, or accept-task.',
          undefined,
          'THREAD_ACTION_UNSUPPORTED'
        );
      }

      const { activityRoute, ...publicResult } = result;
      await store.emit(
        'activity.v2.record.saved',
        v2ActivityAuditPayload(result.activity, activityRoute)
      );
      sendJson(request, response, 201, publicResult);
      return;
    }
  }

  if (pathname === '/api/operator/tasks') {
    if (request.method === 'GET') {
      const workspaces = publicTaskWorkspaces(workspaceRegistry);
      const requestedWorkspaceId = String(url.searchParams.get('workspaceId') || url.searchParams.get('workspace') || '').trim();
      const requestedTaskQueueId = String(url.searchParams.get('taskQueueId') || url.searchParams.get('queue') || '').trim();
      const workspaceId = requestedWorkspaceId || workspaces[0]?.id || '';
      if (!workspaceId) {
        sendJson(request, response, 200, { ok: true, workspaceId: '', taskQueueId: '', workspaces, queues: [], total: 0, items: [], allItems: [] });
        return;
      }
      const route = localOperatorRoute(workspaceRegistry, workspaceId, 'tasks-page');
      const queueState = await taskQueueState(store, sessionBindings, route.workspaceId);
      const taskQueueId = selectedTaskQueueId(queueState, requestedTaskQueueId);
      const items = taskRecordsForQueue(queueState.tasks, taskQueueId);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        taskQueueId,
        workspaces,
        queues: queueState.queues,
        total: items.length,
        items,
        allItems: queueState.tasks
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const route = localOperatorRoute(
        workspaceRegistry,
        body.workspaceId || body.workspace || '',
        'tasks-page'
      );
      if (String(body.queueAction || '').trim()) {
        const result = await executeTaskQueueMutation(runtime, route, body);
        sendJson(request, response, 200, {
          ...result,
          workspaces: publicTaskWorkspaces(workspaceRegistry)
        });
        return;
      }
      const ops = taskOperations(body);
      if (!ops.length) {
        throw new HttpError(400, 'Task mutation requires at least one operation.', undefined, 'TASK_OPS_REQUIRED');
      }
      validateV2TaskOps({ ops });

      const result = await executeTaskMutation(runtime, route, {
        action: 'update',
        payload: { ops, taskQueueId: body.taskQueueId || body.queue || '' }
      }, { origin: 'user' });
      const state = await taskQueueState(store, sessionBindings, route.workspaceId);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        taskQueueId: result.taskQueueId,
        queues: state.queues,
        appliedCount: result.appliedCount,
        failedCount: result.failedCount,
        total: result.total,
        results: result.results,
        items: result.tasks,
        allItems: state.tasks,
        nextPriorityTasks: result.nextPriorityTasks
      });
      return;
    }
  }

  if (request.method === 'GET' && pathname === '/api/projects') {
    requireMaster(auth, request);
    sendJson(request, response, 200, { ok: true, projects: registry.listPublic() });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/workspaces') {
    requireMaster(auth, request);
    sendJson(request, response, 200, { ok: true, protocolProject: 'itera', workspaces: workspaceRegistry.listPublic() });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/eval/dom-snapshot') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    sendJson(request, response, 201, {
      ok: true,
      workspaceId: route.workspaceId,
      ...await saveEvalDomSnapshot({
        store,
        workspace: workspaceRegistry.get(route.workspaceId),
        route,
        sessionScopeKey: activitySessionScope(route).sessionScopeKey,
        body
      })
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/runners') {
    requireMaster(auth, request);
    const runners = await runnerClient.listWorkspaceRunners(workspaceRegistry.listPublic());
    sendJson(request, response, 200, {
      ok: true,
      protocolProject: 'itera',
      ...runners,
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/reload-jobs') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const reloadJobs = createBrowserReloadJobs({ store });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      jobs: await reloadJobs.list(route)
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/reload-jobs') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const reloadJobs = createBrowserReloadJobs({ store });
    const action = String(body.action || 'create').trim().toLowerCase();
    let payload;

    if (action === 'create') payload = { job: await reloadJobs.create(route, body) };
    else if (action === 'cancel') payload = { job: await reloadJobs.cancel(route, body) };
    else if (action === 'claim') payload = await reloadJobs.claim(route, body);
    else if (action === 'report') payload = { job: await reloadJobs.report(route, body) };
    else {
      throw new HttpError(
        400,
        `Unsupported reload job action: ${action || '(missing)'}.`,
        undefined,
        'BROWSER_RELOAD_ACTION_INVALID'
      );
    }

    sendJson(request, response, action === 'create' ? 201 : 200, {
      ok: true,
      workspaceId: route.workspaceId,
      ...payload
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/runtime') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    if (!runtimeOrchestrator) {
      throw new HttpError(500, 'Runtime Orchestrator is not configured.', undefined, 'RUNTIME_ORCHESTRATOR_MISSING');
    }
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      runtime: await runtimeOrchestrator.status(route.workspaceId)
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/runtime/bridge/claim') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    if (!runtimeOrchestrator) {
      throw new HttpError(500, 'Runtime Orchestrator is not configured.', undefined, 'RUNTIME_ORCHESTRATOR_MISSING');
    }

    sendJson(request, response, 200, await runtimeOrchestrator.claim(
      route.workspaceId,
      String(body.clientId || body.controllerId || '').trim()
    ));
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/runtime/bridge/output') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const clientId = String(body.clientId || body.controllerId || '').trim().slice(0, 200);
    const operationId = String(body.operationId || '').trim();
    const executionId = cleanExecutionId(body.executionId);
    if (!operationId || !clientId) {
      throw new HttpError(
        400,
        'WebContainer output requires operationId and clientId.',
        undefined,
        'WEBCONTAINER_OUTPUT_IDENTITY_REQUIRED'
      );
    }

    const operation = (await store.listRecords(route.workspaceId, 'runtime_operation'))
      .find((record) => record.id === operationId);
    if (!operation || operation.type !== 'process.exec') {
      throw new HttpError(
        404,
        'WebContainer process operation was not found.',
        { operationId, executionId },
        'RUNTIME_OPERATION_NOT_FOUND'
      );
    }
    if (operation.status !== 'running') {
      throw new HttpError(
        409,
        `WebContainer process operation is not running: ${operation.status || '(missing)'}.`,
        { operationId, status: operation.status || null },
        'RUNTIME_OPERATION_NOT_RUNNING'
      );
    }
    if (operation.claimedBy && operation.claimedBy !== clientId) {
      throw new HttpError(
        409,
        'WebContainer output came from a different browser owner.',
        { expectedClientId: operation.claimedBy, reportedClientId: clientId },
        'RUNTIME_OPERATION_CLIENT_MISMATCH'
      );
    }
    if (
      String(operation.request?.executionId || '').trim() !== executionId ||
      operation.id !== `process:${executionId}`
    ) {
      throw new HttpError(
        409,
        'WebContainer output executionId does not match its operation.',
        { operationId, executionId, expectedExecutionId: operation.request?.executionId || null },
        'WEBCONTAINER_OUTPUT_EXECUTION_MISMATCH'
      );
    }

    const output = await writeWebContainerTerminalOutput(store.dataDir, route.workspaceId, {
      executionId,
      reset: body.reset === true,
      stream: body.stream,
      offset: body.offset,
      contentBase64: body.contentBase64
    });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      operationId,
      output
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/runtime/bridge/report') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    if (!runtimeOrchestrator) {
      throw new HttpError(500, 'Runtime Orchestrator is not configured.', undefined, 'RUNTIME_ORCHESTRATOR_MISSING');
    }

    const clientId = body.clientId || body.controllerId;
    const operationId = String(body.operationId || body.operation?.id || '').trim();
    const hasRuntimeReport = Boolean(String(body.state || '').trim());
    if (!hasRuntimeReport && !operationId) {
      throw new HttpError(
        400,
        'Runtime bridge report requires lifecycle state or operationId.',
        undefined,
        'RUNTIME_BRIDGE_REPORT_EMPTY'
      );
    }

    const runtimeState = hasRuntimeReport
      ? await runtimeOrchestrator.report(route.workspaceId, {
          clientId,
          generation: body.generation,
          commandId: body.commandId,
          state: body.state,
          previewUrl: body.previewUrl,
          logs: body.logs,
          error: body.error
        })
      : null;
    const operationResult = body.operationResult ?? body.result;
    if (
      operationId &&
      operationResult &&
      typeof operationResult === 'object' &&
      (Object.prototype.hasOwnProperty.call(operationResult, 'stdout') ||
        Object.prototype.hasOwnProperty.call(operationResult, 'stderr'))
    ) {
      throw new HttpError(
        400,
        'WebContainer terminal output must be streamed to canonical Gate storage.',
        { operationId },
        'WEBCONTAINER_OUTPUT_INLINE_FORBIDDEN'
      );
    }
    const operation = operationId
      ? await runtimeOrchestrator.reportOperation(route.workspaceId, {
          operationId,
          clientId,
          status: body.operationStatus || body.status,
          ok: body.operationOk === undefined ? body.ok : body.operationOk,
          result: operationResult,
          error: body.operationError || body.error,
          code: body.operationCode || body.code
        })
      : null;

    if (runtimeState) {
      await store.emit('runtime.browser.reported', {
        workspaceId: route.workspaceId,
        generation: runtimeState.generation,
        desired: runtimeState.desired,
        state: runtimeState.state,
        previewReady: runtimeState.preview?.ready === true,
        clientId: runtimeState.client?.id || null,
        session: route.session,
        binding: route.binding
      });
    }
    if (operation) {
      await store.emit('runtime.browser.operation.reported', {
        workspaceId: route.workspaceId,
        operationId: operation.id,
        operationType: operation.type,
        status: operation.status,
        clientId: operation.claimedBy || String(clientId || '').trim() || null,
        session: route.session,
        binding: route.binding
      });
    }
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      ...(runtimeState ? { runtime: runtimeState } : {}),
      ...(operation ? { operation } : {})
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/runtime/preview') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    if (!runtimeOrchestrator) {
      throw new HttpError(500, 'Runtime Orchestrator is not configured.', undefined, 'RUNTIME_ORCHESTRATOR_MISSING');
    }

    const runtimeState = await runtimeOrchestrator.ensure(route.workspaceId);
    let preview;

    if (runtimeState.target === 'webcontainer' || runtimeState.target === 'delegated') {
      const ready = runtimeState.preview?.ready === true;
      preview = {
        kind: runtimeState.preview?.kind || (runtimeState.target === 'webcontainer' ? 'browser' : 'external'),
        ready,
        pending: !ready,
        url: ready ? (runtimeState.preview?.url || null) : null
      };
    } else {
      const workspace = workspaceRegistry.get(route.workspaceId);
      if (workspace.preview?.public !== true) {
        throw new HttpError(
          404,
          'Public preview is disabled for this workspace.',
          { workspaceId: route.workspaceId },
          'PREVIEW_NOT_PUBLIC'
        );
      }
      const previewPath = previewPathForWorkspace(route.workspaceId);
      preview = {
        kind: runtimeState.preview?.kind || 'static',
        ready: runtimeState.preview?.ready === true,
        pending: false,
        path: previewPath,
        shareUrl: publicPreviewUrl(previewPath),
        public: true
      };
    }

    await store.emit('runtime.preview.issued', {
      workspaceId: route.workspaceId,
      target: runtimeState.target,
      state: runtimeState.state,
      previewKind: preview.kind,
      previewReady: preview.ready,
      previewPublic: preview.public === true,
      session: route.session,
      binding: route.binding
    });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      runtime: runtimeState,
      preview
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/runtime') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    if (!runtimeOrchestrator) {
      throw new HttpError(500, 'Runtime Orchestrator is not configured.', undefined, 'RUNTIME_ORCHESTRATOR_MISSING');
    }

    const action = String(body.action || body.op || 'status').trim().toLowerCase() || 'status';
    const runtimeState = await runtimeOrchestrator.execute(route.workspaceId, action);
    await store.emit('runtime.action.completed', {
      workspaceId: route.workspaceId,
      action,
      target: runtimeState.target,
      state: runtimeState.state,
      session: route.session,
      binding: route.binding
    });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      runtime: runtimeState
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/agent-global-contract') {
    requireMaster(auth, request);
    sendJson(request, response, 200, { ok: true, globalAgentContract: globalAgentContract() });
    return;
  }

  // One generated model contains observed implementation plus inline planned intent.
  // Boundary definitions remain the single authored source of truth.
  if (request.method === 'GET' && pathname === '/api/boundary/architecture') {
    const model = await readArchitectureModelFile(ARCHITECTURE_ACTUAL_FILE, { required: true });
    const views = model.views && typeof model.views === 'object' && !Array.isArray(model.views)
      ? model.views
      : {};
    const actual = views.actual || model;
    const planned = views.planned || null;
    const diff = views.diff || null;

    sendJson(request, response, 200, {
      ok: true,
      model,
      plannedAvailable: Boolean(planned),
      source: '.itera/architecture.json'
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/boundary/architecture/rebuild') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const reason = String(body.reason || 'api').trim() || 'api';
    const requestedEvent = await store.emit('boundary.architecture.rebuild.requested', {
      workspaceId: 'itera-core',
      reason,
      request: body
    });
    try {
      const rebuildBoundaryArchitecture = runtime.regenerateBoundaryArchitectureNow || regenerateBoundaryArchitectureNow;
      const result = await rebuildBoundaryArchitecture({ reason });
      await store.emit('boundary.architecture.rebuild.responded', {
        workspaceId: 'itera-core',
        requestedEventId: requestedEvent.id,
        reason,
        success: result.ok === true,
        response: result
      });
      sendJson(request, response, result.ok ? 200 : 500, { ...result, ok: result.ok === true });
    } catch (error) {
      await store.emit('boundary.architecture.rebuild.responded', {
        workspaceId: 'itera-core',
        requestedEventId: requestedEvent.id,
        reason,
        success: false,
        error: {
          code: error.code || null,
          message: error.message || String(error)
        }
      });
      throw error;
    }
    return;
  }

  if (request.method === 'GET' && pathname === '/api/agent-contract') {
    requireMaster(auth, request);
    const packId = String(url.searchParams.get('pack') || 'reference').trim();
    const hasSessionIdentity = Boolean(
      String(url.searchParams.get('providerId') || url.searchParams.get('provider') || '').trim() &&
      String(url.searchParams.get('sessionKey') || url.searchParams.get('session') || '').trim()
    );
    const route = hasSessionIdentity
      ? authorizeWorkspaceReadFromSearch(sessionBindings, url)
      : null;
    const workspaceId = route?.workspaceId || String(
      url.searchParams.get('workspace') || url.searchParams.get('workspaceId') || ''
    ).trim();
    const context = await buildPackContext({
      workspaceRegistry,
      store,
      workspaceId,
      ...(route ? { taskQueueId: routeTaskQueueId(route) } : {}),
      runnerClient,
      treeDepth: url.searchParams.get('depth') || undefined,
      treeMaxLines: url.searchParams.get('lines') || undefined
    });
    context.errorCommand = String(url.searchParams.get('errorCommand') || '').trim() || null;
    context.errorReason = String(url.searchParams.get('errorReason') || '').trim() || null;
    const rendered = renderPack(packId, context);
    await tracePromptDelivery(store, promptDeliveryFromRenderedPack(rendered, {
      sessionKey: route?.session?.sessionKey || String(url.searchParams.get('session') || '').trim() || null,
      trigger: String(url.searchParams.get('trigger') || '').trim() || PACK_DEFAULT_TRIGGERS[packId] || 'extension-request',
      detail: {
        ...(context.errorCommand || context.errorReason
          ? { errorCommand: context.errorCommand, errorReason: context.errorReason }
          : {}),
        ...(route ? { taskQueueId: routeTaskQueueId(route) } : {})
      },
      agentsMdHash: context.agentsMd?.hash || null
    }));
    sendJson(request, response, 200, rendered);
    return;
  }

  // Трейс доставок промптов: история «что реально ушло агенту и почему»
  // (в отличие от /api/prompt-map, который рендерит текущее состояние реестра).
  // Read-only для локального оператора, без requireMaster: наружу маршрут не
  // выходит — assertRequestExposure отдаёт публичным вызовам только allowlist
  // (см. server/src/public-surface.js).
  if (request.method === 'GET' && pathname === '/api/prompt-deliveries') {
    const page = await store.listPromptDeliveries({
      workspaceId: String(url.searchParams.get('workspace') || url.searchParams.get('workspaceId') || '').trim() || null,
      limit: url.searchParams.get('limit') || undefined,
      before: url.searchParams.get('before') || undefined
    });
    sendJson(request, response, 200, { ok: true, ...page });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/prompt-bodies') {
    const body = await store.getPromptBody(url.searchParams.get('hash'));
    if (!body) throw new HttpError(404, 'Prompt body not found.', undefined, 'PROMPT_BODY_NOT_FOUND');
    sendJson(request, response, 200, { ok: true, ...body });
    return;
  }

  // Карта промптов — read-only модель реестра для локального оператора.
  // Без requireMaster: локальные процессы и так читают data/auth.json — граница
  // доверия та же. Наружу маршрут закрыт в public-surface.js, а не тем, на каком
  // адресе слушает Gate: под туннелем publish идёт на весь origin.
  if (request.method === 'GET' && pathname === '/api/prompt-map') {
    const workspaces = workspaceRegistry.listPublic().map((workspace) => ({ id: workspace.id, name: workspace.name || workspace.label || workspace.id }));
    const requestedWorkspaceId = String(url.searchParams.get('workspace') || '').trim();
    const workspaceId = requestedWorkspaceId || workspaces[0]?.id || '';
    const context = await buildPackContext({ workspaceRegistry, store, workspaceId, runnerClient });
    context.errorCommand = 'edit';
    context.errorReason = 'пример: old-текст не найден в файле (searched 1, matched 0)';
    sendJson(request, response, 200, { ...promptMapModel(context), workspaces });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/workspaces') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const result = await provisionWorkspace(runtime, body, {
      existing: false,
      eventType: 'workspace.created'
    });
    sendJson(request, response, 201, {
      ok: true,
      protocolProject: 'itera',
      ...result
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/session-bindings') {
    requireMaster(auth, request);
    sendJson(request, response, 200, { ok: true, bindings: sessionBindings.list() });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/resolve') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    sendJson(request, response, 200, { ok: true, binding: sessionBindings.resolve(body) });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/bind') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const existing = sessionBindings.resolve(body);
    const requestedWorkspaceId = String(body.workspaceId || body.workspace || '').trim();

    if (existing?.workspaceId === requestedWorkspaceId) {
      sendJson(request, response, 200, { ok: true, binding: existing, unchanged: true });
      return;
    }

    const binding = await sessionBindings.bind(body);
    await store.emit('session.binding.bound', {
      workspaceId: binding.workspaceId,
      request: body,
      binding
    });
    sendJson(request, response, 200, { ok: true, binding, unchanged: false });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/rebind') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const binding = await sessionBindings.rebind(body);
    await store.emit('session.binding.rebound', {
      workspaceId: binding.workspaceId,
      request: body,
      binding
    });
    sendJson(request, response, 200, { ok: true, binding });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/set-task-queue') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const existing = sessionBindings.resolve(body);
    if (!existing?.workspaceId) {
      throw new HttpError(404, 'No binding exists for this chat session.', undefined, 'BINDING_NOT_FOUND');
    }
    const targetQueueId = normalizeTaskQueueId(body.taskQueueId || body.queueId);
    const state = await taskQueueState(store, sessionBindings, existing.workspaceId);
    if (!state.queues.some((queue) => queue.id === targetQueueId)) {
      throw new HttpError(404, `Task queue "${targetQueueId}" does not exist.`, { taskQueueId: targetQueueId }, 'TASK_QUEUE_NOT_FOUND');
    }
    const binding = await sessionBindings.setTaskQueue({ ...body, taskQueueId: targetQueueId });
    await store.emit('session.binding.task_queue_set', {
      workspaceId: binding.workspaceId,
      request: body,
      binding
    });
    sendJson(request, response, 200, { ok: true, binding });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/set-auto') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const binding = await sessionBindings.setAuto(body);
    await store.emit('session.binding.auto_set', {
      workspaceId: binding.workspaceId,
      request: body,
      binding
    });
    sendJson(request, response, 200, { ok: true, binding });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/set-primary') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const binding = await sessionBindings.setPrimary(body);
    await store.emit('session.binding.primary_set', {
      workspaceId: binding.workspaceId,
      request: body,
      binding
    });
    sendJson(request, response, 200, { ok: true, binding });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/session-bindings/unbind') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const result = await sessionBindings.unbind(body);
    await store.emit('session.binding.unbound', {
      workspaceId: body.workspaceId || body.workspace || null,
      request: body,
      result
    });
    sendJson(request, response, 200, { ok: true, ...result });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/context') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceReadFromRequest(sessionBindings, body);
    const execution = await executeProjectContext(runtime, route, body);
    const runtimeState = await runtimeStateForRoute(store, route);
    sendJson(request, response, 200, {
      ...execution.payload,
      ...operatorReadOnlyPayload(route),
      runtimeState
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/terminal/exec') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    sendJson(request, response, 200, await executeTerminalInRuntime(runtime, route, body));
    return;
  }

  if (request.method === 'POST' && (pathname === '/api/editor/edit' || pathname === '/api/edit')) {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const projectId = String(body.projectId || body.project || 'itera').trim() || 'itera';
    const project = engine.projectForPreview(projectId, route.workspaceId);
    const editPath = stripWorkspaceRootPrefix(project, normalizeRelativePath(body.path || body.file || body.filePath));
    const file = await engine.readDiskState(project, editPath);
    const built = buildDirectEditEnvelope({ ...body, path: editPath, projectId }, file);

    const record = await engine.preview({
      envelope: built.envelope,
      source: {
        ...(body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {}),
        type: 'direct-editor-edit',
        edit: {
          path: built.request.path,
          ops: built.edit.operations,
          results: built.edit.results,
          warnings: built.warnings,
        },
        workspaceId: route.workspaceId,
        sessionBinding: route.binding,
      },
      workspaceId: route.workspaceId,
    });

    const duplicate = record._duplicate === true;
    let finalRecord = record;
    let applied = false;
    let previewApp = null;

    if (record.status === 'pending') {
      if (record.checks.some((check) => check.status === 'fail')) {
        const failureSummary = failingChecksSummary(record.checks);
        await engine.reject(record.id, failureSummary).catch(() => {});
        // The summary must be in the message: it is the only part that
        // reaches the model in the chat, and without it the model retries
        // blindly (observed with "Unexpected token 'export'").
        throw new HttpError(
          422,
          `Direct edit validation failed; workspace files were not changed. ${failureSummary}`,
          { changeId: record.id, checks: record.checks, warnings: built.warnings },
          'DIRECT_EDIT_VALIDATION_FAILED'
        );
      }
      finalRecord = await engine.apply(record.id, true);
      applied = finalRecord._alreadyApplied !== true;
  
    }

    const runtimeState = await runtimeStateForRoute(store, route);
    sendJson(request, response, duplicate ? 200 : 201, {
      ok: true,
      mode: 'direct-edit',
      duplicate,
      alreadyApplied: finalRecord.status === 'applied' && (duplicate || finalRecord._alreadyApplied === true),
      applied,
      workspaceId: route.workspaceId,
      runtimeState,
      lastAppliedUpdate: finalRecord.lastAppliedUpdate || runtimeState.lastAppliedUpdate || null,
      edit: {
        path: built.request.path,
        changed: built.edit.changed,
        operations: built.edit.operations,
        results: built.edit.results,
        warnings: built.warnings,
      },
      previewApp,
      change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
      deployPlan: applied ? (finalRecord.deployPlan || []) : [],
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/changes/preview') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const record = await engine.preview({
      envelope: body.changePackage || body.package || body.envelope,
      sources: body.sources || {},
      source: {
        ...(body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {}),
        workspaceId: route.workspaceId,
        sessionBinding: route.binding,
      },
      workspaceId: route.workspaceId,
    });
    const duplicate = record._duplicate === true;
    sendJson(request, response, duplicate ? 200 : 201, {
      ok: true,
      duplicate,
      alreadyApplied: duplicate && record.status === 'applied',
      duplicateStatus: duplicate ? record.status : null,
      change: engine.publicRecord(record, { includeReviewToken: true }),
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/updates/from-zip') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const loaded = await loadZipUpdatePackage(body);
    const requestedProjectId = String(body.projectId || body.project || '').trim();
    if (requestedProjectId && loaded.envelope.projectId !== requestedProjectId) {
      throw new HttpError(
        400,
        `Zip update project mismatch: expected ${requestedProjectId}, got ${loaded.envelope.projectId}`,
        { expected: requestedProjectId, actual: loaded.envelope.projectId },
        'ZIP_PROJECT_MISMATCH'
      );
    }

    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const record = await engine.preview({
      envelope: loaded.envelope,
      sources: loaded.sources || {},
      source: {
        ...(body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {}),
        type: 'zip-update',
        zip: loaded.info,
        workspaceId: route.workspaceId,
        sessionBinding: route.binding,
      },
      workspaceId: route.workspaceId,
    });

    const duplicate = record._duplicate === true;
    const autoApply = body.autoApply === true || body.apply === true || body.confirmed === true;
    let finalRecord = record;
    let applied = false;
    let previewApp = null;

    if (autoApply && record.status === 'pending') {
      finalRecord = await engine.apply(record.id, true);
      applied = finalRecord._alreadyApplied !== true;
  
    }

    sendJson(request, response, duplicate ? 200 : 201, {
      ok: true,
      duplicate,
      alreadyApplied: finalRecord.status === 'applied' && (duplicate || finalRecord._alreadyApplied === true),
      duplicateStatus: duplicate ? record.status : null,
      autoApply,
      autoApplied: applied,
      zip: loaded.info,
      previewApp,
      change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
      deployPlan: applied ? (finalRecord.deployPlan || []) : [],
    });
    return;
  }


  if (request.method === 'POST' && pathname === '/api/updates/from-download') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const downloaded = await readDownloadedZip(body);
    const loaded = await loadZipUpdatePackageFromBuffer(downloaded.buffer, { inputKind: 'download' });

    loaded.info.input = {
      kind: 'download',
      relativePath: downloaded.info.relativePath,
      bytes: downloaded.info.bytes,
      sha256: downloaded.info.sha256,
      mappedFromHost: downloaded.info.mappedFromHost,
    };
    loaded.info.download = downloaded.info;

    const requestedProjectId = String(body.projectId || body.project || '').trim();
    if (requestedProjectId && loaded.envelope.projectId !== requestedProjectId) {
      throw new HttpError(
        400,
        `Downloaded zip update project mismatch: expected ${requestedProjectId}, got ${loaded.envelope.projectId}`,
        { expected: requestedProjectId, actual: loaded.envelope.projectId },
        'ZIP_PROJECT_MISMATCH'
      );
    }

    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const record = await engine.preview({
      envelope: loaded.envelope,
      sources: loaded.sources || {},
      source: {
        ...(body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : {}),
        type: 'downloaded-zip-update',
        zip: loaded.info,
        workspaceId: route.workspaceId,
        sessionBinding: route.binding,
      },
      workspaceId: route.workspaceId,
    });

    const duplicate = record._duplicate === true;
    const autoApply = body.autoApply === true || body.apply === true || body.confirmed === true;
    let finalRecord = record;
    let applied = false;
    let previewApp = null;

    if (autoApply && record.status === 'pending') {
      finalRecord = await engine.apply(record.id, true);
      applied = finalRecord._alreadyApplied !== true;
  
    }

    sendJson(request, response, duplicate ? 200 : 201, {
      ok: true,
      duplicate,
      alreadyApplied: finalRecord.status === 'applied' && (duplicate || finalRecord._alreadyApplied === true),
      duplicateStatus: duplicate ? record.status : null,
      autoApply,
      autoApplied: applied,
      zip: loaded.info,
      previewApp,
      change: engine.publicRecord(finalRecord, { includeReviewToken: true }),
      deployPlan: applied ? (finalRecord.deployPlan || []) : [],
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/changes') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const records = await engine.listChanges({
      status: url.searchParams.get('status') || undefined,
      workspaceId: route.workspaceId,
      limit: url.searchParams.get('limit') || 100,
    });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      ...operatorReadOnlyPayload(route),
      changes: records.map((record) => engine.publicRecord(record, { includeReviewToken: true })),
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/activity') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const page = await activityPageForRoute(store, route, {
      limit: url.searchParams.get('limit'),
      cursor: url.searchParams.get('cursor') || url.searchParams.get('before')
    });
    sendJson(request, response, 200, {
      ok: true,
      ...operatorReadOnlyPayload(route),
      ...page
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/guidance') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    sendJson(request, response, 200, await projectGuidanceSnapshot(runtime, route));
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/guidance') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    sendJson(request, response, 201, await mutateProjectGuidance(runtime, route, body));
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/skills') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const workspace = workspaceRegistry.get(route.workspaceId);
    const files = await projectGuidanceFiles(runtime, workspace);
    const items = await listProjectSkills(workspace, { files });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      total: items.length,
      items
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/threads') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    sendJson(request, response, 200, {
      ok: true,
      ...(await listThreadDetails(store, route))
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/threads/attachment') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceReadFromRequest(sessionBindings, body);
    sendJson(request, response, 200, await readThreadAttachment(runtime, route, body));
    return;
  }

  const v2ThreadCancelMatch = /^\/api\/v2\/threads\/([^/]+)\/cancel$/.exec(pathname);
  if (request.method === 'POST' && v2ThreadCancelMatch) {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const messageId = decodeURIComponent(v2ThreadCancelMatch[1]);
    const result = await cancelThreadTurn(runtime, route, { ...body, messageId });
    const { activityRoute, activity, ...publicResult } = result;
    if (activity) {
      await store.emit('activity.v2.record.removed', {
        workspaceId: route.workspaceId,
        activityId: activity.id,
        session: activityRoute.session,
        binding: activityRoute.binding
      });
    }
    sendJson(request, response, 200, publicResult);
    return;
  }

  const v2ThreadReadMatch = /^\/api\/v2\/threads\/([^/]+)\/read$/.exec(pathname);
  if (request.method === 'POST' && v2ThreadReadMatch) {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const replyMessageId = decodeURIComponent(v2ThreadReadMatch[1]);
    const result = await markThreadReplyRead(runtime, route, { ...body, replyMessageId });
    const { activityRoute, ...publicResult } = result;
    await store.emit('activity.v2.record.saved', v2ActivityAuditPayload(result.activity, activityRoute));
    sendJson(request, response, 200, publicResult);
    return;
  }

  const v2ThreadDetailMatch = /^\/api\/v2\/threads\/([^/]+)$/.exec(pathname);
  if (request.method === 'GET' && v2ThreadDetailMatch) {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const detail = await threadDetail(store, route, decodeURIComponent(v2ThreadDetailMatch[1]));
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      ...detail
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/threads') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const action = String(body.action || body.op || (body.threadId ? 'append' : 'create')).trim().toLowerCase();
    const result = ['append', 'follow-up', 'followup', 'message'].includes(action)
      ? await appendThreadTurn(runtime, route, body, stampActivityRecordsForRoute)
      : ['create', 'send'].includes(action)
        ? await createThreadTurn(runtime, route, body, stampActivityRecordsForRoute)
        : null;
    if (!result) {
      throw new HttpError(400, 'Thread action must be create or append.', undefined, 'THREAD_ACTION_UNSUPPORTED');
    }
    const { activityRoute, ...publicResult } = result;
    await store.emit('activity.v2.record.saved', v2ActivityAuditPayload(result.activity, activityRoute));
    sendJson(request, response, 201, publicResult);
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/artifacts') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const items = canonicalArtifactRecords(await store.listRecords(route.workspaceId, 'artifact'));
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      total: items.length,
      items
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/artifacts/file') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceReadFromRequest(sessionBindings, body);
    const artifactId = String(body.artifactId || body.id || '').trim();
    const serverFile = String(body.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!artifactId || !serverFile) {
      throw new HttpError(400, 'artifactId and serverFile are required.', undefined, 'ARTIFACT_FILE_TARGET_REQUIRED');
    }

    const artifact = canonicalArtifactRecords(await store.listRecords(route.workspaceId, 'artifact'))
      .find((item) => item.id === artifactId && item.serverFile === serverFile);
    if (!artifact) {
      throw new HttpError(404, 'Artifact file not found.', { artifactId, serverFile }, 'ARTIFACT_FILE_NOT_FOUND');
    }

    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      artifactId,
      artifact,
      file: await hydrateServerFileAttachment(store.dataDir, artifact)
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/artifacts') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const action = String(body.action || body.op || '').trim().toLowerCase();

    if (action === 'create' || action === 'add') {
      const files = Array.isArray(body.files) ? body.files : body.file ? [body.file] : [];
      if (files.length !== 1) {
        throw new HttpError(400, 'Artifact creation requires exactly one file.', undefined, 'ARTIFACT_FILE_REQUIRED');
      }

      const id = newArtifactId();
      const saved = await saveArtifactAttachments(store.dataDir, id, files);
      const now = new Date().toISOString();
      const artifact = canonicalArtifactRecord({
        id,
        title: body.title,
        sourceUrl: body.sourceUrl,
        sourceTitle: body.sourceTitle,
        createdAt: now,
        updatedAt: now,
        ...saved[0]
      });

      let items;
      try {
        items = canonicalArtifactRecords(await store.patchRecords(route.workspaceId, 'artifact', { upsert: [artifact] }));
      } catch (error) {
        await deleteArtifactAttachments(store.dataDir, saved);
        throw error;
      }

      await store.emit('records.artifact.patch', {
        workspaceId: route.workspaceId,
        kind: 'artifact',
        action: 'create',
        artifactId: artifact.id,
        total: items.length,
        session: route.session,
        binding: route.binding
      });
      sendJson(request, response, 201, {
        ok: true,
        workspaceId: route.workspaceId,
        artifact,
        total: items.length,
        items
      });
      return;
    }

    if (action === 'delete' || action === 'remove') {
      const artifactId = String(body.artifactId || body.id || '').trim();
      if (!artifactId) throw new HttpError(400, 'artifactId is required.', undefined, 'ARTIFACT_ID_REQUIRED');
      const existing = canonicalArtifactRecords(await store.listRecords(route.workspaceId, 'artifact'));
      const artifact = existing.find((item) => item.id === artifactId);
      if (!artifact) throw new HttpError(404, 'Artifact not found.', { artifactId }, 'ARTIFACT_NOT_FOUND');

      const items = canonicalArtifactRecords(await store.patchRecords(route.workspaceId, 'artifact', { removeIds: [artifactId] }));
      await deleteArtifactAttachments(store.dataDir, [artifact]);
      await store.emit('records.artifact.patch', {
        workspaceId: route.workspaceId,
        kind: 'artifact',
        action: 'delete',
        artifactId,
        total: items.length,
        session: route.session,
        binding: route.binding
      });
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        artifactId,
        total: items.length,
        items
      });
      return;
    }

    throw new HttpError(400, 'Artifact action must be create or delete.', undefined, 'ARTIFACT_ACTION_UNSUPPORTED');
  }

  if (request.method === 'POST' && pathname === '/api/v2/tasks/attachment') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceReadFromRequest(sessionBindings, body);
    const taskId = String(body.taskId || body.id || '').trim();
    const serverFile = String(body.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!taskId || !serverFile) {
      throw new HttpError(400, 'taskId and serverFile are required.', undefined, 'TASK_ATTACHMENT_TARGET_REQUIRED');
    }

    const tasks = await store.listRecords(route.workspaceId, 'task');
    const task = tasks.find((item) => String(item.id || '') === taskId);
    if (!task) throw new HttpError(404, 'Task not found.', { taskId }, 'TASK_NOT_FOUND');
    const attachment = (Array.isArray(task.attachments) ? task.attachments : [])
      .map(canonicalTaskAttachment)
      .find((file) => file && file.serverFile === serverFile);
    if (!attachment) {
      throw new HttpError(404, 'Task attachment not found.', { taskId, serverFile }, 'TASK_ATTACHMENT_NOT_FOUND');
    }

    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      taskId,
      attachment: await hydrateServerFileAttachment(store.dataDir, attachment)
    });
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/task-queues') {
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const state = await taskQueueState(store, sessionBindings, route.workspaceId);
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      taskQueueId: routeTaskQueueId(route),
      queues: state.queues
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/task-queues') {
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const queue = await createTaskQueue(store, sessionBindings, route.workspaceId, body);
    await store.emit('task_queue.created', {
      workspaceId: route.workspaceId,
      taskQueueId: queue.id,
      queue,
      session: route.session,
      binding: route.binding
    });
    const state = await taskQueueState(store, sessionBindings, route.workspaceId);
    sendJson(request, response, 201, {
      ok: true,
      workspaceId: route.workspaceId,
      taskQueueId: routeTaskQueueId(route),
      queue,
      queues: state.queues
    });
    return;
  }

  if (['PATCH', 'DELETE'].includes(request.method) && pathname === '/api/v2/task-queues') {
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const result = await executeTaskQueueMutation(
      runtime,
      route,
      body,
      request.method === 'PATCH' ? 'rename' : 'delete'
    );
    sendJson(request, response, 200, result);
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/task-queues/move-task') {
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const targetQueueId = normalizeTaskQueueId(body.taskQueueId || body.queueId || body.targetQueueId);
    const taskId = String(body.taskId || body.id || '').trim();
    if (!taskId) throw new HttpError(400, 'Task id is required.', undefined, 'TASK_ID_REQUIRED');

    const state = await taskQueueState(store, sessionBindings, route.workspaceId);
    if (!state.queues.some((queue) => queue.id === targetQueueId)) {
      throw new HttpError(404, `Task queue "${targetQueueId}" does not exist.`, { taskQueueId: targetQueueId }, 'TASK_QUEUE_NOT_FOUND');
    }
    const index = state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) {
      throw new HttpError(404, 'Task was not found.', { taskId }, 'TASK_NOT_FOUND');
    }
    const sourceQueueId = normalizeTaskQueueId(state.tasks[index].queueId);
    const now = new Date().toISOString();
    state.tasks[index] = { ...state.tasks[index], queueId: targetQueueId, updatedAt: now };
    await store.setRecords(route.workspaceId, 'task', state.tasks);
    await store.emit('task.queue_moved', {
      workspaceId: route.workspaceId,
      taskId,
      sourceQueueId,
      targetQueueId,
      session: route.session,
      binding: route.binding
    });
    const refreshed = await taskQueueState(store, sessionBindings, route.workspaceId);
    const items = taskRecordsForQueue(refreshed.tasks, sourceQueueId);
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      taskQueueId: sourceQueueId,
      movedTaskId: taskId,
      targetQueueId,
      queues: refreshed.queues,
      total: items.length,
      items,
      allItems: refreshed.tasks
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/tasks') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const ops = taskOperations(body);
    if (!ops.length) {
      throw new HttpError(400, 'Task mutation requires at least one operation.', undefined, 'TASK_OPS_REQUIRED');
    }
    validateV2TaskOps({ ops });

    const result = await executeTaskMutation(runtime, route, {
      action: 'update',
      payload: {
        ops,
        taskQueueId: body.taskQueueId || body.queueId || ''
      }
    }, { origin: 'user' });
    const state = await taskQueueState(store, sessionBindings, route.workspaceId);

    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      appliedCount: result.appliedCount,
      failedCount: result.failedCount,
      total: result.total,
      results: result.results,
      taskQueueId: result.taskQueueId,
      queues: state.queues,
      items: result.tasks,
      allItems: state.tasks,
      nextPriorityTasks: result.nextPriorityTasks
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/ideas') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const ops = taskOperations(body);
    if (!ops.length) {
      throw new HttpError(400, 'Idea mutation requires at least one operation.', undefined, 'IDEA_OPS_REQUIRED');
    }
    validateV2IdeaOps({ ops });

    const result = await executeIdeaMutation(runtime, route, {
      action: 'update',
      payload: { ops }
    });

    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      appliedCount: result.appliedCount,
      failedCount: result.failedCount,
      total: result.total,
      results: result.results,
      items: result.ideas
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/user-messages') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    sendJson(request, response, 201, await enqueueV2UserMessage(runtime, route, body));
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/commands/ingest') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const record = v2CommandActivityRecord(body, route);
    const [activityRecord] = stampActivityRecordsForRoute([record], route);
    const sourceClaim = await claimV2CommandSource(store, route, activityRecord);
    if (sourceClaim.claimed !== true) {
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        activityId: null,
        commandId: activityRecord.commandId,
        duplicate: true,
        ignored: true,
        reason: 'assistant-code-block-already-claimed',
        status: 'ignored',
        executionStatus: 'ignored',
        activity: null,
        delivery: null,
        processing: {
          processedCount: 0,
          failedCount: 0,
          results: [],
          activities: []
        }
      });
      return;
    }

    const exactRecord = await store.getRecord(route.workspaceId, 'activity', activityRecord.id);
    const [existingRecord] = activityRecordsForRoute(exactRecord ? [exactRecord] : [], route);

    if (existingRecord) {
      const processing = await processV2IngestedCommand(runtime, route, existingRecord);
      const activity = processing.activities.at(-1) || existingRecord;
      const delivery = processing.deliveries.at(-1) || null;
      // A duplicate ingest processes nothing, so the status comes from the
      // Delivery the first ingest already created.
      const existingDeliveryRecord = activity.deliveryId
        ? await store.getDelivery(route.workspaceId, activity.deliveryId)
        : null;
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        activityId: activity.id,
        commandId: activity.commandId || existingRecord.commandId || activityRecord.commandId,
        duplicate: true,
        status: activity.status,
        executionStatus: activity.executionStatus,
        deliveryStatus: existingDeliveryRecord ? existingDeliveryRecord.status : 'none',
        activity,
        delivery,
        processing
      });
      return;
    }

    const queuedActivity = await saveV2ActivityRecord(store, route, activityRecord);
    await store.emit('activity.v2.command.ingested', {
      workspaceId: route.workspaceId,
      activityId: queuedActivity.id,
      commandId: queuedActivity.commandId,
      marker: queuedActivity.marker,
      rawHash: queuedActivity.rawHash,
      session: route.session,
      binding: route.binding,
      source: queuedActivity.source
    });

    const processing = await processV2IngestedCommand(runtime, route, queuedActivity);
    const activity = processing.activities.at(-1) || queuedActivity;
    const delivery = processing.deliveries.at(-1) || null;

    sendJson(request, response, 201, {
      ok: true,
      workspaceId: route.workspaceId,
      activityId: activity.id,
      commandId: activity.commandId || activityRecord.commandId,
      duplicate: false,
      status: activity.status,
      executionStatus: activity.executionStatus,
      deliveryStatus: delivery ? 'pending' : 'none',
      activity,
      delivery,
      processing
    });
    return;
  }

  const v2CommandInspectMatch = /^\/api\/v2\/commands\/([^/]+)\/inspect$/.exec(pathname);
  if (request.method === 'GET' && v2CommandInspectMatch) {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    sendJson(request, response, 200, await v2InspectPayload(runtime, route, {
      ...v2InspectQueryFromSearch(url),
      commandId: decodeURIComponent(v2CommandInspectMatch[1])
    }));
    return;
  }

  if (request.method === 'GET' && pathname === '/api/v2/inspect') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
    const query = v2InspectQueryFromSearch(url);
    if (!query.commandId && !query.activityId && !query.deliveryId) {
      throw new HttpError(400, 'v2 inspect requires commandId, activityId, or deliveryId.', undefined, 'V2_INSPECT_TARGET_REQUIRED');
    }
    sendJson(request, response, 200, await v2InspectPayload(runtime, route, query));
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/commands/process-pending') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    sendJson(request, response, 200, await processV2PendingCommands(runtime, route, { limit: body.limit }));
    return;
  }

  const v2CommandExecutionMatch = /^\/api\/v2\/commands\/([^/]+)\/execution$/.exec(pathname);
  if (request.method === 'POST' && v2CommandExecutionMatch) {
    requireMaster(auth, request);
    const commandId = decodeURIComponent(v2CommandExecutionMatch[1]);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const patch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : body;
    const status = String(patch.status || patch.executionStatus || '').trim();
    const record = await store.getActivityRecordByCommandId(
      route.workspaceId,
      activitySessionScope(route).sessionScopeKey,
      commandId
    );
    if (!record) throw new HttpError(404, 'V2 command activity record not found.', { commandId }, 'V2_COMMAND_ACTIVITY_NOT_FOUND');
    const report = v2ExecutionReportFromPatch(patch);
    const saved = await saveV2ActivityWithDelivery(
      store,
      route,
      v2CommandRecordWithExecutionStatus(record, status, patch),
      report,
      patch.deployPlan
    );
    const activity = saved.activity;
    const delivery = saved.payload;
    await store.emit(`activity.v2.command.${activity.executionStatus}`, {
      workspaceId: route.workspaceId,
      activityId: activity.id,
      commandId: activity.commandId,
      deliveryId: delivery ? delivery.deliveryId : null,
      session: route.session,
      binding: route.binding,
    });
    sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, activity, delivery });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/deliveries/claim') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const nowMs = Date.now();
    const leaseMs = Math.max(5_000, Math.min(Number(body.leaseMs || 30_000) || 30_000, 120_000));
    const claimedBy = String(body.claimedBy || body.consumerId || body.controllerId || '').trim().slice(0, 200);
    if (!claimedBy) {
      throw new HttpError(400, 'Delivery claim requires controllerId.', undefined, 'CONTROLLER_ID_REQUIRED');
    }

    const controllerRecords = await store.listRecords(route.workspaceId, 'controller_presence');
    const controller = liveControllerForSession(
      controllerRecords,
      route.binding || route.session,
      claimedBy,
      nowMs
    );
    const providerId = String(route.binding?.providerId || route.session?.providerId || '').trim();
    const sessionKey = String(route.binding?.sessionKey || route.session?.sessionKey || '').trim();
    const liveSessionControllers = controllerRecords.filter((record) => (
      record.providerId === providerId &&
      record.sessionKey === sessionKey &&
      controllerPresenceAlive(record, nowMs)
    ));
    if (!controller) {
      throw new HttpError(
        409,
        'Delivery claim requires a live controller heartbeat for this exact session.',
        {
          controllerId: claimedBy,
          providerId: providerId || null,
          sessionKey: sessionKey || null
        },
        'CONTROLLER_NOT_LIVE'
      );
    }

    const scopeKey = activitySessionScope(route).sessionScopeKey;
    await store.recoverExpiredDeliveryClaims(route.workspaceId, nowMs);
    await supersedeStaleV2IdleReminders(runtime, route, controllerRecords);

    const claim = () => store.claimNextDelivery(route.workspaceId, scopeKey, {
      claimedBy,
      leaseMs,
      nowMs: Date.now()
    });
    let claimed = await claim();
    let idleReminder = null;

    if (!claimed) {
      const [pendingDeliveries, blockedDeliveries, sessionActivities, allDeliveries] = await Promise.all([
        store.listDeliveriesByStatus(route.workspaceId, scopeKey, ['pending']),
        store.listDeliveriesByStatus(route.workspaceId, scopeKey, ['blocked']),
        store.listActivityRecordsForSession(route.workspaceId, scopeKey, providerId, sessionKey),
        store.listDeliveriesByStatus(
          route.workspaceId,
          scopeKey,
          ['pending', 'sending', 'sent', 'confirmed', 'blocked', 'failed']
        )
      ]);
      const delayedRetryAtMs = pendingDeliveries
        .map((delivery) => Number(delivery.retryAtMs || 0) || 0)
        .filter((retryAtMs) => retryAtMs > nowMs)
        .sort((left, right) => left - right)[0] || null;
      if (delayedRetryAtMs) {
        sendJson(request, response, 200, {
          ok: true,
          claimed: false,
          workspaceId: route.workspaceId,
          delivery: null,
          activity: null,
          reason: 'delivery-retry-backoff',
          retryAtMs: delayedRetryAtMs
        });
        return;
      }

      const blocked = blockedDeliveries
        .filter((delivery) => delivery.retryRequested !== true)
        .sort((left, right) => Number(left.position || 0) - Number(right.position || 0))[0] || null;
      if (blocked) {
        sendJson(request, response, 200, {
          ok: true,
          claimed: false,
          workspaceId: route.workspaceId,
          delivery: null,
          activity: null,
          reason: 'delivery-blocked',
          activityId: blocked.activityId || null,
          deliveryId: blocked.id,
          code: blocked.code || 'DELIVERY_BLOCKED',
          error: blocked.error || 'Delivery is blocked.'
        });
        return;
      }

      const records = activityRecordsForRoute(sessionActivities, route);
      const claimSummary = await store.activityClaimSummary(route.workspaceId, scopeKey);
      claimSummary.previousClaims = allDeliveries.filter((delivery) => (
        ['sending', 'sent', 'confirmed', 'failed'].includes(delivery.status)
      )).length;
      idleReminder = await maybeQueueV2IdleReminder(
        runtime,
        route,
        liveSessionControllers,
        records,
        nowMs,
        claimSummary
      );
      claimed = await claim();
    }

    if (!claimed) {
      sendJson(request, response, 200, {
        ok: true,
        claimed: false,
        workspaceId: route.workspaceId,
        delivery: null,
        activity: null,
        reason: idleReminder?.reason || 'no-pending-deliveries',
        idleEpochMs: idleReminder?.idleEpochMs || null,
        idleAfterMs: idleReminder?.thresholdMs || null,
        reminderCount: idleReminder?.reminderCount || 0,
        binding: route.binding
      });
      return;
    }

    const activity = await store.getRecord(
      route.workspaceId,
      'activity',
      claimed.delivery.activityId
    );
    if (!activity) {
      const failed = deliveryWithStatus(claimed.delivery, 'failed', {
        code: 'DELIVERY_ACTIVITY_NOT_FOUND',
        error: 'Canonical Delivery references a missing Activity.',
        nowMs: Date.now()
      });
      await store.updateDelivery(
        route.workspaceId,
        claimed.delivery.id,
        'sending',
        failed
      );
      throw new HttpError(
        500,
        'Canonical Delivery references a missing Activity.',
        {
          deliveryId: claimed.delivery.id,
          activityId: claimed.delivery.activityId
        },
        'DELIVERY_ACTIVITY_NOT_FOUND'
      );
    }

    const projectState = await loadProjectState(store, route.workspaceId, {
      taskQueueId: routeTaskQueueId(route)
    });
    let skillContext;
    try {
      skillContext = await v2ProjectSkillContextForClaim(
        runtime,
        route,
        activity,
        projectState
      );
    } catch (error) {
      const blocked = deliveryWithStatus(claimed.delivery, 'blocked', {
        code: error.code || 'PROJECT_SKILL_CONTEXT_INVALID',
        error: error.message || String(error),
        retryRequested: false,
        nowMs: Date.now()
      });
      const saved = await store.updateDelivery(
        route.workspaceId,
        claimed.delivery.id,
        'sending',
        blocked
      );
      await store.emit('activity.v2.delivery.blocked', {
        workspaceId: route.workspaceId,
        activityId: activity.id,
        deliveryId: claimed.delivery.id,
        code: saved?.code || blocked.code,
        error: saved?.error || blocked.error,
        session: route.session,
        binding: route.binding
      });
      sendJson(request, response, 200, {
        ok: true,
        claimed: false,
        workspaceId: route.workspaceId,
        delivery: null,
        activity,
        reason: 'delivery-blocked',
        activityId: activity.id,
        deliveryId: claimed.delivery.id,
        code: saved?.code || blocked.code,
        error: saved?.error || blocked.error
      });
      return;
    }

    let hydratedFiles;
    try {
      hydratedFiles = await hydrateV2DeliveryFiles(
        runtime,
        route.workspaceId,
        claimed.payload.files || []
      );
    } catch (error) {
      const deferred = retryableDeliveryFailure(claimed.delivery, {
        code: 'DELIVERY_FILE_HYDRATION_FAILED',
        error: `Delivery file hydration failed: ${error.message || String(error)}`,
        nowMs: Date.now()
      });
      const saved = await store.updateDelivery(
        route.workspaceId,
        claimed.delivery.id,
        'sending',
        deferred
      );
      await store.emit('activity.v2.delivery.deferred', {
        workspaceId: route.workspaceId,
        activityId: activity.id,
        deliveryId: claimed.delivery.id,
        code: saved?.retryCode || saved?.code || 'DELIVERY_FILE_HYDRATION_FAILED',
        error: String(error.message || error).slice(0, 1000),
        details: error.details || null,
        retryAtMs: saved?.retryAtMs || null,
        session: route.session,
        binding: route.binding
      });
      sendJson(request, response, 200, {
        ok: true,
        claimed: false,
        workspaceId: route.workspaceId,
        delivery: null,
        activity: null,
        reason: 'delivery-deferred',
        activityId: activity.id,
        deliveryId: claimed.delivery.id,
        code: saved?.retryCode || saved?.code || 'DELIVERY_FILE_HYDRATION_FAILED',
        error: String(error.message || error).slice(0, 1000),
        retryAtMs: saved?.retryAtMs || null
      });
      return;
    }

    const delivery = {
      ...claimed.payload,
      text: skillContext.placement === 'delivery'
        ? appendProjectSkillContext(claimed.payload.text, skillContext.text)
        : claimed.payload.text,
      files: hydratedFiles,
      // Расширение возобновляет заблокированную загрузкой доставку по этим
      // полям. Раньше оно читало их из activity.delivery, которой больше нет.
      status: claimed.delivery.status,
      attempt: claimed.delivery.attempt,
      retryingBlocked: claimed.delivery.retryingBlocked === true,
      code: claimed.delivery.code || null,
      error: claimed.delivery.error || null
    };
    await store.emit('activity.v2.delivery.sending', {
      workspaceId: route.workspaceId,
      activityId: activity.id,
      deliveryId: delivery.deliveryId,
      claimedBy,
      claimUntilMs: claimed.delivery.claimUntilMs || null,
      session: route.session,
      binding: route.binding
    });

    let reminderWithRefreshers = null;
    try {
      const [sessionActivities, allDeliveries, claimSummary] = await Promise.all([
        store.listActivityRecordsForSession(
          route.workspaceId,
          scopeKey,
          providerId,
          sessionKey
        ),
        store.listDeliveriesByStatus(
          route.workspaceId,
          scopeKey,
          ['pending', 'sending', 'sent', 'confirmed', 'blocked', 'failed']
        ),
        store.activityClaimSummary(route.workspaceId, scopeKey)
      ]);
      const records = activityRecordsForRoute(sessionActivities, route);
      const directThreadDelivery = activity.activityType === 'thread-message';
      const previousClaims = allDeliveries.filter((item) => (
        ['sending', 'sent', 'confirmed'].includes(item.status)
      )).length;
      const reminder = activity.activityType === 'project-idle-reminder' || directThreadDelivery
        ? { text: null, ordinal: null, periodic: false }
        : v2ProjectReminderForClaim(
            records,
            projectState,
            previousClaims,
            claimSummary.lastProcessedCommand,
            claimSummary.activeCommands
          );
      const reminderText = skillContext.placement === 'reminder'
        ? appendProjectSkillContext(reminder.text, skillContext.text)
        : reminder.text;
      if (reminderText) {
        await tracePromptDelivery(store, {
          workspaceId: route.workspaceId,
          sessionKey: route.session?.sessionKey || null,
          trigger: 'command-report',
          pack: 'reminder',
          text: reminderText,
          status: 'attached',
          detail: {
            ordinal: reminder.ordinal,
            periodic: reminder.periodic,
            deliveryId: delivery.deliveryId || null
          }
        });
      }
      const deliveryOrdinal = Math.max(1, previousClaims);
      const refreshers = directThreadDelivery
        ? []
        : await promptRefreshersForClaim({
            store,
            workspaceRegistry,
            runnerClient,
            workspaceId: route.workspaceId,
            sessionKey: route.session?.sessionKey || null,
            deliveryOrdinal
          });
      for (const extra of refreshers) {
        await tracePromptDelivery(store, extra.entry);
      }
      reminderWithRefreshers = [reminderText, ...refreshers.map((extra) => extra.text)]
        .filter(Boolean)
        .join('\n\n') || null;
    } catch (error) {
      await store.emit('activity.v2.delivery.companion.failed', {
        workspaceId: route.workspaceId,
        activityId: activity.id,
        deliveryId: delivery.deliveryId || null,
        code: error.code || 'DELIVERY_COMPANION_FAILED',
        error: String(error.message || error).slice(0, 1000),
        session: route.session,
        binding: route.binding
      });
    }

    sendJson(request, response, 200, {
      ok: true,
      claimed: true,
      workspaceId: route.workspaceId,
      delivery,
      activity,
      projectReminder: reminderWithRefreshers
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/v2/deliveries/pending') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const scope = activitySessionScope(route);
    const deliveryRecords = await store.listDeliveriesByStatus(
      route.workspaceId,
      scope.sessionScopeKey,
      ['pending']
    );
    const joined = (await Promise.all(
      deliveryRecords.map((delivery) => store.getDeliveryPayload(route.workspaceId, delivery.id))
    )).filter(Boolean);
    const deliveries = joined.map(({ delivery, payload }) => ({
      ...payload,
      status: delivery.status,
      attempt: delivery.attempt,
      retryAtMs: delivery.retryAtMs || null,
      retryCode: delivery.retryCode || null,
      code: delivery.code || null,
      error: delivery.error || null
    }));
    const activities = (await Promise.all(
      deliveryRecords.map((delivery) => store.getRecord(
        route.workspaceId,
        'activity',
        delivery.activityId
      ))
    )).filter(Boolean);
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      deliveries,
      deliveryCount: deliveries.length,
      activities,
      activityCount: activities.length
    });
    return;
  }

  const v2DeliveryResendMatch = /^\/api\/v2\/deliveries\/([^/]+)\/resend$/.exec(pathname);
  if (request.method === 'POST' && v2DeliveryResendMatch) {
    requireMaster(auth, request);
    const deliveryId = decodeURIComponent(v2DeliveryResendMatch[1]);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const scope = activitySessionScope(route);
    const current = await store.getDelivery(route.workspaceId, deliveryId);
    if (!current || current.sessionScopeKey !== scope.sessionScopeKey) {
      throw new HttpError(404, 'Delivery record not found.', { deliveryId }, 'V2_DELIVERY_NOT_FOUND');
    }

    const activity = await store.getRecord(route.workspaceId, 'activity', current.activityId);
    if (!activity) {
      throw new HttpError(
        500,
        'Delivery references a missing Activity record.',
        { deliveryId, activityId: current.activityId },
        'V2_DELIVERY_ACTIVITY_MISSING'
      );
    }
    if (activity.activityType === 'thread-message' && current.status !== 'blocked') {
      throw new HttpError(
        409,
        'Thread delivery is retried only by its Gate-owned claim lifecycle.',
        { deliveryId, activityId: activity.id || null },
        'THREAD_DELIVERY_RESEND_FORBIDDEN'
      );
    }

    const nowMs = Date.now();
    if (current.status === 'sending' && Number(current.claimUntilMs || 0) > nowMs) {
      throw new HttpError(
        409,
        'Delivery is still being submitted.',
        { deliveryId, claimUntilMs: current.claimUntilMs || null },
        'V2_DELIVERY_IN_PROGRESS'
      );
    }

    let saved = current;
    let requeued = false;
    let retryRequested = false;
    if (current.status === 'blocked') {
      saved = await store.updateDelivery(
        route.workspaceId,
        current.id,
        'blocked',
        deliveryWithStatus(current, 'blocked', {
          code: current.code || 'DELIVERY_BLOCKED',
          error: current.error || 'Delivery is blocked.',
          retryRequested: true,
          reason: body.reason || 'manual-send-again'
        })
      );
      requeued = true;
      retryRequested = true;
    } else if (current.status !== 'pending') {
      saved = await store.updateDelivery(
        route.workspaceId,
        current.id,
        current.status,
        deliveryWithStatus(current, 'pending', {
          reason: body.reason || 'manual-send-again'
        })
      );
      requeued = true;
    }
    if (!saved) {
      const latest = await store.getDelivery(route.workspaceId, current.id);
      const reusablePending = Boolean(
        latest &&
        latest.sessionScopeKey === scope.sessionScopeKey &&
        latest.status === 'pending'
      );
      const reusableBlocked = Boolean(
        latest &&
        latest.sessionScopeKey === scope.sessionScopeKey &&
        latest.status === 'blocked' &&
        latest.retryRequested === true
      );
      if (!reusablePending && !reusableBlocked) {
        throw new HttpError(
          409,
          'Delivery status changed before resend was applied.',
          { deliveryId, expectedStatus: current.status, actualStatus: latest?.status || null },
          'V2_DELIVERY_STATUS_CONFLICT'
        );
      }
      saved = latest;
      requeued = false;
      retryRequested = reusableBlocked;
    }

    const joined = await store.getDeliveryPayload(route.workspaceId, saved.id);
    const delivery = {
      ...joined.payload,
      status: joined.delivery.status,
      attempt: joined.delivery.attempt,
      retryAtMs: joined.delivery.retryAtMs || null,
      retryCode: joined.delivery.retryCode || null,
      code: joined.delivery.code || null,
      error: joined.delivery.error || null
    };
    if (requeued) {
      await store.emit(
        retryRequested
          ? 'activity.v2.delivery.retry-requested'
          : 'activity.v2.delivery.resend.queued',
        {
          workspaceId: route.workspaceId,
          activityId: activity.id,
          deliveryId: delivery.deliveryId,
          reused: true,
          requeued: true,
          session: route.session,
          binding: route.binding
        }
      );
    }
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      activity,
      delivery,
      reused: true,
      requeued,
      retryRequested
    });
    return;
  }

  const v2DeliveryMatch = /^\/api\/v2\/deliveries\/([^/]+)$/.exec(pathname);
  if (request.method === 'POST' && v2DeliveryMatch) {
    requireMaster(auth, request);
    const deliveryId = decodeURIComponent(v2DeliveryMatch[1]);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const scope = activitySessionScope(route);
    const patch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
      ? body.patch
      : body;
    const requestedStatus = String(patch.status || '').trim();
    const current = await store.getDelivery(route.workspaceId, deliveryId);
    if (!current || current.sessionScopeKey !== scope.sessionScopeKey) {
      throw new HttpError(404, 'Delivery record not found.', { deliveryId }, 'V2_DELIVERY_NOT_FOUND');
    }

    const activity = await store.getRecord(route.workspaceId, 'activity', current.activityId);
    if (!activity) {
      throw new HttpError(
        500,
        'Delivery references a missing Activity record.',
        { deliveryId, activityId: current.activityId },
        'V2_DELIVERY_ACTIVITY_MISSING'
      );
    }
    if (activity.activityType === 'thread-message' && requestedStatus === 'pending') {
      throw new HttpError(
        409,
        'Thread delivery cannot be manually requeued; Gate owns its claim recovery lifecycle.',
        { deliveryId, activityId: activity.id || null },
        'THREAD_DELIVERY_REQUEUE_FORBIDDEN'
      );
    }

    const next = requestedStatus === 'retry'
      ? retryableDeliveryFailure(current, patch)
      : deliveryWithStatus(current, requestedStatus, patch);
    let saved;
    if (activity.activityType === 'thread-message' && ['sent', 'confirmed'].includes(next.status)) {
      const result = await store.confirmCanonicalThreadDelivery(
        route.workspaceId,
        activity.source?.threadMessageId,
        current.id,
        current.status,
        next,
        new Date().toISOString()
      );
      saved = result.delivery;
    } else {
      saved = await store.updateDelivery(
        route.workspaceId,
        current.id,
        current.status,
        next
      );
    }
    if (!saved) {
      throw new HttpError(
        409,
        'Delivery status changed before update was applied.',
        { deliveryId, expectedStatus: current.status },
        'V2_DELIVERY_STATUS_CONFLICT'
      );
    }

    const joined = await store.getDeliveryPayload(route.workspaceId, saved.id);
    const delivery = {
      ...joined.payload,
      status: joined.delivery.status,
      attempt: joined.delivery.attempt,
      retryAtMs: joined.delivery.retryAtMs || null,
      retryCode: joined.delivery.retryCode || null,
      code: joined.delivery.code || null,
      error: joined.delivery.error || null
    };
    await store.emit(`activity.v2.delivery.${saved.status}`, {
      workspaceId: route.workspaceId,
      activityId: activity.id,
      deliveryId: delivery.deliveryId,
      session: route.session,
      binding: route.binding
    });
    sendJson(request, response, 200, {
      ok: true,
      workspaceId: route.workspaceId,
      delivery,
      activity
    });
    return;
  }

  if (pathname === '/api/events') {
    requireMaster(auth, request);

    if (request.method === 'GET') {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      const eventsPage = await store.eventsAfter(url.searchParams.get('after') || 0, {
        workspaceId: route.workspaceId,
        before: url.searchParams.get('before') || 0,
        limit: url.searchParams.get('limit') || 120
      });
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        ...operatorReadOnlyPayload(route),
        ...eventsPage,
        events: (eventsPage.events || []).filter((event) => event.type !== 'records.activity.patch')
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const route = authorizeWorkspaceFromRequest(sessionBindings, body);
      const type = String(body.type || body.kind || 'activity.event').trim() || 'activity.event';
      const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? body.payload
        : {};
      const event = await store.emit(type, {
        ...payload,
        workspaceId: route.workspaceId,
        session: route.session,
        binding: route.binding,
        source: body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source : null
      });
      sendJson(request, response, 201, { ok: true, workspaceId: route.workspaceId, event });
      return;
    }
  }

  if (request.method === 'POST' && pathname === '/api/records/patch') {
    requireMaster(auth, request);
    const body = await readJsonBody(request);
    const route = authorizeWorkspaceFromRequest(sessionBindings, body);
    const kind = String(body.kind || '').trim();
    if (!kind) throw new HttpError(400, 'record kind is required.', undefined, 'RECORD_KIND_REQUIRED');
    if (kind === 'idea') {
      throw new HttpError(
        400,
        'Idea mutations must use /api/v2/ideas.',
        undefined,
        'IDEA_MUTATION_REQUIRES_V2'
      );
    }
    if (kind === 'artifact') {
      throw new HttpError(
        400,
        'Artifact mutations must use /api/v2/artifacts.',
        undefined,
        'ARTIFACT_MUTATION_REQUIRES_V2'
      );
    }
    if (kind === 'thread' || kind === 'thread_message') {
      throw new HttpError(
        400,
        'Thread mutations must use /api/v2/threads.',
        undefined,
        'THREAD_MUTATION_REQUIRES_V2'
      );
    }
    const rawUpsert = Array.isArray(body.upsert) ? body.upsert : [];
    const rawRemoveIds = Array.isArray(body.removeIds) ? body.removeIds : Array.isArray(body.deleteIds) ? body.deleteIds : [];
    const patch = {
      upsert: recordKindIsActivity(kind) ? stampActivityRecordsForRoute(rawUpsert, route) : rawUpsert,
      removeIds: recordKindIsActivity(kind) ? activityRemoveIdsForRoute(rawRemoveIds, route) : rawRemoveIds
    };
    const rawItems = await store.patchRecords(route.workspaceId, kind, patch);
    const items = recordKindIsActivity(kind) ? activityRecordsForRoute(rawItems, route) : rawItems;
    if (!recordKindIsActivity(kind)) {
      await store.emit(`records.${kind}.patch`, {
        workspaceId: route.workspaceId,
        kind,
        upserted: patch.upsert.length,
        removed: patch.removeIds.length,
        total: items.length,
        request: body,
        patch,
        items
      });
    }
    sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, kind, total: items.length, items });
    return;
  }

  if (pathname === '/api/records') {
    requireMaster(auth, request);

    if (request.method === 'GET') {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      const kind = String(url.searchParams.get('kind') || '').trim();
      if (!kind) throw new HttpError(400, 'record kind is required.', undefined, 'RECORD_KIND_REQUIRED');
      if (kind === 'artifact') {
        throw new HttpError(
          400,
          'Artifact reads must use /api/v2/artifacts.',
          undefined,
          'ARTIFACT_READ_REQUIRES_V2'
        );
      }
      if (kind === 'thread' || kind === 'thread_message') {
        throw new HttpError(
          400,
          'Thread reads must use /api/v2/threads.',
          undefined,
          'THREAD_READ_REQUIRES_V2'
        );
      }
      const rawItems = await store.listRecords(route.workspaceId, kind);
      const queueState = kind === 'task'
        ? await taskQueueState(store, sessionBindings, route.workspaceId)
        : null;
      const items = recordKindIsActivity(kind)
        ? activityRecordsForRoute(rawItems, route)
        : kind === 'task'
          ? taskRecordsForQueue(rawItems, routeTaskQueueId(route))
          : rawItems;
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        kind,
        ...(kind === 'task' ? {
          taskQueueId: routeTaskQueueId(route),
          queues: queueState.queues,
          allItems: queueState.tasks
        } : {}),
        total: items.length,
        items
      });
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      const route = authorizeWorkspaceFromRequest(sessionBindings, body);
      const kind = String(body.kind || '').trim();
      if (!kind) throw new HttpError(400, 'record kind is required.', undefined, 'RECORD_KIND_REQUIRED');
      if (kind === 'idea') {
        throw new HttpError(
          400,
          'Idea mutations must use /api/v2/ideas.',
          undefined,
          'IDEA_MUTATION_REQUIRES_V2'
        );
      }
      if (kind === 'artifact') {
        throw new HttpError(
          400,
          'Artifact mutations must use /api/v2/artifacts.',
          undefined,
          'ARTIFACT_MUTATION_REQUIRES_V2'
        );
      }
      if (kind === 'thread' || kind === 'thread_message') {
        throw new HttpError(
          400,
          'Thread mutations must use /api/v2/threads.',
          undefined,
          'THREAD_MUTATION_REQUIRES_V2'
        );
      }
      if (recordKindIsActivity(kind)) {
        throw new HttpError(400, 'Activity records are session-scoped and must use /api/records/patch.', undefined, 'ACTIVITY_SET_FORBIDDEN');
      }
      const inputItems = body.items || body.records || [];
      const items = await store.setRecords(route.workspaceId, kind, inputItems);
      await store.emit(`records.${kind}.set`, {
        workspaceId: route.workspaceId,
        kind,
        total: items.length,
        request: body,
        items
      });
      sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, kind, total: items.length, items });
      return;
    }
  }

  if (request.method === 'GET' && pathname === '/api/backups') {
    requireMaster(auth, request);
    const route = authorizeWorkspaceReadFromSearch(sessionBindings, url, {
      projectId: url.searchParams.get('projectId') || undefined,
    });
    const backups = await engine.listBackups({
      projectId: url.searchParams.get('projectId') || undefined,
      workspaceId: route.workspaceId,
      limit: url.searchParams.get('limit') || 100,
    });
    sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, ...operatorReadOnlyPayload(route), backups });
    return;
  }

  const match = /^\/api\/changes\/([^/]+)(?:\/(package|file|inspect|apply|reject|rollback))?$/.exec(pathname);
  if (match) {
    const id = match[1];
    const action = match[2] || null;
    const authorization = await authorizeChange(auth, engine, request, id);

    if (request.method === 'GET' && !action) {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      assertRouteMatchesChange(route, authorization.record);
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        ...operatorReadOnlyPayload(route),
        change: engine.publicRecord(authorization.record, { includeReviewToken: authorization.master }),
      });
      return;
    }

    if (request.method === 'GET' && action === 'inspect') {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      assertRouteMatchesChange(route, authorization.record);
      const events = await changeInspectEvents(store, route.workspaceId, authorization.record, {
        maxEvents: url.searchParams.get('maxEvents') || url.searchParams.get('limit')
      });
      sendJson(request, response, 200, {
        ok: true,
        workspaceId: route.workspaceId,
        ...operatorReadOnlyPayload(route),
        changeId: authorization.record.id,
        payloadId: authorization.record.payloadId || null,
        change: engine.publicRecord(authorization.record, { includeReviewToken: authorization.master }),
        events,
        eventCount: events.length
      });
      return;
    }

    if (request.method === 'GET' && action === 'package') {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      assertRouteMatchesChange(route, authorization.record);
      sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, ...operatorReadOnlyPayload(route), package: await engine.getPackage(id) });
      return;
    }

    if (request.method === 'GET' && action === 'file') {
      const route = authorizeWorkspaceReadFromSearch(sessionBindings, url);
      assertRouteMatchesChange(route, authorization.record);
      const relativePath = url.searchParams.get('path');
      const kind = url.searchParams.get('kind') || 'diff';
      if (!relativePath) throw new HttpError(400, 'path query parameter is required.', undefined, 'PATH_REQUIRED');
      const content = await engine.getSnapshot(id, relativePath, kind);
      sendJson(request, response, 200, { ok: true, workspaceId: route.workspaceId, ...operatorReadOnlyPayload(route), exists: content !== null, content });
      return;
    }

    if (request.method === 'POST' && action === 'apply') {
      const body = await readJsonBody(request);
      const route = authorizeWorkspaceFromRequest(sessionBindings, body);
      assertRouteMatchesChange(route, authorization.record);
      const record = await engine.apply(id, body.confirmed === true);
      const alreadyApplied = record._alreadyApplied === true;
      const previewApp = null;
      const runtimeState = await runtimeStateForRoute(store, route);
      sendJson(request, response, 200, {
        ok: true,
        alreadyApplied,
        previewApp,
        runtimeState,
        lastAppliedUpdate: record.lastAppliedUpdate || runtimeState.lastAppliedUpdate || null,
        change: engine.publicRecord(record),
        deployPlan: alreadyApplied ? [] : (record.deployPlan || [])
      });
      return;
    }

    if (request.method === 'POST' && action === 'reject') {
      const body = await readJsonBody(request);
      const route = authorizeWorkspaceFromRequest(sessionBindings, body);
      assertRouteMatchesChange(route, authorization.record);
      const record = await engine.reject(id, body?.reason || 'rejected-via-api');
      sendJson(request, response, 200, { ok: true, change: engine.publicRecord(record) });
      return;
    }

    if (request.method === 'POST' && action === 'rollback') {
      const body = await readJsonBody(request);
      const route = authorizeWorkspaceFromRequest(sessionBindings, body);
      assertRouteMatchesChange(route, authorization.record);
      const force = authorization.master && body.force === true;
      const record = await engine.rollback(id, { force });
      sendJson(request, response, 200, { ok: true, change: engine.publicRecord(record) });
      return;
    }
  }

  throw new HttpError(404, 'Route not found.', undefined, 'NOT_FOUND');
}

async function reconcileContainerRunners(runtime = {}, options = {}) {
  const { workspaceRegistry, hostCommands } = runtime;
  const ensureRunnerService = options.ensureRunnerService || ensureRunnerServiceForWorkspace;
  const composePath = path.join(workspaceRegistry.root, 'docker-compose.yml');
  const reconciled = [];

  for (const workspace of workspaceRegistry.listPublic()) {
    if (workspace.runner?.mode !== 'container') continue;
    const runnerCompose = await ensureRunnerService({ composePath, workspace });
    const runnerProvisioning = await hostCommands.enqueueRunnerEnsure(workspace.id);
    reconciled.push({ workspaceId: workspace.id, runnerCompose, runnerProvisioning });
  }

  return reconciled;
}

async function startServer() {
  const runtime = await createRuntime();
  await reconcileContainerRunners(runtime);
  const activityWss = new WebSocketServer({ noServer: true });
  activityWss.on('connection', (ws, _request, route) => {
    attachActivityStreamConnection(runtime, ws, route).catch((error) => {
      console.warn('[itera] activity stream connection failed:', error);
      if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'activity stream failed');
    });
  });
  const server = http.createServer((request, response) => {
    attachGateAutoRestart(runtime, request, response);
    // Slow request logging keeps an overloaded Gate observable and identifies
    // the concrete endpoint that is holding up other callers.
    const startedAtMs = Date.now();
    response.once('finish', () => {
      const elapsedMs = Date.now() - startedAtMs;
      if (elapsedMs < SLOW_REQUEST_LOG_MS) return;
      console.warn(`[itera] slow request ${elapsedMs}ms ${request.method} ${String(request.url || '').slice(0, 200)}`);
    });
    handleRequest(runtime, request, response).catch((error) => {
      const numericStatus = Number(error.status);
      const status = error instanceof HttpError
        ? error.status
        : Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus <= 599
          ? numericStatus
          : 500;
      if (status >= 500) console.error(error);
      sendJson(request, response, status, {
        ok: false,
        error: {
          code: error.code || 'INTERNAL_ERROR',
          message: error.message || 'Internal server error.',
          details: error.details,
        },
      });
    });
  });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
    const upgrade = decodeURIComponent(url.pathname).startsWith('/preview/')
      ? handlePreviewUpgrade(runtime, request, socket, head)
      : handleActivityStreamUpgrade(runtime, request, socket, head, activityWss);
    upgrade.catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error.message || 'WebSocket upgrade failed.';
      socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Error'}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}\n`);
      socket.destroy();
    });
  });

  await new Promise((resolve) => server.listen(PORT, HOST, resolve));
  console.log('');
  console.log('itera local change server');
  console.log(`URL: http://127.0.0.1:${PORT}`);
  console.log(`Pairing code: ${runtime.auth.pairingCode}`);
  console.log('The server is bound to localhost by docker-compose.');
  for (const hostname of publicHostnames()) {
    console.log(`Published publicly as ${hostname} — public surface only (server/src/public-surface.js).`);
  }
  console.log('');

  // Страховка рабочего дерева. Пишет в теневые ref-ы, ничего не трогает в
  // рабочем дереве и не зависит от того, кто именно изменил файлы — Gate,
  // terminal/exec, сторонний агент или человек.
  const snapshotWorker = createWorkspaceSnapshotWorker({ workspaceRegistry: runtime.workspaceRegistry });
  snapshotWorker.start();

  let shutdownStarted = false;
  const shutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    snapshotWorker.stop();
    server.close(async () => {
      try {
        await runtime.store.close();
      } catch (error) {
        console.warn('[itera] Gate store shutdown failed:', error.message);
      }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, runtime, snapshotWorker };
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { assertV2ThreadReplyPriority, attachActivityStreamConnection, attachGateAutoRestart, buildProjectContext, buildProjectSnapshotContext, captureWorkspaceCommandLifecycle, createRuntime, finalizeWorkspaceCommandLifecycle, gateSourceState, handleActivityStreamUpgrade, handlePreviewUpgrade, handleRequest, promptRefreshersForClaim, previewFailureRefresher, previewFailureText, recoverInterruptedV2Commands, reconcileContainerRunners, requestProjectRunnerRestarts, resolveWorkspaceLifecycleAdapter, scheduleGateRestart, startServer, workspaceCommandLifecycleFromRecord, workspaceSnapshotChanged, workspaceSnapshotDeltaPaths, withWorkspaceCommandLock };
