// PreviewPort на node child_process. Жизненный цикл превью-приложения проекта
// (.itera/preview.json → spawn скрипта → поллинг готовности). Портировано из
// server/src/project-runner.js, но состояние инкапсулировано в инстанс (без
// модульных глобалов) и HttpError заменён на portError.

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { portError } from '@itera/core';
import { resolveInsideRoot, normalizeRelativePath } from './paths.js';

const DEFAULT_PORT = 5173;
const DEFAULT_SCRIPT = '.itera/preview.sh';
const DEFAULT_READY_PATH = '/';
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const LOG_MAX_LINES = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeReadyPath(value) {
  const readyPath = String(value || DEFAULT_READY_PATH).trim() || DEFAULT_READY_PATH;
  return readyPath.startsWith('/') ? readyPath : '/' + readyPath;
}

function sanitizePort(value) {
  const port = Number(value || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw portError('PREVIEW_BAD_PORT', `Invalid preview port: ${value}`);
  return port;
}

function toLifecycle(phase) {
  if (phase === 'running') return 'ready';
  if (phase === 'failed') return 'error';
  if (phase === 'starting') return 'starting';
  return 'stopped';
}

async function preferredShell() {
  try {
    await fs.access('/bin/bash');
    return '/bin/bash';
  } catch {
    return '/bin/sh';
  }
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { method: 'GET', headers: { Accept: 'text/html,*/*' }, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{root: string}} options
 * @returns {import('@itera/core/ports').PreviewPort}
 */
export function createNodePreviewPort({ root } = {}) {
  if (!root) throw portError('ADAPTER_ROOT_REQUIRED', 'createNodePreviewPort requires { root }.');
  const projectRoot = path.resolve(root);

  const state = {
    child: null,
    config: null,
    phase: 'stopped',
    startedAt: null,
    readyAt: null,
    stoppedAt: null,
    exitCode: null,
    exitSignal: null,
    lastError: null,
    logs: []
  };
  let startPromise = null;

  function appendLog(stream, chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      state.logs.push({ at: new Date().toISOString(), stream, text: line.slice(0, 2000) });
    }
    if (state.logs.length > LOG_MAX_LINES) state.logs.splice(0, state.logs.length - LOG_MAX_LINES);
  }

  function status(extra = {}) {
    return {
      state: toLifecycle(state.phase),
      url: state.phase === 'running' && state.config ? `http://127.0.0.1:${state.config.port}${state.config.readyPath}` : null,
      logsTail: state.logs.slice(-40).map((l) => `${l.stream}: ${l.text}`).join('\n'),
      reason: state.lastError || null,
      pid: state.child?.pid || null,
      ...extra
    };
  }

  async function readConfig() {
    const configPath = path.join(projectRoot, '.itera', 'preview.json');
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { enabled: false, script: DEFAULT_SCRIPT, port: DEFAULT_PORT, readyPath: DEFAULT_READY_PATH, readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS, missingConfig: true };
      }
      throw portError('PREVIEW_BAD_CONFIG', `Invalid .itera/preview.json: ${error.message}`);
    }
    return {
      enabled: raw.enabled !== false,
      script: normalizeRelativePath(raw.script || raw.start || DEFAULT_SCRIPT),
      port: sanitizePort(raw.port || raw.previewPort || DEFAULT_PORT),
      readyPath: normalizeReadyPath(raw.readyPath || raw.healthPath || DEFAULT_READY_PATH),
      readyTimeoutMs: Math.max(1000, Math.min(Number(raw.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS), 120_000))
    };
  }

  async function pollReady(config, child, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const url = `http://127.0.0.1:${config.port}${config.readyPath}`;
    let lastError = '';
    while (Date.now() < deadline) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        throw portError('PREVIEW_EXITED_EARLY', 'Preview app exited before it became ready.');
      }
      try {
        const response = await fetchWithTimeout(url, 1500);
        if (response.status < 500) return true;
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error.message;
      }
      await sleep(250);
    }
    throw portError('PREVIEW_READY_TIMEOUT', `Preview app was not ready after ${timeoutMs}ms (${lastError}).`);
  }

  async function stop() {
    const child = state.child;
    state.phase = child ? 'stopping' : 'stopped';
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(SHUTDOWN_TIMEOUT_MS).then(() => false)
      ]);
      if (!exited && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    state.child = null;
    state.phase = 'stopped';
    state.stoppedAt = new Date().toISOString();
    return status();
  }

  async function start() {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const config = await readConfig();
      state.config = config;
      if (!config.enabled) throw portError('PREVIEW_NOT_CONFIGURED', '.itera/preview.json is missing or preview is disabled.');

      const { absolutePath } = await resolveInsideRoot(projectRoot, config.script);
      const stat = await fs.lstat(absolutePath).catch(() => {
        throw portError('PREVIEW_SCRIPT_NOT_FOUND', `Preview script not found: ${config.script}`);
      });
      if (!stat.isFile()) throw portError('PREVIEW_SCRIPT_NOT_FILE', `Preview script is not a file: ${config.script}`);

      await stop();
      state.logs = [];
      state.phase = 'starting';
      state.startedAt = new Date().toISOString();
      state.readyAt = null;
      state.exitCode = null;
      state.exitSignal = null;
      state.lastError = null;

      const shell = await preferredShell();
      const child = spawn(shell, [absolutePath], {
        cwd: projectRoot,
        env: {
          ...process.env,
          ITERA_PROJECT_ROOT: projectRoot,
          ITERA_PREVIEW_PORT: String(config.port),
          ITERA_PREVIEW_READY_PATH: config.readyPath,
          PORT: String(config.port)
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      state.child = child;
      child.stdout.on('data', (chunk) => appendLog('stdout', chunk));
      child.stderr.on('data', (chunk) => appendLog('stderr', chunk));
      child.on('error', (error) => {
        appendLog('runner', `spawn error: ${error.message || error}`);
        state.phase = 'failed';
        state.lastError = error.message || 'Preview spawn failed.';
        state.child = null;
      });
      child.on('exit', (code, signal) => {
        state.exitCode = code;
        state.exitSignal = signal;
        state.child = null;
        state.stoppedAt = new Date().toISOString();
        if (state.phase !== 'stopping') state.phase = code === 0 ? 'stopped' : 'failed';
        if (code !== 0 && code !== null) state.lastError = `Preview exited with ${signal || code}.`;
      });

      try {
        await pollReady(config, child, config.readyTimeoutMs);
        state.phase = 'running';
        state.readyAt = new Date().toISOString();
        return status();
      } catch (error) {
        state.phase = 'failed';
        state.lastError = error.message;
        child.kill('SIGTERM');
        throw error;
      }
    })().finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  async function restart() {
    await stop();
    return start();
  }

  async function waitReady({ timeoutMs } = {}) {
    if (!state.config) state.config = await readConfig();
    try {
      await pollReady(state.config, state.child, timeoutMs || state.config.readyTimeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  return { readConfig, start, stop, restart, status, waitReady };
}
