'use strict';

const { HttpError } = require('./util');
const { workspaceRunnerConfig } = require('./project-runner-client');

const { createWebContainerOperationBroker } = require('./webcontainer-operation-broker');
const { createDelegatedRuntimeDriver } = require('./delegated-runtime-driver');

const RUNTIME_ACTIONS = new Set(['ensure', 'start', 'stop', 'restart', 'status']);
const WEBCONTAINER_CLIENT_TTL_MS = 45_000;
const WEBCONTAINER_STATES = new Set([
  'waiting_for_client',
  'starting',
  'ready',
  'stopping',
  'stopped',
  'failed'
]);

function runtimeTarget(workspace = {}) {
  const previewOwner = String(workspace?.runner?.preview?.owner || '').trim().toLowerCase();
  if (previewOwner === 'arena') return 'delegated';

  const mode = String(workspace?.runner?.mode || '').trim().toLowerCase();
  if (mode === 'container') return 'container';
  if (mode === 'webcontainer') return 'webcontainer';
  throw new HttpError(
    409,
    `Workspace ${workspace.id || workspace.workspaceId || '(unknown)'} has no supported runtime target.`,
    { workspaceId: workspace.id || workspace.workspaceId || null, mode: mode || null, previewOwner: previewOwner || null },
    'RUNTIME_TARGET_UNSUPPORTED'
  );
}

function normalizeContainerState(health = {}, appStatus = null, appEnabled = false) {
  if (health?.ok !== true) return health?.status || 'unavailable';
  if (!appEnabled) return 'ready';
  const state = String(appStatus?.state || '').trim();
  if (state === 'running') return 'ready';
  if (state === 'starting') return 'starting';
  if (state === 'stopping') return 'stopping';
  if (state === 'failed') return 'failed';
  return 'stopped';
}

function containerRuntimePayload(workspace = {}, described = {}, action = 'status') {
  const config = workspaceRunnerConfig(workspace);
  const appEnabled = config.app.enabled === true;
  const appStatus = described.appStatus || null;
  const health = described.health || null;
  const logs = Array.isArray(appStatus?.logs) ? appStatus.logs : [];

  return {
    ok: described.ok === true,
    schema: 'itera.runtime.v1',
    workspaceId: config.workspaceId,
    target: 'container',
    action,
    state: normalizeContainerState(health, appStatus, appEnabled),
    managed: appEnabled,
    actions: appEnabled
      ? ['ensure', 'start', 'stop', 'restart', 'status']
      : ['ensure', 'status'],
    preview: {
      kind: appEnabled ? 'app' : 'static',
      ready: health?.ok === true && (!appEnabled || appStatus?.state === 'running'),
      url: null
    },
    runner: {
      reachable: health?.reachable === true,
      status: health?.status || null,
      containerName: config.container.name || null
    },
    logs,
    error: described.ok === true
      ? null
      : appStatus?.lastError || health?.error || 'Runtime is unavailable.'
  };
}

