import { normalizeRelativePath, portError } from '@itera/core';

const DEFAULT_PORT = 5173;
const DEFAULT_SCRIPT = '.itera/preview.sh';
const DEFAULT_READY_PATH = '/';
const DEFAULT_READY_TIMEOUT_MS = 30_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeReadyPath(value) {
  const readyPath = String(value || DEFAULT_READY_PATH).trim() || DEFAULT_READY_PATH;
  return readyPath.startsWith('/') ? readyPath : `/${readyPath}`;
}

function sanitizePort(value) {
  const port = Number(value || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw portError('PREVIEW_BAD_PORT', `Invalid preview port: ${value}`);
  return port;
}

function lifecycle(phase) {
  if (phase === 'ready') return 'ready';
  if (phase === 'starting') return 'starting';
  if (phase === 'error') return 'error';
  return 'stopped';
}

function previewUrl(base, readyPath) {
  if (!base) return null;
  if (!readyPath || readyPath === '/') return base;
  return `${String(base).replace(/\/+$/, '')}${readyPath}`;
}

function commandFromConfig(config) {
  if (config.command) {
    return {
      command: String(config.command),
      args: Array.isArray(config.args) ? config.args.map((arg) => String(arg)) : []
    };
  }
  return { command: 'jsh', args: [config.script || DEFAULT_SCRIPT] };
}

/**
 * @param {{container: Object, files: import('@itera/core/ports').FilesPort, process: import('@itera/core/ports').ProcessPort}} options
 * @returns {import('@itera/core/ports').PreviewPort}
 */
export function createWebContainerPreviewPort({ container, files, process } = {}) {
  if (!container) throw portError('WEBCONTAINER_REQUIRED', 'WebContainer instance is required.');
  if (!files || typeof files.read !== 'function') throw portError('FILES_PORT_REQUIRED', 'FilesPort is required for WebContainer preview.');
  if (!process || typeof process.terminal !== 'function') throw portError('PROCESS_PORT_REQUIRED', 'ProcessPort is required for WebContainer preview.');

  const state = {
    phase: 'stopped',
    config: null,
    terminal: null,
    url: null,
    logs: [],
    lastError: null,
    readyWaiters: []
  };
  let subscribed = false;
  let startPromise = null;

  function appendLog(chunk) {
    for (const line of String(chunk || '').split(/\r?\n/).filter(Boolean)) {
      state.logs.push(line.slice(0, 2000));
    }
    if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
  }

  function resolveReady(port, url) {
    const configPort = Number(state.config?.port || 0);
    if (configPort && Number(port) !== configPort) return;
    state.url = url;
    state.phase = 'ready';
    const waiters = state.readyWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve(url);
  }

  function subscribeServerReady() {
    if (subscribed || typeof container.on !== 'function') return;
    subscribed = true;
    container.on('server-ready', (port, url) => {
      resolveReady(port, url);
    });
  }

  async function readConfig() {
    const file = await files.read('.itera/preview.json');
    if (!file.exists) {
      return {
        enabled: false,
        script: DEFAULT_SCRIPT,
        port: DEFAULT_PORT,
        readyPath: DEFAULT_READY_PATH,
        readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
        missingConfig: true
      };
    }

    let raw;
    try {
      raw = JSON.parse(file.content);
    } catch (error) {
      throw portError('PREVIEW_BAD_CONFIG', `Invalid .itera/preview.json: ${error.message}`);
    }

    return {
      enabled: raw.enabled !== false,
      script: normalizeRelativePath(raw.script || raw.start || DEFAULT_SCRIPT),
      command: raw.command ? String(raw.command).trim() : null,
      args: Array.isArray(raw.args) ? raw.args.map((arg) => String(arg)) : [],
      port: sanitizePort(raw.port || raw.previewPort || DEFAULT_PORT),
      readyPath: normalizeReadyPath(raw.readyPath || raw.healthPath || DEFAULT_READY_PATH),
      readyTimeoutMs: Math.max(1000, Math.min(Number(raw.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS), 120_000))
    };
  }

  function status(extra = {}) {
    return {
      state: lifecycle(state.phase),
      url: state.phase === 'ready' ? previewUrl(state.url, state.config?.readyPath) : null,
      logsTail: state.logs.slice(-40).join('\n'),
      reason: state.lastError,
      ...extra
    };
  }

  async function stop() {
    const terminal = state.terminal;
    state.terminal = null;
    if (terminal) terminal.kill();
    state.phase = 'stopped';
    state.url = null;
    state.readyWaiters.splice(0).forEach((waiter) => waiter.reject(new Error('Preview stopped.')));
    return status();
  }

  async function waitReady({ timeoutMs } = {}) {
    if (state.phase === 'ready' && state.url) return true;
    subscribeServerReady();
    const ms = Math.max(1, Number(timeoutMs || state.config?.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS));
    try {
      await new Promise((resolve, reject) => {
        const waiter = { resolve, reject };
        const timer = setTimeout(() => {
          state.readyWaiters = state.readyWaiters.filter((item) => item !== waiter);
          reject(portError('PREVIEW_READY_TIMEOUT', `Preview app was not ready after ${ms}ms.`));
        }, ms);
        waiter.resolve = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        waiter.reject = (error) => {
          clearTimeout(timer);
          reject(error);
        };
        state.readyWaiters.push(waiter);
      });
      return true;
    } catch {
      return false;
    }
  }

  async function start() {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      subscribeServerReady();
      const config = await readConfig();
      state.config = config;
      if (!config.enabled) throw portError('PREVIEW_NOT_CONFIGURED', '.itera/preview.json is missing or preview is disabled.');

      await stop();
      state.config = config;
      state.logs = [];
      state.lastError = null;
      state.phase = 'starting';

      const { command, args } = commandFromConfig(config);
      const terminal = await process.terminal(command, args, {
        env: {
          ITERA_PREVIEW_PORT: String(config.port),
          ITERA_PREVIEW_READY_PATH: config.readyPath,
          PORT: String(config.port)
        }
      });
      state.terminal = terminal;
      terminal.onData((chunk) => appendLog(chunk));
      terminal.onExit(({ code }) => {
        if (state.phase === 'ready' || state.phase === 'starting') {
          state.phase = code === 0 ? 'stopped' : 'error';
          state.lastError = code === 0 ? null : `Preview exited with ${code}.`;
        }
      });

      const ready = await waitReady({ timeoutMs: config.readyTimeoutMs });
      if (!ready) {
        state.phase = 'error';
        state.lastError = `Preview app was not ready after ${config.readyTimeoutMs}ms.`;
        terminal.kill();
        throw portError('PREVIEW_READY_TIMEOUT', state.lastError);
      }
      await sleep(0);
      return status();
    })().finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  async function restart() {
    await stop();
    return start();
  }

  return { readConfig, start, stop, restart, status, waitReady };
}
