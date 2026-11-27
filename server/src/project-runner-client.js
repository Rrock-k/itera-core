'use strict';

const { runnerCodeHash } = require('./util');

const DEFAULT_RUNNER_PORT = 17374;
const DEFAULT_RUNNER_HEALTH_PATH = '/api/runner/health';
const DEFAULT_RUNNER_CONTEXT_PATH = '/api/runner/context';
const DEFAULT_RUNNER_SNAPSHOT_PATH = '/api/runner/snapshot';
const DEFAULT_RUNNER_PREVIEW_PATH = '/api/runner/preview';
const DEFAULT_RUNNER_APP_PROXY_PATH = '/api/runner/app/proxy';
// 1500ms is a liveness budget: it suits health pings, where failing fast is the
// point. Git and filesystem RPCs do real work against a bind-mounted workspace
// and routinely need longer — `git status` on a large repo over VirtioFS blows
// past 1.5s on its own. Sharing the liveness budget with them turned ordinary
// slowness into spurious RUNNER_REQUEST_TIMEOUT failures on work that had
// already succeeded, so they get their own floor.
const DEFAULT_RUNNER_TIMEOUT_MS = 1500;
const DEFAULT_RUNNER_WORK_TIMEOUT_MS = 15_000;
const DEFAULT_RUNNER_APP_TIMEOUT_MS = 45_000;
// A restart request is only a request: the runner finishes its active jobs
// first, so the stale hash keeps being reported until it actually exits. Health
// is polled often, so without this floor every poll in that window would fire
// another request.
const RUNNER_STALE_RESTART_COOLDOWN_MS = 5 * 60_000;

const RUNNER_RPC_PATHS = {
  fileRead: '/api/runner/files/read',
  fileReadBinary: '/api/runner/files/read-binary',
  fileStat: '/api/runner/files/stat',
  fileWrite: '/api/runner/files/write',
  fileDelete: '/api/runner/files/delete',
  fileList: '/api/runner/files/list',
  gitInfo: '/api/runner/git/info',
  gitSnapshot: '/api/runner/git/snapshot',
  gitPreflight: '/api/runner/git/preflight',
  gitCommit: '/api/runner/git/commit',
  gitPublish: '/api/runner/git/publish',
  gitListTracked: '/api/runner/git/list-tracked',
  lifecycleRestart: '/api/runner/lifecycle/restart',
  terminalJobs: '/api/runner/terminal/jobs',
};

function cleanUrl(value = '') {
  return String(value || '').trim().replace(/\/+$/, '');
}

function cleanPath(value = DEFAULT_RUNNER_HEALTH_PATH) {
  const path = String(value || DEFAULT_RUNNER_HEALTH_PATH).trim() || DEFAULT_RUNNER_HEALTH_PATH;
  return path.startsWith('/') ? path : '/' + path;
}

function runnerMode(workspace = {}) {
  return String(workspace?.runner?.mode || 'container').trim().toLowerCase() || 'container';
}

function runnerContainer(workspace = {}) {
  const runner = workspace?.runner && typeof workspace.runner === 'object' ? workspace.runner : {};
  const container = runner.container && typeof runner.container === 'object' ? runner.container : {};
  const workspaceId = String(workspace?.workspaceId || workspace?.id || '').trim();

  return {
    enabled: container.enabled === true || runnerMode(workspace) === 'container',
    name: String(container.name || (workspaceId ? `itera-project-${workspaceId}` : '')).trim(),
    image: String(container.image || 'itera-project-runner:latest').trim(),
    workdir: String(container.workdir || container.projectDir || '/project').trim(),
    projectDir: String(container.projectDir || container.workdir || '/project').trim(),
    workspaceRoot: String(container.workspaceRoot || workspace?.root || '').trim(),
    previewPort: container.previewPort === undefined || container.previewPort === null ? null : Number(container.previewPort),
  };
}