function createContainerRuntimeDriver({ runnerClient } = {}) {
  if (!runnerClient) {
    throw new HttpError(500, 'Runner client is required for container runtime.', undefined, 'RUNTIME_RUNNER_CLIENT_MISSING');
  }

  async function status(workspace, action = 'status') {
    return containerRuntimePayload(
      workspace,
      await runnerClient.describeWorkspaceRunner(workspace),
      action
    );
  }

  return {
    target: 'container',

    status(workspace) {
      return status(workspace, 'status');
    },

    async ensure(workspace) {
      const config = workspaceRunnerConfig(workspace);
      if (!config.app.enabled) return status(workspace, 'ensure');
      const current = await runnerClient.safeAppStatus(workspace, 'runtime-ensure');
      if (current?.state !== 'running') await runnerClient.appAction(workspace, 'start');
      return status(workspace, 'ensure');
    },

    async start(workspace) {
      const config = workspaceRunnerConfig(workspace);
      if (!config.app.enabled) {
        throw new HttpError(
          409,
          'Static preview has no start lifecycle; use ensure or status.',
          { workspaceId: config.workspaceId, previewKind: 'static' },
          'RUNTIME_ACTION_UNSUPPORTED'
        );
      }
      await runnerClient.appAction(workspace, 'start');
      return status(workspace, 'start');
    },

    async stop(workspace) {
      const config = workspaceRunnerConfig(workspace);
      if (!config.app.enabled) {
        throw new HttpError(
          409,
          'Static preview has no stop lifecycle.',
          { workspaceId: config.workspaceId, previewKind: 'static' },
          'RUNTIME_ACTION_UNSUPPORTED'
        );
      }
      await runnerClient.appAction(workspace, 'stop');
      return status(workspace, 'stop');
    },

    async restart(workspace) {
      const config = workspaceRunnerConfig(workspace);
      if (!config.app.enabled) {
        throw new HttpError(
          409,
          'Static preview has no restart lifecycle; use ensure or status.',
          { workspaceId: config.workspaceId, previewKind: 'static' },
          'RUNTIME_ACTION_UNSUPPORTED'
        );
      }
      await runnerClient.appAction(workspace, 'restart');
      return status(workspace, 'restart');
    }
,

    preview(workspace, previewPath = '/', request = {}) {
      const config = workspaceRunnerConfig(workspace);
      const rawPath = String(previewPath || '/');
      const queryIndex = rawPath.indexOf('?');
      const pathname = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
      const search = queryIndex === -1 ? '' : rawPath.slice(queryIndex);
      const method = String(request.method || 'GET').toUpperCase();

      if (config.app.enabled) {
        return runnerClient.fetchPreview(workspace, `${pathname || '/'}${search}`, {
          method,
          headers: request.headers,
          body: request.body
        });
      }

      if (method !== 'GET') {
        throw new HttpError(
          405,
          'Static preview supports GET only.',
          { workspaceId: config.workspaceId, method },
          'RUNTIME_PREVIEW_METHOD_UNSUPPORTED'
        );
      }

      let relativePath = pathname.replace(/^\/+/, '');
      if (!relativePath || relativePath.endsWith('/')) relativePath += 'index.html';
      return runnerClient.fetchPreview(workspace, `${relativePath}${search}`);
    },

    async afterApply(workspace) {
      const config = workspaceRunnerConfig(workspace);
      if (!config.app.enabled) return null;
      try {
        return await runnerClient.appAction(workspace, 'restart');
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'RUNTIME_RESTART_AFTER_APPLY_FAILED',
          message: error.message,
          details: error.details || null
        };
      }
    }
  };
}

function normalizeWebContainerSources(value = []) {
  return (Array.isArray(value) ? value : [])
    .map((file) => ({
      path: String(file?.path || '').replace(/^\/+/, '').slice(0, 500),
      content: String(file?.content ?? '').slice(0, 2 * 1024 * 1024)
    }))
    .filter((file) => file.path && !file.path.includes('\0') && !file.path.split('/').includes('..'))
    .slice(0, 500);
}

const DEFAULT_WEBCONTAINER_PREVIEW_PORT = 5173;

// The preview contract lives in the project itself (.itera/preview.json), exactly
// like the Docker runner reads it. The platform config only decides which runtime
// runs — never how the app starts — so the two paths cannot drift apart.
function webContainerPreviewConfig(sources = []) {
  const file = normalizeWebContainerSources(sources)
    .find((entry) => entry.path === '.itera/preview.json');
  const disabled = (reason) => ({
    enabled: false,
    startCommand: null,
    previewPort: DEFAULT_WEBCONTAINER_PREVIEW_PORT,
    readyPath: '/',
    reason
  });

  if (!file) return disabled('missing');

  let raw;
  try {
    raw = JSON.parse(file.content);
  } catch {
    return disabled('invalid');
  }

  const script = String(raw.script || raw.start || raw.startCommand || '').trim();
  if (!script) return disabled('no-script');

  const readyPath = String(raw.readyPath || raw.healthPath || '/').trim() || '/';
  return {
    enabled: raw.enabled !== false,
    startCommand: script,
    previewPort: Number(raw.port || raw.previewPort || DEFAULT_WEBCONTAINER_PREVIEW_PORT) || DEFAULT_WEBCONTAINER_PREVIEW_PORT,
    readyPath: readyPath.startsWith('/') ? readyPath : `/${readyPath}`,
    reason: null
  };
}

