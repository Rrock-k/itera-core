'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { proxyWebSocketUpgrade } = require('./websocket-proxy');
const path = require('node:path');
const {
  createNodeFilesPort,
  createNodeGitPort,
} = require('../../packages/adapter-node/src/index.js');
const { HttpError, runnerCodeHash } = require('./util');
const { createTerminalJobStore } = require('./terminal-job-store');
const { matchesAny } = require('./glob');
const { assertNoSymlinkTraversal, normalizeRelativePath } = require('./security');
const { buildProjectSnapshot } = require('./snapshot');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.ITERA_RUNNER_PORT || process.env.PORT || 17374);
const PROJECT_ROOT = path.resolve(process.env.ITERA_PROJECT_ROOT || '/project');
const DATA_DIR = path.resolve(process.env.ITERA_DATA_DIR || '/data');
const WORKSPACE_ID = String(process.env.ITERA_WORKSPACE_ID || '').trim() || null;
const RUNNER_ID = String(process.env.ITERA_RUNNER_ID || WORKSPACE_ID || 'project-runner').trim();
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CONTEXT_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_APP_PORT = Number(process.env.ITERA_PREVIEW_PORT || 5173);
const DEFAULT_APP_SCRIPT = '.itera/preview.sh';
const DEFAULT_APP_READY_PATH = '/';
const DEFAULT_APP_READY_TIMEOUT_MS = 30_000;
// Stays under the Gate's own 45s app-preview budget so a slow page fails here,
// with app logs attached, instead of being aborted a layer up.
const DEFAULT_APP_PROXY_TIMEOUT_MS = 30_000;
const MAX_APP_PROXY_TIMEOUT_MS = 40_000;
const DEFAULT_APP_SHUTDOWN_TIMEOUT_MS = 2_000;
const APP_LOG_MAX_LINES = 200;
const RUNNER_RESTART_POLL_MS = 250;
const RUNNER_RESTART_EXIT_DELAY_MS = 150;
// Read once, at startup, so it describes the code this process actually loaded
// rather than whatever the bind mount holds by the time health is polled.
const RUNNER_CODE_HASH = runnerCodeHash();

const PREVIEW_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