function workspaceRunnerConfig(workspace = {}) {
  const mode = runnerMode(workspace);
  const runner = workspace?.runner && typeof workspace.runner === 'object' ? workspace.runner : {};
  const http = runner.http && typeof runner.http === 'object' ? runner.http : {};
  const app = runner.app && typeof runner.app === 'object' ? runner.app : {};
  const container = runnerContainer(workspace);
  const rawPort = Number(http.port || runner.port || DEFAULT_RUNNER_PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 ? rawPort : DEFAULT_RUNNER_PORT;
  const inferredUrl = mode !== 'container' || !container.name ? '' : `http://${container.name}:${port}`;
  const appPort = Number(app.port || app.previewPort || container.previewPort || 5173);

  return {
    workspaceId: String(workspace?.workspaceId || workspace?.id || '').trim() || null,
    workspaceLabel: workspace?.label || workspace?.name || null,
    mode,
    container,
    app: {
      enabled: app.enabled === true,
      script: String(app.script || app.start || '.itera/preview.sh').trim(),
      port: Number.isInteger(appPort) && appPort > 0 ? appPort : 5173,
      readyPath: cleanPath(app.readyPath || app.healthPath || '/'),
      restart: String(app.restart || 'manual').trim() || 'manual',
      autoStart: app.autoStart !== false,
    },
    http: {
      url: cleanUrl(http.url || runner.url || runner.endpoint || inferredUrl),
      port,
      healthPath: cleanPath(http.healthPath || runner.healthPath || DEFAULT_RUNNER_HEALTH_PATH),
      timeoutMs: Math.max(100, Math.min(Number(http.timeoutMs || runner.timeoutMs || DEFAULT_RUNNER_TIMEOUT_MS), 60_000)),
    },
  };
}

function runnerHealthUrl(config = {}) {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + cleanPath(config?.http?.healthPath || DEFAULT_RUNNER_HEALTH_PATH);
}

function runnerContextUrl(config = {}) {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + DEFAULT_RUNNER_CONTEXT_PATH;
}

function runnerSnapshotUrl(config = {}) {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + DEFAULT_RUNNER_SNAPSHOT_PATH;
}

function runnerPreviewPathSuffix(previewPath = '/') {
  const rawValue = String(previewPath || '/');
  const queryIndex = rawValue.indexOf('?');
  const pathValue = queryIndex === -1 ? rawValue : rawValue.slice(0, queryIndex);
  const searchValue = queryIndex === -1 ? '' : rawValue.slice(queryIndex);
  const rawPath = pathValue.replace(/^\/+/, '');
  if (!rawPath) return '/' + searchValue;
  return '/' + rawPath.split('/').filter(Boolean).map(encodeURIComponent).join('/') + searchValue;
}

function runnerPreviewUrl(config = {}, previewPath = '/') {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + DEFAULT_RUNNER_PREVIEW_PATH + runnerPreviewPathSuffix(previewPath);
}

function runnerAppProxyUrl(config = {}, previewPath = '/') {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + DEFAULT_RUNNER_APP_PROXY_PATH + runnerPreviewPathSuffix(previewPath);
}

function runnerAppActionUrl(config = {}, action = 'status') {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + '/api/runner/app/' + encodeURIComponent(String(action || 'status'));
}

function runnerRpcUrl(config = {}, path = '/') {
  const url = cleanUrl(config?.http?.url || '');
  if (!url) return '';
  return url + cleanPath(path || '/');
}

class ProjectRunnerClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch || null;
    this.timeoutMs = Math.max(100, Math.min(Number(options.timeoutMs || DEFAULT_RUNNER_TIMEOUT_MS), 60_000));
    // Optional: only used to record that a stale runner was found.
    this.store = options.store || null;
    this.codeHashImpl = options.codeHashImpl || runnerCodeHash;
    this.staleRestartCooldownMs = Math.max(
      0,
      Number(options.staleRestartCooldownMs ?? RUNNER_STALE_RESTART_COOLDOWN_MS)
    );
    // In-memory only, on purpose: a Gate restart re-reads every runner's hash
    // anyway, so there is nothing worth persisting.
    this.staleRestartRequestedAtMs = new Map();
  }

  async fetchHealth(config = {}) {
    const url = runnerHealthUrl(config);
    if (!url) {
      return {
        ok: false,
        reachable: false,
        status: 'missing-url',
        skipped: true,
        reason: 'runner-url-missing',
      };
    }

    if (typeof this.fetchImpl !== 'function') {
      return {
        ok: false,
        reachable: false,
        status: 'unavailable',
        url,
        error: 'fetch is unavailable in this runtime.',
      };
    }

    const timeoutMs = Number(config?.http?.timeoutMs || this.timeoutMs);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller?.signal,
      });
      const data = await response.json().catch(() => null);

      return {
        ok: response.ok && data?.ok === true,
        reachable: response.ok,
        status: response.ok && data?.ok === true ? 'running' : 'bad-health',
        url,
        httpStatus: response.status,
        runner: data,
      };
    } catch (error) {
      return {
        ok: false,
        reachable: false,
        status: error.name === 'AbortError' ? 'timeout' : 'unreachable',
        url,
        error: error.message,
      };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async requestJson(workspace = {}, pathValue = '/', { method = 'POST', body = undefined, timeoutMs = undefined } = {}) {
    const config = workspaceRunnerConfig(workspace);
    const url = runnerRpcUrl(config, pathValue);

    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner URL.`);
      error.code = 'RUNNER_URL_MISSING';
      error.status = 502;
      error.details = { workspaceId: config.workspaceId, mode: config.mode };
      throw error;
    }

    if (typeof this.fetchImpl !== 'function') {
      const error = new Error('fetch is unavailable in this runtime.');
      error.code = 'RUNNER_FETCH_UNAVAILABLE';
      error.status = 500;
      error.details = { url, workspaceId: config.workspaceId };
      throw error;
    }

    const effectiveTimeoutMs = Number(timeoutMs || config?.http?.timeoutMs || this.timeoutMs);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), effectiveTimeoutMs) : null;

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body || {}),
        signal: controller?.signal,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.ok !== true) {
        const runnerMessage = data?.error?.message || `Runner request failed with HTTP ${response.status}.`;
        const error = new Error(`${runnerMessage} (${method} ${url})`);
        error.code = data?.error?.code || 'RUNNER_REQUEST_FAILED';
        error.status = response.status || 502;
        error.details = { url, method, workspaceId: config.workspaceId, runner: data?.error?.details || data || null };
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error(`Runner request timed out after ${effectiveTimeoutMs}ms (${method} ${url}).`);
        timeoutError.code = 'RUNNER_REQUEST_TIMEOUT';
        timeoutError.status = 504;
        timeoutError.details = { url, method, workspaceId: config.workspaceId, timeoutMs: effectiveTimeoutMs };
        throw timeoutError;
      }
      if (error.code || error.status) throw error;
      const connectionError = new Error(`Runner request failed: ${error.message || 'fetch failed'} (${method} ${url}).`);
      connectionError.code = 'RUNNER_REQUEST_UNREACHABLE';
      connectionError.status = 502;
      connectionError.details = { url, method, workspaceId: config.workspaceId };
      throw connectionError;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  // Floor for RPCs that do real work on the workspace, never below whatever a
  // workspace configured for itself.
  async requestText(workspace = {}, pathValue = '/', { timeoutMs = undefined } = {}) {
    const config = workspaceRunnerConfig(workspace);
    const url = runnerRpcUrl(config, pathValue);
    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner URL.`);
      error.code = 'RUNNER_URL_MISSING';
      error.status = 502;
      throw error;
    }
    if (typeof this.fetchImpl !== 'function') {
      const error = new Error('fetch is unavailable in this runtime.');
      error.code = 'RUNNER_FETCH_UNAVAILABLE';
      error.status = 500;
      throw error;
    }

    const effectiveTimeoutMs = Number(timeoutMs || config?.http?.timeoutMs || this.timeoutMs);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), effectiveTimeoutMs) : null;
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'text/plain' },
        signal: controller?.signal
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`Runner request failed (${response.status} GET ${url}): ${text.slice(0, 500) || 'empty response'}`);
        error.code = 'RUNNER_REQUEST_FAILED';
        error.status = response.status;
        error.details = { url, method: 'GET', workspaceId: config.workspaceId };
        throw error;
      }
      return text;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  workTimeoutMs(workspace) {
    const config = workspaceRunnerConfig(workspace);
    return Math.max(Number(config?.http?.timeoutMs || this.timeoutMs), DEFAULT_RUNNER_WORK_TIMEOUT_MS);
  }

  async fileRead(workspace, pathValue) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.fileRead, {
      body: { path: pathValue },
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.file;
  }

  async fileReadBinary(workspace, pathValue, options = {}) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.fileReadBinary, {
      body: { path: pathValue, maxBytes: options.maxBytes },
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.file;
  }

  async fileStat(workspace, pathValue) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.fileStat, {
      body: { path: pathValue },
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.stat;
  }

  async fileWrite(workspace, pathValue, content, opts = {}) {
    await this.requestJson(workspace, RUNNER_RPC_PATHS.fileWrite, {
      body: { path: pathValue, content, opts },
      timeoutMs: this.workTimeoutMs(workspace)
    });
  }

  async fileDelete(workspace, pathValue) {
    await this.requestJson(workspace, RUNNER_RPC_PATHS.fileDelete, {
      body: { path: pathValue },
      timeoutMs: this.workTimeoutMs(workspace)
    });
  }

  async fileList(workspace, opts = {}) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.fileList, {
      body: opts,
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.tree;
  }

  async gitInfo(workspace) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitInfo, {
      method: 'GET',
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.info;
  }

  async gitSnapshot(workspace) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitSnapshot, {
      method: 'GET',
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.snapshot;
  }

  async gitPreflight(workspace, paths = []) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitPreflight, {
      body: { paths },
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.preflight;
  }

  async gitCommit(workspace, paths = [], message = '') {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitCommit, { body: { paths, message }, timeoutMs: 60_000 });
    return data.commit;
  }

  async gitPublish(workspace) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitPublish, { body: {}, timeoutMs: 120_000 });
    return data.publish;
  }

  async gitListTracked(workspace) {
    const data = await this.requestJson(workspace, RUNNER_RPC_PATHS.gitListTracked, {
      method: 'GET',
      timeoutMs: this.workTimeoutMs(workspace)
    });
    return data.paths || [];
  }

  async restartWhenIdle(workspace, reason = 'runner-source-changed') {
    const config = workspaceRunnerConfig(workspace);
    return this.requestJson(workspace, RUNNER_RPC_PATHS.lifecycleRestart, {
      body: {
        workspaceId: config.workspaceId,
        reason: String(reason || 'runner-source-changed').trim() || 'runner-source-changed'
      },
      timeoutMs: Math.max(Number(config?.http?.timeoutMs || this.timeoutMs), 10_000)
    });
  }

  async startTerminalJob(workspace, request = {}) {
    const config = workspaceRunnerConfig(workspace);
    return this.requestJson(workspace, RUNNER_RPC_PATHS.terminalJobs, {
      body: {
        ...request,
        workspaceId: config.workspaceId
      },
      timeoutMs: Math.max(Number(config?.http?.timeoutMs || this.timeoutMs), 10_000)
    });
  }

  async terminalJobStatus(workspace, executionId) {
    const id = encodeURIComponent(String(executionId || '').trim());
    if (!id) {
      const error = new Error('executionId is required.');
      error.code = 'RUNNER_EXECUTION_ID_REQUIRED';
      error.status = 400;
      throw error;
    }
    const data = await this.requestJson(workspace, `${RUNNER_RPC_PATHS.terminalJobs}/${id}`, {
      method: 'GET',
      timeoutMs: Math.max(this.timeoutMs, 10_000)
    });
    return data.job;
  }

  async terminalJobOutput(workspace, executionId, rawStream) {
    const id = encodeURIComponent(String(executionId || '').trim());
    const stream = String(rawStream || '').trim().toLowerCase();
    if (!id) {
      const error = new Error('executionId is required.');
      error.code = 'RUNNER_EXECUTION_ID_REQUIRED';
      error.status = 400;
      throw error;
    }
    if (!['stdout', 'stderr'].includes(stream)) {
      const error = new Error('Terminal output stream must be stdout or stderr.');
      error.code = 'RUNNER_TERMINAL_OUTPUT_STREAM_INVALID';
      error.status = 400;
      throw error;
    }
    return this.requestText(
      workspace,
      `${RUNNER_RPC_PATHS.terminalJobs}/${id}/output/${stream}`,
      { timeoutMs: Math.max(this.timeoutMs, 120_000) }
    );
  }

  async fetchContext(workspace = {}, body = {}) {
    const config = workspaceRunnerConfig(workspace);
    const url = runnerContextUrl(config);

    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner context URL.`);
      error.code = 'RUNNER_CONTEXT_URL_MISSING';
      error.status = 502;
      error.details = { workspaceId: config.workspaceId, mode: config.mode };
      throw error;
    }

    if (typeof this.fetchImpl !== 'function') {
      const error = new Error('fetch is unavailable in this runtime.');
      error.code = 'RUNNER_FETCH_UNAVAILABLE';
      error.status = 500;
      error.details = { url, workspaceId: config.workspaceId };
      throw error;
    }

    const timeoutMs = Number(config?.http?.timeoutMs || this.timeoutMs);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body || {}),
        signal: controller?.signal,
      });
      const data = await response.json().catch(() => null);

      if (!response.ok || data?.ok !== true) {
        const error = new Error(data?.error?.message || `Runner context request failed with HTTP ${response.status}.`);
        error.code = data?.error?.code || 'RUNNER_CONTEXT_FAILED';
        error.status = response.status || 502;
        error.details = {
          url,
          workspaceId: config.workspaceId,
          runner: data?.error?.details || data || null,
        };
        throw error;
      }

      return {
        ...data,
        routedViaRunner: true,
        runnerRoute: {
          workspaceId: config.workspaceId,
          mode: config.mode,
          url,
        },
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error(`Runner context request timed out after ${timeoutMs}ms.`);
        timeoutError.code = 'RUNNER_CONTEXT_TIMEOUT';
        timeoutError.status = 504;
        timeoutError.details = { url, workspaceId: config.workspaceId, timeoutMs };
        throw timeoutError;
      }

      if (error.code || error.status) throw error;

      const connectionError = new Error(`Runner context request failed: ${error.message || 'fetch failed'}.`);
      connectionError.code = 'RUNNER_CONTEXT_UNREACHABLE';
      connectionError.status = 502;
      connectionError.details = { url, workspaceId: config.workspaceId };
      throw connectionError;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async fetchSnapshot(workspace = {}, body = {}) {
    const config = workspaceRunnerConfig(workspace);
    const url = runnerSnapshotUrl(config);

    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner snapshot URL.`);
      error.code = 'RUNNER_SNAPSHOT_URL_MISSING';
      error.status = 502;
      error.details = { workspaceId: config.workspaceId, mode: config.mode };
      throw error;
    }

    if (typeof this.fetchImpl !== 'function') {
      const error = new Error('fetch is unavailable in this runtime.');
      error.code = 'RUNNER_FETCH_UNAVAILABLE';
      error.status = 500;
      error.details = { url, workspaceId: config.workspaceId };
      throw error;
    }

    const timeoutMs = Math.max(Number(config?.http?.timeoutMs || this.timeoutMs), 30_000);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body || {}),
        signal: controller?.signal,
      });
      const data = await response.json().catch(() => null);

      if (!response.ok || data?.ok !== true) {
        const error = new Error(data?.error?.message || `Runner snapshot request failed with HTTP ${response.status}.`);
        error.code = data?.error?.code || 'RUNNER_SNAPSHOT_FAILED';
        error.status = response.status || 502;
        error.details = {
          url,
          workspaceId: config.workspaceId,
          runner: data?.error?.details || data || null,
        };
        throw error;
      }

      return {
        ...data,
        routedViaRunner: true,
        runnerRoute: {
          workspaceId: config.workspaceId,
          mode: config.mode,
          url,
        },
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error(`Runner snapshot request timed out after ${timeoutMs}ms.`);
        timeoutError.code = 'RUNNER_SNAPSHOT_TIMEOUT';
        timeoutError.status = 504;
        timeoutError.details = { url, workspaceId: config.workspaceId, timeoutMs };
        throw timeoutError;
      }

      if (error.code || error.status) throw error;

      const connectionError = new Error(`Runner snapshot request failed: ${error.message || 'fetch failed'}.`);
      connectionError.code = 'RUNNER_SNAPSHOT_UNREACHABLE';
      connectionError.status = 502;
      connectionError.details = { url, workspaceId: config.workspaceId };
      throw connectionError;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async fetchPreview(workspace = {}, previewPath = '/', options = {}) {
    const config = workspaceRunnerConfig(workspace);
    const appPreview = config.app.enabled === true;
    const url = appPreview ? runnerAppProxyUrl(config, previewPath) : runnerPreviewUrl(config, previewPath);

    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner preview URL.`);
      error.code = 'RUNNER_PREVIEW_URL_MISSING';
      error.status = 502;
      error.details = { workspaceId: config.workspaceId, mode: config.mode };
      throw error;
    }

    if (typeof this.fetchImpl !== 'function') {
      const error = new Error('fetch is unavailable in this runtime.');
      error.code = 'RUNNER_FETCH_UNAVAILABLE';
      error.status = 500;
      error.details = { url, workspaceId: config.workspaceId };
      throw error;
    }

    const baseTimeoutMs = Number(config?.http?.timeoutMs || this.timeoutMs);
    const timeoutMs = appPreview ? Math.max(baseTimeoutMs, DEFAULT_RUNNER_APP_TIMEOUT_MS) : baseTimeoutMs;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const method = String(options.method || 'GET').toUpperCase();
      const requestHeaders = options.headers && typeof options.headers === 'object'
        ? options.headers
        : {};
      const response = await this.fetchImpl(url, {
        method,
        headers: { Accept: '*/*', ...requestHeaders },
        body: ['GET', 'HEAD'].includes(method) ? undefined : options.body,
        redirect: 'manual',
        signal: controller?.signal,
      });

      if (!response.ok && !appPreview) {
        const text = await response.text().catch(() => '');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        const appStatus = appPreview ? await this.safeAppStatus(workspace, 'preview-http-error') : null;
        const error = new Error(parsed?.error?.message || text || `Runner preview request failed with HTTP ${response.status}.`);
        error.code = parsed?.error?.code || 'RUNNER_PREVIEW_FAILED';
        error.status = response.status || 502;
        error.details = {
          url,
          workspaceId: config.workspaceId,
          appPreview,
          appStatus,
          runner: parsed?.error?.details || parsed || null,
        };
        throw error;
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      const headers = Object.fromEntries(response.headers.entries());
      const setCookies = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
      return {
        ok: true,
        url,
        workspaceId: config.workspaceId,
        mode: config.mode,
        route: appPreview ? 'runner-app' : 'runner-static',
        app: appPreview ? config.app : null,
        httpStatus: response.status,
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        headers,
        setCookies,
        buffer,
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error(`Runner preview request timed out after ${timeoutMs}ms.`);
        timeoutError.code = 'RUNNER_PREVIEW_TIMEOUT';
        timeoutError.status = 504;
        timeoutError.details = { url, workspaceId: config.workspaceId, timeoutMs };
        throw timeoutError;
      }

      if (error.code || error.status) throw error;

      const appStatus = appPreview ? await this.safeAppStatus(workspace, 'preview-fetch-error') : null;
      const connectionError = new Error(`Runner preview request failed: ${error.message || 'fetch failed'}.`);
      connectionError.code = 'RUNNER_PREVIEW_UNREACHABLE';
      connectionError.status = 502;
      connectionError.details = { url, workspaceId: config.workspaceId, appPreview, appStatus };
      throw connectionError;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }


  async safeAppStatus(workspace = {}, reason = 'status') {
    try {
      return await this.appAction(workspace, 'status');
    } catch (error) {
      return {
        ok: false,
        action: 'status',
        reason,
        code: error.code || null,
        status: error.status || null,
        error: error.message,
        details: error.details || null,
      };
    }
  }

  async appAction(workspace = {}, action = 'status') {
    const config = workspaceRunnerConfig(workspace);
    const normalizedAction = String(action || 'status').trim() || 'status';
    const url = runnerAppActionUrl(config, normalizedAction);

    if (!url) {
      const error = new Error(`Workspace ${config.workspaceId || '(unknown)'} has no runner app URL.`);
      error.code = 'RUNNER_APP_URL_MISSING';
      error.status = 502;
      error.details = { workspaceId: config.workspaceId, mode: config.mode };
      throw error;
    }

    const method = normalizedAction === 'status' ? 'GET' : 'POST';
    const baseTimeoutMs = Number(config?.http?.timeoutMs || this.timeoutMs);
    const timeoutMs = normalizedAction === 'status' ? baseTimeoutMs : Math.max(baseTimeoutMs, DEFAULT_RUNNER_APP_TIMEOUT_MS);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: { Accept: 'application/json' },
        signal: controller?.signal,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.ok !== true) {
        const error = new Error(data?.error?.message || `Runner app ${normalizedAction} failed with HTTP ${response.status}.`);
        error.code = data?.error?.code || 'RUNNER_APP_ACTION_FAILED';
        error.status = response.status || 502;
        error.details = { url, workspaceId: config.workspaceId, runner: data?.error?.details || data || null };
        throw error;
      }
      return { ...data, route: 'runner-app', action: normalizedAction, url, workspaceId: config.workspaceId };
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error(`Runner app ${normalizedAction} timed out after ${timeoutMs}ms.`);
        timeoutError.code = 'RUNNER_APP_TIMEOUT';
        timeoutError.status = 504;
        timeoutError.details = { url, workspaceId: config.workspaceId, timeoutMs };
        throw timeoutError;
      }
      if (error.code || error.status) throw error;
      const connectionError = new Error(`Runner app ${normalizedAction} failed: ${error.message || 'fetch failed'}.`);
      connectionError.code = 'RUNNER_APP_UNREACHABLE';
      connectionError.status = 502;
      connectionError.details = { url, workspaceId: config.workspaceId };
      throw connectionError;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async restartApp(workspace = {}) {
    return this.appAction(workspace, 'restart');
  }

  // Compares the code a live runner reports against the code on disk and, when
  // they differ, asks the runner to restart once it is idle. Never throws: a
  // failed check must not take down the health read it rides on.
  async ensureRunnerCodeCurrent(workspace = {}, health = {}, nowMs = Date.now()) {
    if (health?.ok !== true) return null;

    const reported = String(health?.runner?.codeHash || '').trim();
    if (!reported) return null;

    let expected = '';
    try {
      expected = String(this.codeHashImpl() || '').trim();
    } catch {
      return null;
    }
    if (!expected || reported === expected) return null;

    const config = workspaceRunnerConfig(workspace);
    const workspaceId = String(config.workspaceId || '').trim() || '(unknown)';
    const requestedAtMs = this.staleRestartRequestedAtMs.get(workspaceId) || 0;
    if (requestedAtMs && nowMs - requestedAtMs < this.staleRestartCooldownMs) {
      return { workspaceId, stale: true, restartRequested: false, reason: 'cooldown' };
    }
    this.staleRestartRequestedAtMs.set(workspaceId, nowMs);

    let restartRequested = false;
    let error = null;
    try {
      await this.restartWhenIdle(workspace, 'runner-code-stale');
      restartRequested = true;
    } catch (restartError) {
      error = String(restartError?.message || restartError || 'restart request failed').slice(0, 500);
    }

    if (this.store && typeof this.store.emit === 'function') {
      await this.store.emit('runner.code.stale', {
        workspaceId,
        runnerId: health?.runner?.runnerId || null,
        reportedCodeHash: reported,
        expectedCodeHash: expected,
        restartRequested,
        error,
      }).catch(() => {});
    }

    return { workspaceId, stale: true, restartRequested, error };
  }

  async describeWorkspaceRunner(workspace = {}) {
    const config = workspaceRunnerConfig(workspace);
    const health = await this.fetchHealth(config);
    const codeStale = await this.ensureRunnerCodeCurrent(workspace, health).catch(() => null);
    const appStatus = config.app.enabled === true && health.ok === true
      ? await this.safeAppStatus(workspace, 'runner-list')
      : null;

    return {
      codeStale,
      ok: health.ok === true,
      workspaceId: config.workspaceId,
      workspaceLabel: config.workspaceLabel,
      mode: config.mode,
      container: config.container,
      http: config.http,
      app: config.app,
      appStatus,
      health,
    };
  }

  async listWorkspaceRunners(workspaces = []) {
    const items = await Promise.all((Array.isArray(workspaces) ? workspaces : []).map((workspace) => this.describeWorkspaceRunner(workspace)));
    return {
      ok: true,
      count: items.length,
      runningCount: items.filter((item) => item.health?.status === 'running').length,
      failedCount: items.filter((item) => item.ok !== true).length,
      items,
    };
  }
}

module.exports = {
  DEFAULT_RUNNER_APP_PROXY_PATH,
  DEFAULT_RUNNER_CONTEXT_PATH,
  DEFAULT_RUNNER_SNAPSHOT_PATH,
  DEFAULT_RUNNER_PREVIEW_PATH,
  DEFAULT_RUNNER_HEALTH_PATH,
  DEFAULT_RUNNER_PORT,
  DEFAULT_RUNNER_TIMEOUT_MS,
  DEFAULT_RUNNER_APP_TIMEOUT_MS,
  ProjectRunnerClient,
  runnerAppActionUrl,
  runnerAppProxyUrl,
  runnerContextUrl,
  runnerHealthUrl,
  runnerPreviewUrl,
  runnerRpcUrl,
  runnerSnapshotUrl,
  workspaceRunnerConfig,
};