function webContainerSourcesChanged(previous = [], next = []) {
  const left = normalizeWebContainerSources(previous);
  const right = normalizeWebContainerSources(next);
  if (left.length !== right.length) return true;
  return left.some((file, index) => (
    file.path !== right[index]?.path || file.content !== right[index]?.content
  ));
}

function webContainerRuntimeRecord(workspace = {}, existing = null) {
  const workspaceId = String(workspace.id || workspace.workspaceId || '').trim();
  const source = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : {};
  const createdAt = String(source.createdAt || new Date().toISOString());
  return {
    id: 'runtime',
    schema: 'itera.webcontainer-runtime.v1',
    workspaceId,
    target: 'webcontainer',
    desired: source.desired === 'ready' ? 'ready' : 'stopped',
    generation: Math.max(0, Number(source.generation || 0) || 0),
    command: source.command && typeof source.command === 'object' && !Array.isArray(source.command)
      ? source.command
      : null,
    observed: source.observed && typeof source.observed === 'object' && !Array.isArray(source.observed)
      ? source.observed
      : null,
    sources: normalizeWebContainerSources(source.sources),
    sourceRevision: Math.max(0, Number(source.sourceRevision || 0) || 0),
    createdAt,
    updatedAt: String(source.updatedAt || createdAt)
  };
}

function webContainerObservedFresh(record = {}, nowMs = Date.now()) {
  const observed = record.observed;
  if (!observed || Number(observed.generation || -1) !== Number(record.generation || 0)) return false;
  const observedAtMs = Number(observed.observedAtMs || 0) || Date.parse(String(observed.observedAt || '')) || 0;
  return observedAtMs > 0 && nowMs - observedAtMs <= WEBCONTAINER_CLIENT_TTL_MS;
}

function webContainerPreviewUrl(value = '') {
  const raw = String(value || '').trim().slice(0, 2000);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function webContainerLogs(value = []) {
  return (Array.isArray(value) ? value : [])
    .slice(-100)
    .map((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        return {
          at: entry.at || entry.createdAt || null,
          stream: String(entry.stream || entry.type || 'stdout').slice(0, 32),
          text: String(entry.text || entry.message || '').slice(0, 4000)
        };
      }
      return { at: null, stream: 'stdout', text: String(entry || '').slice(0, 4000) };
    })
    .filter((entry) => entry.text);
}

function webContainerRuntimePayload(record = {}, action = 'status', nowMs = Date.now()) {
  const fresh = webContainerObservedFresh(record, nowMs);
  const observedState = String(record.observed?.state || '').trim().toLowerCase();
  let state;

  if (record.desired === 'stopped') {
    state = fresh && observedState === 'stopped'
      ? 'stopped'
      : record.command?.action === 'stop'
        ? 'stopping'
        : 'stopped';
  } else if (fresh && WEBCONTAINER_STATES.has(observedState)) {
    state = observedState;
  } else {
    state = 'waiting_for_client';
  }

  const previewUrl = fresh ? webContainerPreviewUrl(record.observed?.previewUrl) : null;
  return {
    ok: state !== 'failed',
    schema: 'itera.runtime.v1',
    workspaceId: record.workspaceId,
    target: 'webcontainer',
    action,
    state,
    managed: true,
    actions: ['ensure', 'start', 'stop', 'restart', 'status'],
    preview: {
      kind: 'browser',
      ready: state === 'ready' && Boolean(previewUrl),
      url: previewUrl
    },
    runner: null,
    logs: fresh ? webContainerLogs(record.observed?.logs) : [],
    error: state === 'failed'
      ? String(record.observed?.error || 'Browser runtime failed.').slice(0, 1000)
      : null,
    generation: record.generation,
    desired: record.desired,
    client: fresh
      ? {
          id: String(record.observed?.clientId || '').slice(0, 200) || null,
          observedAt: record.observed?.observedAt || null
        }
      : null
  };
}