let previewApp = {
  child: null,
  config: null,
  state: 'stopped',
  startedAt: null,
  readyAt: null,
  stoppedAt: null,
  exitCode: null,
  exitSignal: null,
  lastError: null,
  logs: [],
};
let previewAppStartPromise = null;
let runnerRestartPending = false;
let runnerRestartReason = null;
let runnerRestartTimer = null;
const runnerPorts = {
  files: createNodeFilesPort({ root: PROJECT_ROOT }),
  git: createNodeGitPort({ root: PROJECT_ROOT }),
};
const terminalJobs = createTerminalJobStore({
  dataDir: DATA_DIR,
  projectRoot: PROJECT_ROOT,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleRunnerRestartPoll(delayMs = RUNNER_RESTART_POLL_MS) {
  if (runnerRestartTimer) return false;
  runnerRestartTimer = setTimeout(async () => {
    runnerRestartTimer = null;
    if (!runnerRestartPending) return;

    try {
      const activeJobs = await terminalJobs.active();
      if (activeJobs.length) {
        scheduleRunnerRestartPoll();
        return;
      }
    } catch (error) {
      console.warn('[itera-runner] could not inspect terminal jobs before restart:', error.message);
      scheduleRunnerRestartPoll();
      return;
    }

    const exitTimer = setTimeout(() => process.exit(0), RUNNER_RESTART_EXIT_DELAY_MS);
    if (typeof exitTimer.unref === 'function') exitTimer.unref();
  }, Math.max(0, Number(delayMs) || 0));
  if (typeof runnerRestartTimer.unref === 'function') runnerRestartTimer.unref();
  return true;
}

async function requestRunnerRestartWhenIdle(reason = 'runner-source-changed') {
  runnerRestartPending = true;
  runnerRestartReason = String(reason || 'runner-source-changed').trim().slice(0, 200) || 'runner-source-changed';
  const activeJobs = await terminalJobs.active();
  scheduleRunnerRestartPoll(activeJobs.length ? RUNNER_RESTART_POLL_MS : 0);
  return {
    pending: true,
    reason: runnerRestartReason,
    activeJobCount: activeJobs.length,
    activeJobs: activeJobs.map((job) => ({
      executionId: job.executionId,
      requestId: job.requestId,
      state: job.state
    }))
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    return await fetch(url, {
      ...options,
      signal: controller?.signal,
    });
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function appendAppLog(stream, chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    previewApp.logs.push({ at: new Date().toISOString(), stream, text: line.slice(0, 2000) });
  }
  if (previewApp.logs.length > APP_LOG_MAX_LINES) previewApp.logs.splice(0, previewApp.logs.length - APP_LOG_MAX_LINES);
}

function normalizeReadyPath(value = DEFAULT_APP_READY_PATH) {
  const readyPath = String(value || DEFAULT_APP_READY_PATH).trim() || DEFAULT_APP_READY_PATH;
  return readyPath.startsWith('/') ? readyPath : '/' + readyPath;
}

function sanitizeAppPort(value = DEFAULT_APP_PORT) {
  const port = Number(value || DEFAULT_APP_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new HttpError(400, `Invalid preview app port: ${value}`, undefined, 'RUNNER_APP_BAD_PORT');
  }
  return port;
}

function publicPreviewAppState(extra = {}) {
  return {
    ok: true,
    enabled: previewApp.config?.enabled === true,
    state: previewApp.state,
    pid: previewApp.child?.pid || null,
    startedAt: previewApp.startedAt,
    readyAt: previewApp.readyAt,
    stoppedAt: previewApp.stoppedAt,
    exitCode: previewApp.exitCode,
    exitSignal: previewApp.exitSignal,
    lastError: previewApp.lastError,
    config: previewApp.config ? {
      enabled: previewApp.config.enabled,
      script: previewApp.config.script,
      port: previewApp.config.port,
      readyPath: previewApp.config.readyPath,
      readyTimeoutMs: previewApp.config.readyTimeoutMs,
      proxyTimeoutMs: previewApp.config.proxyTimeoutMs,
    } : null,
    logs: previewApp.logs.slice(-40),
    ...extra,
  };
}

async function readPreviewAppConfig() {
  const configPath = path.resolve(PROJECT_ROOT, '.itera', 'preview.json');
  let raw = {};

  try {
    raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        enabled: false,
        script: DEFAULT_APP_SCRIPT,
        port: DEFAULT_APP_PORT,
        readyPath: DEFAULT_APP_READY_PATH,
        readyTimeoutMs: DEFAULT_APP_READY_TIMEOUT_MS,
        proxyTimeoutMs: DEFAULT_APP_PROXY_TIMEOUT_MS,
        missingConfig: true,
      };
    }
    throw new HttpError(400, `Invalid .itera/preview.json: ${error.message}`, undefined, 'RUNNER_APP_BAD_CONFIG');
  }

  const script = normalizeRelativePath(raw.script || raw.start || DEFAULT_APP_SCRIPT);
  return {
    enabled: raw.enabled !== false,
    script,
    port: sanitizeAppPort(raw.port || raw.previewPort || DEFAULT_APP_PORT),
    readyPath: normalizeReadyPath(raw.readyPath || raw.healthPath || DEFAULT_APP_READY_PATH),
    readyTimeoutMs: Math.max(1000, Math.min(Number(raw.readyTimeoutMs || DEFAULT_APP_READY_TIMEOUT_MS), 120_000)),
    proxyTimeoutMs: Math.max(
      1000,
      Math.min(Number(raw.proxyTimeoutMs || DEFAULT_APP_PROXY_TIMEOUT_MS), MAX_APP_PROXY_TIMEOUT_MS)
    ),
  };
}

function previewProcessGroupAlive(processGroupId) {
  if (!processGroupId) return false;
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function signalPreviewProcessGroup(processGroupId, signal) {
  if (!processGroupId) return;
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function waitForPreviewProcessGroupExit(processGroupId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (previewProcessGroupAlive(processGroupId) && Date.now() < deadline) {
    await sleep(25);
  }
  return !previewProcessGroupAlive(processGroupId);
}

async function terminatePreviewProcessGroup(child) {
  const processGroupId = child?.pid || null;
  if (!processGroupId || !previewProcessGroupAlive(processGroupId)) return;

  signalPreviewProcessGroup(processGroupId, 'SIGTERM');
  if (await waitForPreviewProcessGroupExit(processGroupId, DEFAULT_APP_SHUTDOWN_TIMEOUT_MS)) return;

  signalPreviewProcessGroup(processGroupId, 'SIGKILL');
  if (await waitForPreviewProcessGroupExit(processGroupId, DEFAULT_APP_SHUTDOWN_TIMEOUT_MS)) return;

  throw new HttpError(
    500,
    `Preview process group ${processGroupId} did not stop.`,
    { processGroupId },
    'RUNNER_APP_STOP_FAILED'
  );
}

async function preferredShellPath() {
  try {
    await fs.access('/bin/bash');
    return '/bin/bash';
  } catch {
    return '/bin/sh';
  }
}

async function stopPreviewApp() {
  const child = previewApp.child;
  previewApp.state = child ? 'stopping' : 'stopped';

  if (child) await terminatePreviewProcessGroup(child);

  if (previewApp.child === child) previewApp.child = null;
  previewApp.state = 'stopped';
  previewApp.stoppedAt = new Date().toISOString();
  return publicPreviewAppState();
}

async function waitForPreviewAppReady(config, child) {
  const deadline = Date.now() + config.readyTimeoutMs;
  const url = `http://127.0.0.1:${config.port}${config.readyPath}`;
  let lastError = '';

  while (Date.now() < deadline) {
    if (previewApp.state === 'failed' && previewApp.lastError) {
      throw new HttpError(502, previewApp.lastError, { logs: previewApp.logs.slice(-40) }, 'RUNNER_APP_START_FAILED');
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      throw new HttpError(502, 'Preview app exited before it became ready.', { exitCode: child.exitCode, exitSignal: child.signalCode, logs: previewApp.logs.slice(-40) }, 'RUNNER_APP_EXITED_EARLY');
    }

    try {
      const response = await fetchWithTimeout(url, { method: 'GET', headers: { Accept: 'text/html,*/*' } }, 1500);
      if (response.status < 500) return true;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }

  throw new HttpError(504, `Preview app was not ready after ${config.readyTimeoutMs}ms.`, { url, lastError, logs: previewApp.logs.slice(-40) }, 'RUNNER_APP_READY_TIMEOUT');
}

async function startPreviewApp() {
  if (previewAppStartPromise) return previewAppStartPromise;

  previewAppStartPromise = (async () => {
    const config = await readPreviewAppConfig();
    previewApp.config = config;

    if (!config.enabled) {
      throw new HttpError(404, '.itera/preview.json is missing or preview app is disabled.', { config }, 'RUNNER_APP_NOT_CONFIGURED');
    }

    const resolved = await resolveRunnerPath(config.script);
    const stat = await fs.lstat(resolved.absolutePath).catch(() => {
      throw new HttpError(404, `Preview script not found: ${config.script}`, undefined, 'RUNNER_APP_SCRIPT_NOT_FOUND');
    });
    if (stat.isSymbolicLink()) throw new HttpError(403, `Preview script symlink blocked: ${config.script}`, undefined, 'RUNNER_APP_SCRIPT_SYMLINK_BLOCKED');
    if (!stat.isFile()) throw new HttpError(422, `Preview script is not a file: ${config.script}`, undefined, 'RUNNER_APP_SCRIPT_NOT_FILE');

    await stopPreviewApp();

    previewApp = {
      child: null,
      config,
      state: 'starting',
      startedAt: new Date().toISOString(),
      readyAt: null,
      stoppedAt: null,
      exitCode: null,
      exitSignal: null,
      lastError: null,
      logs: [],
    };

    const shell = await preferredShellPath();
    const child = spawn(shell, [resolved.absolutePath], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        ITERA_PROJECT_ROOT: PROJECT_ROOT,
        ITERA_PREVIEW_PORT: String(config.port),
        ITERA_PREVIEW_READY_PATH: config.readyPath,
        PORT: String(config.port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    previewApp.child = child;
    child.stdout.on('data', (chunk) => appendAppLog('stdout', chunk));
    child.stderr.on('data', (chunk) => appendAppLog('stderr', chunk));
    child.on('error', (error) => {
      if (previewApp.child !== child) return;
      appendAppLog('runner', `spawn error: ${error.message || error}`);
      previewApp.state = 'failed';
      previewApp.lastError = error.message || 'Preview app spawn failed.';
      previewApp.child = null;
    });
    child.on('exit', (code, signal) => {
      if (previewApp.child !== child) return;
      previewApp.exitCode = code;
      previewApp.exitSignal = signal;
      previewApp.child = null;
      previewApp.stoppedAt = new Date().toISOString();
      if (previewApp.state !== 'stopping') previewApp.state = code === 0 ? 'stopped' : 'failed';
      if (code !== 0 && previewApp.state !== 'stopping') previewApp.lastError = `Preview app exited with ${signal || code}.`;
    });

    try {
      await waitForPreviewAppReady(config, child);
      previewApp.state = 'running';
      previewApp.readyAt = new Date().toISOString();
      return publicPreviewAppState();
    } catch (error) {
      previewApp.state = 'failed';
      previewApp.lastError = error.message;
      await terminatePreviewProcessGroup(child).catch((stopError) => {
        appendAppLog('runner', `stop error: ${stopError.message || stopError}`);
      });
      throw error;
    }
  })().finally(() => {
    previewAppStartPromise = null;
  });

  return previewAppStartPromise;
}

async function restartPreviewApp() {
  await stopPreviewApp();
  return startPreviewApp();
}

async function ensurePreviewAppRunning() {
  const config = await readPreviewAppConfig();
  previewApp.config = config;
  if (!config.enabled) throw new HttpError(404, '.itera/preview.json is missing or preview app is disabled.', { config }, 'RUNNER_APP_NOT_CONFIGURED');
  if (previewApp.state === 'running' && previewApp.child && previewApp.config?.port === config.port) return publicPreviewAppState();
  return startPreviewApp();
}

function runnerAppTargetUrl(config, requestPathWithSearch = '/') {
  const raw = String(requestPathWithSearch || '/');
  const targetPath = raw.startsWith('/') ? raw : '/' + raw;
  return `http://127.0.0.1:${config.port}${targetPath}`;
}

function runnerAppProxyRequestHeaders(request) {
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
    'x-forwarded-proto',
    'x-forwarded-prefix'
  ]) {
    const value = request.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

async function readRunnerProxyBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Runner proxy request body exceeds 10 MB.', undefined, 'RUNNER_BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function runnerAppProxyLocation(value, targetUrl) {
  const location = String(value || '');
  if (!location) return location;
  try {
    const target = new URL(targetUrl);
    const resolved = new URL(location, target);
    if (resolved.origin === target.origin) {
      return `${resolved.pathname}${resolved.search}${resolved.hash}`;
    }
  } catch {}
  return location;
}

async function serveRunnerAppProxy(request, response, requestPathWithSearch = '/') {
  let app = null;
  let targetUrl = null;

  try {
    app = await ensurePreviewAppRunning();
    const config = previewApp.config;
    const method = String(request.method || 'GET').toUpperCase();
    const body = ['GET', 'HEAD'].includes(method) ? undefined : await readRunnerProxyBody(request);
    targetUrl = runnerAppTargetUrl(config, requestPathWithSearch);

    const upstream = await fetchWithTimeout(targetUrl, {
      method,
      headers: runnerAppProxyRequestHeaders(request),
      body,
      redirect: 'manual',
    }, config.proxyTimeoutMs || DEFAULT_APP_PROXY_TIMEOUT_MS);

    const buffer = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await upstream.arrayBuffer());
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || previewContentType(new URL(targetUrl).pathname),
      'Cache-Control': upstream.headers.get('cache-control') || 'no-store',
      'X-Content-Type-Options': upstream.headers.get('x-content-type-options') || 'nosniff',
      'X-ItEra-Runner-App': app.state,
    };
    for (const name of ['content-disposition', 'vary', 'www-authenticate']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    const location = upstream.headers.get('location');
    if (location) headers.Location = runnerAppProxyLocation(location, targetUrl);
    const setCookies = typeof upstream.headers.getSetCookie === 'function'
      ? upstream.headers.getSetCookie()
      : [upstream.headers.get('set-cookie')].filter(Boolean);
    if (setCookies.length) headers['Set-Cookie'] = setCookies;
    if (method !== 'HEAD') headers['Content-Length'] = buffer.length;
    response.writeHead(upstream.status, headers);
    response.end(buffer);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 502;
    const code = error.code || 'RUNNER_APP_PROXY_FAILED';
    const message = error.message || 'Runner app proxy failed.';
    appendAppLog('runner', `proxy failed: ${message}`);
    console.error('[itera-runner] app proxy failed:', error);

    if (response.headersSent) {
      response.destroy(error);
      return;
    }

    sendJson(response, status, {
      ok: false,
      error: {
        code,
        message,
        details: {
          requestPath: requestPathWithSearch,
          targetUrl,
          app,
          appState: publicPreviewAppState(),
          cause: error.cause ? String(error.cause.message || error.cause) : null,
        },
      },
    });
  }
}


function sendJson(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(payload, null, 2) + '\n');
}

async function pathStatus(targetPath) {
  try {
    const stat = await fs.stat(targetPath);
    return {
      exists: true,
      directory: stat.isDirectory(),
      file: stat.isFile(),
      mode: stat.mode & 0o777,
    };
  } catch (error) {
    return {
      exists: false,
      error: error.code === 'ENOENT' ? null : error.message,
    };
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;

  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'Runner request body exceeds 10 MB.', undefined, 'RUNNER_BODY_TOO_LARGE');
    chunks.push(chunk);
  }

  if (!chunks.length) return {};

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new HttpError(400, `Invalid runner JSON body: ${error.message}`, undefined, 'RUNNER_BAD_JSON');
  }
}

function guessLanguageFromPath(filePath) {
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
    '.gitignore': 'gitignore',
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

async function resolveRunnerPath(relativePath) {
  const normalized = normalizeRelativePath(relativePath);
  const absolutePath = path.resolve(PROJECT_ROOT, ...normalized.split('/'));
  const relation = path.relative(PROJECT_ROOT, absolutePath);

  if (relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new HttpError(403, `Runner path escapes project root: ${normalized}`, undefined, 'RUNNER_PATH_ESCAPES_ROOT');
  }

  await assertNoSymlinkTraversal(PROJECT_ROOT, absolutePath);
  return { normalized, absolutePath };
}

function pathAllowed(relativePath, policy = {}) {
  const allowed = Array.isArray(policy.allowed) && policy.allowed.length ? policy.allowed : ['**/*'];
  const denied = Array.isArray(policy.denied) ? policy.denied : [];
  return matchesAny(relativePath, allowed) && !matchesAny(relativePath, denied);
}

async function readRunnerContextFile(relativePath, limits = {}) {
  let normalized = String(relativePath || '');

  try {
    normalized = normalizeRelativePath(relativePath);
    if (!pathAllowed(normalized, limits)) throw new HttpError(403, `Path is not allowed in runner workspace: ${normalized}`, undefined, 'RUNNER_PATH_NOT_ALLOWED');

    const stat = await runnerPorts.files.stat(normalized);
    if (stat.type === 'symlink') throw new HttpError(403, `Symbolic link blocked: ${normalized}`, undefined, 'RUNNER_SYMLINK_BLOCKED');
    if (stat.exists !== true) throw new HttpError(404, `File not found: ${normalized}`, undefined, 'RUNNER_FILE_NOT_FOUND');
    if (stat.type !== 'file') throw new HttpError(422, `Target is not a regular file: ${normalized}`, undefined, 'RUNNER_NOT_A_FILE');

    const maxFileBytes = Math.max(1024, Math.min(Number(limits.maxFileBytes || DEFAULT_MAX_FILE_BYTES), MAX_CONTEXT_FILE_BYTES));
    if (stat.bytes > maxFileBytes) throw new HttpError(413, `File exceeds maxFileBytes: ${normalized}`, undefined, 'RUNNER_FILE_TOO_LARGE');

    const file = await runnerPorts.files.read(normalized);
    const text = file.content || '';

    return {
      path: normalized,
      ok: true,
      language: guessLanguageFromPath(normalized),
      chars: text.length,
      lines: text ? text.split('\n').length : 0,
      sha256: file.hash,
      text,
    };
  } catch (error) {
    return {
      path: normalized,
      ok: false,
      language: guessLanguageFromPath(normalized),
      chars: 0,
      lines: 0,
      sha256: null,
      error: error.message,
      code: error.code || 'RUNNER_READ_FAILED',
    };
  }
}

async function readRunnerBinaryFile(relativePath, limits = {}) {
  const resolved = await resolveRunnerPath(relativePath);
  let stat;
  try {
    stat = await fs.lstat(resolved.absolutePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { path: resolved.normalized, exists: false, contentBase64: '', bytes: 0 };
    }
    throw error;
  }

  if (stat.isSymbolicLink()) throw new HttpError(403, `Symbolic link blocked: ${resolved.normalized}`, undefined, 'RUNNER_SYMLINK_BLOCKED');
  if (!stat.isFile()) throw new HttpError(422, `Target is not a regular file: ${resolved.normalized}`, undefined, 'RUNNER_NOT_A_FILE');

  const maxBytes = Math.max(64 * 1024, Math.min(Number(limits.maxBytes || 4 * 1024 * 1024) || 4 * 1024 * 1024, MAX_CONTEXT_FILE_BYTES));
  if (stat.size > maxBytes) {
    throw new HttpError(413, `File exceeds binary read limit: ${resolved.normalized}`, { bytes: stat.size, maxBytes }, 'RUNNER_FILE_TOO_LARGE');
  }

  const buffer = await fs.readFile(resolved.absolutePath);
  return {
    path: resolved.normalized,
    exists: true,
    contentBase64: buffer.toString('base64'),
    bytes: buffer.length
  };
}

function normalizeGitPaths(paths = []) {
  const seen = new Set();
  const result = [];
  for (const item of Array.isArray(paths) ? paths : []) {
    const normalized = normalizeRelativePath(String(item || ''));
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function assertRunnerWorkspaceRequest(body = {}) {
  const requestedWorkspaceId = String(body.workspaceId || body.workspace || '').trim();
  if (WORKSPACE_ID && requestedWorkspaceId && requestedWorkspaceId !== WORKSPACE_ID) {
    throw new HttpError(
      403,
      `Runner workspace mismatch: runner is ${WORKSPACE_ID}, request targeted ${requestedWorkspaceId}.`,
      { runnerWorkspaceId: WORKSPACE_ID, requestedWorkspaceId },
      'RUNNER_WORKSPACE_MISMATCH'
    );
  }
}

async function buildRunnerContext(body = {}) {
  const requestedWorkspaceId = String(body.workspaceId || body.workspace || '').trim();
  if (WORKSPACE_ID && requestedWorkspaceId && requestedWorkspaceId !== WORKSPACE_ID) {
    throw new HttpError(
      403,
      `Runner workspace mismatch: runner is ${WORKSPACE_ID}, request targeted ${requestedWorkspaceId}.`,
      { runnerWorkspaceId: WORKSPACE_ID, requestedWorkspaceId },
      'RUNNER_WORKSPACE_MISMATCH'
    );
  }

  const projectId = String(body.projectId || body.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'RUNNER_PROJECT_REQUIRED');

  const requestedPaths = uniqueContextPaths(body.paths || body.files || []);
  if (!requestedPaths.length) throw new HttpError(400, 'At least one context path is required.', undefined, 'RUNNER_PATHS_REQUIRED');

  const files = [];
  const limits = {
    maxFileBytes: body.maxFileBytes || DEFAULT_MAX_FILE_BYTES,
    allowed: Array.isArray(body.allowed) ? body.allowed : ['**/*'],
    denied: Array.isArray(body.denied) ? body.denied : [],
  };
  for (const relativePath of requestedPaths) {
    files.push(await readRunnerContextFile(relativePath, limits));
  }

  return {
    ok: true,
    requestId: body.id || body.requestId || null,
    projectId,
    projectLabel: body.projectLabel || projectId,
    workspaceId: WORKSPACE_ID || requestedWorkspaceId || null,
    workspaceLabel: body.workspaceLabel || null,
    workspaceRoot: body.workspaceRoot || null,
    generatedAt: new Date().toISOString(),
    requestedPaths,
    files,
    runner: {
      name: 'itera-project-runner',
      runnerId: RUNNER_ID,
      workspaceId: WORKSPACE_ID,
      projectRoot: PROJECT_ROOT,
    },
  };
}

function runnerProjectFromRequest(body = {}) {
  const requestedWorkspaceId = String(body.workspaceId || body.workspace || '').trim();
  if (WORKSPACE_ID && requestedWorkspaceId && requestedWorkspaceId !== WORKSPACE_ID) {
    throw new HttpError(
      403,
      `Runner workspace mismatch: runner is ${WORKSPACE_ID}, request targeted ${requestedWorkspaceId}.`,
      { runnerWorkspaceId: WORKSPACE_ID, requestedWorkspaceId },
      'RUNNER_WORKSPACE_MISMATCH'
    );
  }

  const projectId = String(body.projectId || body.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'RUNNER_PROJECT_REQUIRED');

  return {
    id: projectId,
    label: body.projectLabel || projectId,
    root: PROJECT_ROOT,
    workspaceId: WORKSPACE_ID || requestedWorkspaceId || null,
    workspaceLabel: body.workspaceLabel || null,
    workspaceRootRelative: body.workspaceRoot || null,
    allowed: Array.isArray(body.allowed) && body.allowed.length ? body.allowed : ['**/*'],
    denied: Array.isArray(body.denied) ? body.denied : [],
    maxFileBytes: body.maxFileBytes || DEFAULT_MAX_FILE_BYTES,
  };
}

async function buildRunnerSnapshot(body = {}) {
  const project = runnerProjectFromRequest(body);
  const registry = {
    get(requestedProjectId) {
      const id = String(requestedProjectId || '').trim();
      if (id !== project.id) {
        throw new HttpError(404, `Unknown runner project: ${id || '(missing)'}.`, undefined, 'RUNNER_PROJECT_UNKNOWN');
      }
      return project;
    },
  };
  const payload = await buildProjectSnapshot(registry, {
    ...body,
    projectId: project.id,
    project: project.id,
  });

  return {
    ...payload,
    workspaceId: project.workspaceId,
    workspaceLabel: project.workspaceLabel,
    workspaceRoot: project.workspaceRootRelative,
    runner: {
      name: 'itera-project-runner',
      runnerId: RUNNER_ID,
      workspaceId: WORKSPACE_ID,
      projectRoot: PROJECT_ROOT,
    },
  };
}

function previewContentType(filePath) {
  return PREVIEW_CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function sendBinary(response, status, buffer, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(buffer);
}

function decodePreviewPath(value = '/') {
  try {
    return decodeURIComponent(String(value || '/'));
  } catch {
    throw new HttpError(400, 'Invalid preview path encoding.', undefined, 'RUNNER_PREVIEW_BAD_PATH_ENCODING');
  }
}

async function resolveRunnerPreviewFile(requestPath = '/') {
  const decodedPath = decodePreviewPath(requestPath);
  let relativePath = decodedPath.replace(/^\/+/, '');
  if (!relativePath || relativePath.endsWith('/')) relativePath += 'index.html';

  let resolved;
  try {
    resolved = await resolveRunnerPath(relativePath);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, error.message, undefined, 'RUNNER_PREVIEW_BAD_PATH');
  }

  let stat;
  try {
    stat = await fs.lstat(resolved.absolutePath);
  } catch (error) {
    throw new HttpError(404, `Preview file not found: ${resolved.normalized}`, undefined, 'RUNNER_PREVIEW_FILE_NOT_FOUND');
  }

  if (stat.isSymbolicLink()) throw new HttpError(403, `Symbolic link blocked: ${resolved.normalized}`, undefined, 'RUNNER_PREVIEW_SYMLINK_BLOCKED');

  if (stat.isDirectory()) {
    const indexPath = `${resolved.normalized.replace(/\/+$/g, '')}/index.html`;
    return resolveRunnerPreviewFile(indexPath);
  }

  if (!stat.isFile()) throw new HttpError(422, `Preview target is not a regular file: ${resolved.normalized}`, undefined, 'RUNNER_PREVIEW_NOT_A_FILE');

  return resolved;
}

async function serveRunnerPreview(response, requestPath = '/') {
  const { normalized, absolutePath } = await resolveRunnerPreviewFile(requestPath);
  const buffer = await fs.readFile(absolutePath);
  sendBinary(response, 200, buffer, {
    'Content-Type': previewContentType(normalized),
    'Content-Length': buffer.length,
  });
}

async function createRunnerHealthPayload() {
  const [projectRoot, dataDir, activeTerminalJobs] = await Promise.all([
    pathStatus(PROJECT_ROOT),
    pathStatus(DATA_DIR),
    terminalJobs.active(),
  ]);

  return {
    ok: projectRoot.exists === true && projectRoot.directory === true,
    name: 'itera-project-runner',
    runnerId: RUNNER_ID,
    workspaceId: WORKSPACE_ID,
    codeHash: RUNNER_CODE_HASH,
    projectRoot: PROJECT_ROOT,
    dataDir: DATA_DIR,
    projectRootStatus: projectRoot,
    dataDirStatus: dataDir,
    capabilities: {
      health: true,
      context: true,
      terminal: true,
      tests: true,
      preview: true,
      app: true,
      files: true,
      git: true,
      snapshot: true,
      terminalJobs: true,
      restartWhenIdle: true,
      apply: false,
    },
    lifecycle: {
      restartPending: runnerRestartPending,
      restartReason: runnerRestartReason,
      activeTerminalJobCount: activeTerminalJobs.length
    },
    time: new Date().toISOString(),
  };
}

async function handleRunnerRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);

  if (request.method === 'GET' && url.pathname === '/api/runner/health') {
    const payload = await createRunnerHealthPayload();
    sendJson(response, payload.ok ? 200 : 503, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/context') {
    const body = await readJsonBody(request);
    const payload = await buildRunnerContext(body);
    sendJson(response, 200, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/snapshot') {
    const body = await readJsonBody(request);
    const payload = await buildRunnerSnapshot(body);
    sendJson(response, 200, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/read') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, file: await runnerPorts.files.read(body.path) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/read-binary') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, file: await readRunnerBinaryFile(body.path, body) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/stat') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, stat: await runnerPorts.files.stat(body.path) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/write') {
    const body = await readJsonBody(request);
    const normalized = normalizeRelativePath(body.path);
    await runnerPorts.files.write(normalized, body.content, body.opts || {});
    sendJson(response, 200, { ok: true, path: normalized });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/delete') {
    const body = await readJsonBody(request);
    const normalized = normalizeRelativePath(body.path);
    await runnerPorts.files.delete(normalized);
    sendJson(response, 200, { ok: true, path: normalized });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/files/list') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, tree: await runnerPorts.files.list(body || {}) });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/runner/git/info') {
    sendJson(response, 200, { ok: true, info: await runnerPorts.git.info() });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/runner/git/snapshot') {
    sendJson(response, 200, { ok: true, snapshot: await runnerPorts.git.snapshot() });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/git/preflight') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, preflight: await runnerPorts.git.preflight(normalizeGitPaths(body.paths || [])) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/git/commit') {
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, commit: await runnerPorts.git.commit(normalizeGitPaths(body.paths || []), body.message || '') });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/git/publish') {
    await readJsonBody(request);
    sendJson(response, 200, { ok: true, publish: await runnerPorts.git.publish() });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/runner/git/list-tracked') {
    sendJson(response, 200, { ok: true, paths: await runnerPorts.git.listTracked() });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/lifecycle/restart') {
    const body = await readJsonBody(request);
    assertRunnerWorkspaceRequest(body);
    const restart = await requestRunnerRestartWhenIdle(body.reason || body.source);
    sendJson(response, 202, { ok: true, restarting: true, ...restart });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/terminal/jobs') {
    const body = await readJsonBody(request);
    assertRunnerWorkspaceRequest(body);
    const result = await terminalJobs.start(body);
    sendJson(response, result.created ? 201 : 200, { ok: true, ...result });
    return;
  }

  const terminalOutputMatch = /^\/api\/runner\/terminal\/jobs\/([^/]+)\/output\/(stdout|stderr)$/.exec(url.pathname);
  if (request.method === 'GET' && terminalOutputMatch) {
    const executionId = decodeURIComponent(terminalOutputMatch[1]);
    const stream = terminalOutputMatch[2];
    const output = await terminalJobs.output(executionId, stream);
    response.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': output.bytes,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-ItEra-Execution-Id': output.executionId,
      'X-ItEra-Output-Stream': output.stream
    });
    fsSync.createReadStream(output.filePath).pipe(response);
    return;
  }

  const terminalJobMatch = /^\/api\/runner\/terminal\/jobs\/([^/]+)$/.exec(url.pathname);
  if (request.method === 'GET' && terminalJobMatch) {
    const executionId = decodeURIComponent(terminalJobMatch[1]);
    const job = await terminalJobs.status(executionId);
    sendJson(response, 200, { ok: true, job });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/runner/app/status') {
    let config = null;
    let configError = null;
    try {
      config = await readPreviewAppConfig();
      previewApp.config = config;
    } catch (error) {
      configError = { code: error.code || 'RUNNER_APP_CONFIG_ERROR', message: error.message };
    }
    sendJson(response, 200, publicPreviewAppState({ config: config || previewApp.config, configError }));
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/app/start') {
    const payload = await startPreviewApp();
    sendJson(response, 200, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/app/stop') {
    const payload = await stopPreviewApp();
    sendJson(response, 200, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/runner/app/restart') {
    const payload = await restartPreviewApp();
    sendJson(response, 200, payload);
    return;
  }

  if (
    ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method) &&
    (url.pathname === '/api/runner/app/proxy' || url.pathname.startsWith('/api/runner/app/proxy/'))
  ) {
    const appPath = url.pathname.slice('/api/runner/app/proxy'.length) || '/';
    await serveRunnerAppProxy(request, response, appPath + url.search);
    return;
  }

  if (request.method === 'GET' && (url.pathname === '/api/runner/preview' || url.pathname.startsWith('/api/runner/preview/'))) {
    const previewPath = url.pathname.slice('/api/runner/preview'.length) || '/';
    await serveRunnerPreview(response, previewPath);
    return;
  }

  sendJson(response, 404, {
    ok: false,
    error: {
      code: 'RUNNER_ROUTE_NOT_FOUND',
      message: 'Runner route not found.',
    },
  });
}

async function handleRunnerAppProxyUpgrade(request, socket, head = Buffer.alloc(0)) {
  const url = new URL(request.url, `http://${request.headers.host || `127.0.0.1:${PORT}`}`);
  if (!(url.pathname === '/api/runner/app/proxy' || url.pathname.startsWith('/api/runner/app/proxy/'))) {
    throw new HttpError(404, 'Runner WebSocket route not found.', undefined, 'RUNNER_ROUTE_NOT_FOUND');
  }

  await ensurePreviewAppRunning();
  const appPath = decodeURIComponent(url.pathname.slice('/api/runner/app/proxy'.length) || '/');
  const targetUrl = runnerAppTargetUrl(previewApp.config, appPath + url.search);
  await proxyWebSocketUpgrade({ request, socket, head, targetUrl });
}

async function startProjectRunner() {
  const server = http.createServer((request, response) => {
    handleRunnerRequest(request, response).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(response, status, {
        ok: false,
        error: {
          code: error.code || 'RUNNER_INTERNAL_ERROR',
          message: error.message || 'Runner internal error.',
          details: error.details,
        },
      });
    });
  });

  server.on('upgrade', (request, socket, head) => {
    handleRunnerAppProxyUpgrade(request, socket, head).catch((error) => {
      const status = error instanceof HttpError ? error.status : 502;
      const message = error.message || 'Runner WebSocket proxy failed.';
      socket.write(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}\n`);
      socket.destroy();
    });
  });

  await new Promise((resolve) => server.listen(PORT, HOST, resolve));
  console.log('');
  console.log('itera project runner');
  console.log(`URL: http://${HOST}:${PORT}`);
  console.log(`workspaceId: ${WORKSPACE_ID || '(not set)'}`);
  console.log(`projectRoot: ${PROJECT_ROOT}`);
  console.log('');

  if (process.env.ITERA_AUTO_START_APP === 'true') {
    console.log('previewApp: auto-start enabled');
    const preview = await startPreviewApp();
    console.log(`previewApp: running on port ${preview.config.port}`);
  }

  return { server };
}

if (require.main === module) {
  startProjectRunner().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  buildRunnerContext,
  buildRunnerSnapshot,
  createRunnerHealthPayload,
  handleRunnerAppProxyUpgrade,
  handleRunnerRequest,
  requestRunnerRestartWhenIdle,
  restartPreviewApp,
  runnerAppProxyLocation,
  serveRunnerAppProxy,
  serveRunnerPreview,
  startPreviewApp,
  startProjectRunner,
  stopPreviewApp,
};