function createWebContainerRuntimeDriver({ store } = {}) {
  if (!store || typeof store.listRecords !== 'function' || typeof store.patchRecords !== 'function') {
    throw new HttpError(500, 'Store is required for WebContainer runtime.', undefined, 'RUNTIME_STORE_MISSING');
  }
  const workspaceOperations = createWebContainerOperationBroker({ store });
  const workspaceMutationLocks = new Map();

  async function withWorkspaceMutation(workspace, operation) {
    const key = String(workspace.id || workspace.workspaceId || '').trim();
    const previous = workspaceMutationLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    workspaceMutationLocks.set(key, current);

    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (workspaceMutationLocks.get(key) === current) workspaceMutationLocks.delete(key);
    }
  }


  async function read(workspace) {
    const records = await store.listRecords(workspace.id, 'runtime');
    const existing = (Array.isArray(records) ? records : [])
      .find((record) => String(record?.id || '') === 'runtime') || null;
    return webContainerRuntimeRecord(workspace, existing);
  }

  async function save(workspace, record) {
    const next = webContainerRuntimeRecord(workspace, {
      ...record,
      updatedAt: new Date().toISOString()
    });
    await store.patchRecords(workspace.id, 'runtime', { upsert: [next], removeIds: [] });
    return next;
  }

  async function command(workspace, action) {
    return withWorkspaceMutation(workspace, async () => {
      const current = await read(workspace);
      const desired = action === 'stop' ? 'stopped' : 'ready';
      const alreadyDesired = current.desired === desired;
      const fresh = webContainerObservedFresh(current);
      const observedState = String(current.observed?.state || '').trim().toLowerCase();
      const settled = desired === 'stopped'
        ? fresh && observedState === 'stopped'
        : fresh && observedState === 'ready';

      if (action !== 'restart' && alreadyDesired && settled) {
        return webContainerRuntimePayload(current, action);
      }
      if (action === 'ensure' && alreadyDesired && current.command?.action && !settled) {
        return webContainerRuntimePayload(current, action);
      }

      const generation = current.generation + 1;
      const next = await save(workspace, {
        ...current,
        desired,
        generation,
        command: {
          id: `runtime-command:${workspace.id}:${generation}`,
          action: action === 'ensure' ? 'start' : action,
          generation,
          createdAt: new Date().toISOString()
        }
      });
      return webContainerRuntimePayload(next, action);
    });
  }

  return {
    target: 'webcontainer',

    async status(workspace) {
      return webContainerRuntimePayload(await read(workspace), 'status');
    },

    ensure(workspace) {
      return command(workspace, 'ensure');
    },

    start(workspace) {
      return command(workspace, 'start');
    },

    stop(workspace) {
      return command(workspace, 'stop');
    },

    restart(workspace) {
      return command(workspace, 'restart');
    },

    afterApply(workspace) {
      return command(workspace, 'restart');
    },

    async claim(workspace, clientId = '') {
      const record = await read(workspace);
      const observedGeneration = Number(record.observed?.generation || -1);
      const clientFresh = webContainerObservedFresh(record);
      const commandPending = Boolean(record.command) && (
        clientFresh === false || observedGeneration < record.generation
      );
      return {
        ok: true,
        workspaceId: workspace.id,
        target: 'webcontainer',
        clientId: String(clientId || '').slice(0, 200) || null,
        runtime: webContainerRuntimePayload(record, 'status'),
        runtimeConfig: (() => {
          const preview = webContainerPreviewConfig(record.sources);
          return {
            startCommand: preview.startCommand,
            previewPort: preview.previewPort,
            readyPath: preview.readyPath,
            enabled: preview.enabled,
            reason: preview.reason
          };
        })(),
        sourceRevision: record.sourceRevision,
        sources: record.sources,
        command: commandPending ? record.command : null,
        operation: await workspaceOperations.claim(workspace, clientId)
      };
    },

    operation(workspace, type, request = {}) {
      return workspaceOperations.request(workspace, type, request);
    },

    async reportOperation(workspace, report = {}) {
      return withWorkspaceMutation(workspace, async () => workspaceOperations.report(workspace, report, {
        beforeComplete: async (operation) => {
          if (!['files.write', 'files.delete'].includes(operation.type)) return;

          const current = await read(workspace);
          const filePath = String(operation.request?.path || '').replace(/^\/+/, '');
          if (!filePath) return;

          let sources = normalizeWebContainerSources(current.sources)
            .filter((file) => file.path !== filePath);
          if (operation.type === 'files.write') {
            sources.push({
              path: filePath,
              content: String(operation.request?.content ?? '')
            });
          }
          sources = normalizeWebContainerSources(sources)
            .sort((left, right) => left.path.localeCompare(right.path));

          if (webContainerSourcesChanged(current.sources, sources)) {
            await save(workspace, {
              ...current,
              sources,
              sourceRevision: current.sourceRevision + 1
            });
          }
        }
      }));
    },

    async report(workspace, report = {}) {
      return withWorkspaceMutation(workspace, async () => {
        const current = await read(workspace);
      const generation = Number(report.generation || 0) || 0;
      const commandId = String(report.commandId || '').trim();
      const state = String(report.state || '').trim().toLowerCase();

      if (generation !== current.generation) {
        throw new HttpError(
          409,
          'WebContainer runtime report generation is stale.',
          { expectedGeneration: current.generation, reportedGeneration: generation },
          'RUNTIME_REPORT_STALE'
        );
      }
      if (current.command?.id && commandId !== current.command.id) {
        throw new HttpError(
          409,
          'WebContainer runtime report command does not match the current generation.',
          { expectedCommandId: current.command.id, reportedCommandId: commandId || null },
          'RUNTIME_REPORT_COMMAND_MISMATCH'
        );
      }
      if (!WEBCONTAINER_STATES.has(state)) {
        throw new HttpError(
          400,
          `Unsupported WebContainer runtime state: ${state || '(missing)'}.`,
          { supportedStates: [...WEBCONTAINER_STATES] },
          'RUNTIME_REPORT_STATE_UNSUPPORTED'
        );
      }

      const observedAtMs = Date.now();
        const next = await save(workspace, {
          ...current,
          observed: {
            generation,
            commandId: commandId || null,
            clientId: String(report.clientId || '').slice(0, 200) || null,
            state,
            previewUrl: webContainerPreviewUrl(report.previewUrl),
            logs: webContainerLogs(report.logs),
            error: report.error ? String(report.error).slice(0, 1000) : null,
            observedAtMs,
            observedAt: new Date(observedAtMs).toISOString()
          }
        });
        return webContainerRuntimePayload(next, 'report', observedAtMs);
      });
    }
  };
}

class RuntimeOrchestrator {
  constructor({ workspaceRegistry, runnerClient, store = null, webContainerDriver = null, delegatedDriver = null } = {}) {
    if (!workspaceRegistry) {
      throw new HttpError(500, 'Workspace registry is required for Runtime Orchestrator.', undefined, 'RUNTIME_WORKSPACE_REGISTRY_MISSING');
    }
    this.workspaceRegistry = workspaceRegistry;
    this.drivers = new Map([
      ['container', createContainerRuntimeDriver({ runnerClient })]
    ]);
    if (webContainerDriver) this.drivers.set('webcontainer', webContainerDriver);
    else if (store) this.drivers.set('webcontainer', createWebContainerRuntimeDriver({ store }));
    this.drivers.set('delegated', delegatedDriver || createDelegatedRuntimeDriver());
  }

  driverFor(workspace) {
    const target = runtimeTarget(workspace);
    const driver = this.drivers.get(target);
    if (!driver) {
      throw new HttpError(
        503,
        `Runtime driver is unavailable: ${target}.`,
        { workspaceId: workspace.id || workspace.workspaceId || null, target },
        'RUNTIME_DRIVER_UNAVAILABLE'
      );
    }
    return driver;
  }

  async execute(workspaceId, action = 'status') {
    const normalizedAction = String(action || 'status').trim().toLowerCase();
    if (!RUNTIME_ACTIONS.has(normalizedAction)) {
      throw new HttpError(
        400,
        `Unsupported runtime action: ${normalizedAction || '(missing)'}.`,
        { supportedActions: [...RUNTIME_ACTIONS] },
        'RUNTIME_ACTION_UNSUPPORTED'
      );
    }

    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    const operation = driver[normalizedAction];
    if (typeof operation !== 'function') {
      throw new HttpError(
        501,
        `Runtime driver ${driver.target || runtimeTarget(workspace)} does not implement ${normalizedAction}.`,
        { workspaceId: workspace.id, action: normalizedAction },
        'RUNTIME_ACTION_NOT_IMPLEMENTED'
      );
    }

    return operation.call(driver, workspace);
  }

  // The third argument carries method, headers and body. Dropping it here
  // silently downgrades every write to a GET, which the app then answers with a
  // 404 that looks exactly like a missing route.
  async preview(workspaceId, previewPath = '/', request = {}) {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.preview !== 'function') {
      throw new HttpError(
        409,
        'Runtime target does not expose a Gate preview proxy.',
        { workspaceId, target: driver.target || runtimeTarget(workspace) },
        'RUNTIME_PREVIEW_PROXY_UNSUPPORTED'
      );
    }
    return driver.preview(workspace, previewPath, request);
  }

  async afterApply(workspaceId) {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.afterApply !== 'function') return null;
    return driver.afterApply(workspace);
  }

  async claim(workspaceId, clientId = '') {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.claim !== 'function') {
      throw new HttpError(409, 'Runtime target does not use a browser bridge.', { workspaceId }, 'RUNTIME_BRIDGE_UNSUPPORTED');
    }
    return driver.claim(workspace, clientId);
  }

  async report(workspaceId, report = {}) {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.report !== 'function') {
      throw new HttpError(409, 'Runtime target does not accept browser reports.', { workspaceId }, 'RUNTIME_BRIDGE_UNSUPPORTED');
    }
    return driver.report(workspace, report);
  }

  async operation(workspaceId, type, request = {}) {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.operation !== 'function') {
      throw new HttpError(
        409,
        'Runtime target does not expose browser workspace operations.',
        { workspaceId, target: driver.target || runtimeTarget(workspace), type },
        'RUNTIME_WORKSPACE_OPERATION_UNSUPPORTED'
      );
    }
    return driver.operation(workspace, type, request);
  }

  async reportOperation(workspaceId, report = {}) {
    const workspace = this.workspaceRegistry.get(workspaceId);
    const driver = this.driverFor(workspace);
    if (typeof driver.reportOperation !== 'function') {
      throw new HttpError(
        409,
        'Runtime target does not accept browser workspace operation reports.',
        { workspaceId, target: driver.target || runtimeTarget(workspace) },
        'RUNTIME_WORKSPACE_OPERATION_UNSUPPORTED'
      );
    }
    return driver.reportOperation(workspace, report);
  }

  status(workspaceId) {
    return this.execute(workspaceId, 'status');
  }

  ensure(workspaceId) {
    return this.execute(workspaceId, 'ensure');
  }

  start(workspaceId) {
    return this.execute(workspaceId, 'start');
  }

  stop(workspaceId) {
    return this.execute(workspaceId, 'stop');
  }

  restart(workspaceId) {
    return this.execute(workspaceId, 'restart');
  }
}

module.exports = {
  RUNTIME_ACTIONS,
  RuntimeOrchestrator,
  createContainerRuntimeDriver,
  createWebContainerRuntimeDriver,
  createDelegatedRuntimeDriver,
  runtimeTarget,
  webContainerRuntimePayload
};
