'use strict';

const { HttpError } = require('./util');
const { ProjectRunnerClient, workspaceRunnerConfig } = require('./project-runner-client');
const { createWebContainerOperationBroker } = require('./webcontainer-operation-broker');

const WEBCONTAINER_SOURCE_MAX_FILES = 400;
const WEBCONTAINER_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

function assertContainerRunner(workspace = {}) {
  if (workspace?.runner?.mode !== 'container') {
    throw new HttpError(
      409,
      `Workspace ${workspace.id || workspace.workspaceId || '(unknown)'} is not configured for a container runner.`,
      { workspaceId: workspace.id || workspace.workspaceId || null, mode: workspace?.runner?.mode || null },
      'RUNNER_REQUIRED'
    );
  }
  const config = workspaceRunnerConfig(workspace);
  if (config.mode !== 'container') {
    throw new HttpError(
      409,
      `Workspace ${config.workspaceId || workspace.id || '(unknown)'} is not configured for a container runner.`,
      { workspaceId: config.workspaceId || workspace.id || null, mode: config.mode },
      'RUNNER_REQUIRED'
    );
  }
  if (!config.http.url) {
    throw new HttpError(
      502,
      `Workspace ${config.workspaceId || workspace.id || '(unknown)'} has no runner URL.`,
      { workspaceId: config.workspaceId || workspace.id || null, mode: config.mode },
      'RUNNER_URL_MISSING'
    );
  }
  return config;
}

function assertWebContainerRunner(workspace = {}) {
  if (workspace?.runner?.mode !== 'webcontainer') {
    throw new HttpError(
      409,
      `Workspace ${workspace.id || workspace.workspaceId || '(unknown)'} is not configured for WebContainer.`,
      { workspaceId: workspace.id || workspace.workspaceId || null, mode: workspace?.runner?.mode || null },
      'WEBCONTAINER_REQUIRED'
    );
  }
  const workspaceId = String(workspace.workspaceId || workspace.id || '').trim();
  if (!workspaceId) {
    throw new HttpError(500, 'WebContainer workspace has no id.', undefined, 'WORKSPACE_REQUIRED');
  }
  return { workspaceId };
}

function createRunnerFilesPort({ workspace, runnerClient = null } = {}) {
  const config = assertContainerRunner(workspace);
  if (!runnerClient) {
    throw new HttpError(500, 'Runner client is not configured.', undefined, 'RUNNER_CLIENT_MISSING');
  }
  const client = runnerClient;
  const runnerWorkspaceId = config.workspaceId || workspace.workspaceId || workspace.id;
  const runnerWorkspace = {
    ...workspace,
    id: runnerWorkspaceId,
    workspaceId: runnerWorkspaceId
  };
  return {
    stat(relativePath) {
      return client.fileStat(runnerWorkspace, relativePath);
    },
    read(relativePath) {
      return client.fileRead(runnerWorkspace, relativePath);
    },
    readBinary(relativePath, opts = {}) {
      return client.fileReadBinary(runnerWorkspace, relativePath, opts);
    },
    write(relativePath, content, opts = {}) {
      return client.fileWrite(runnerWorkspace, relativePath, content, opts);
    },
    delete(relativePath) {
      return client.fileDelete(runnerWorkspace, relativePath);
    },
    list(opts = {}) {
      return client.fileList(runnerWorkspace, opts);
    }
  };
}

function createWebContainerFilesPort({ workspace, store } = {}) {
  const { workspaceId } = assertWebContainerRunner(workspace);
  if (!store) throw new HttpError(500, 'StorePort is required for WebContainer files.', undefined, 'STORE_PORT_MISSING');
  const runtimeWorkspace = {
    ...workspace,
    id: workspaceId,
    workspaceId
  };
  const operations = createWebContainerOperationBroker({ store });
  return {
    async stat(relativePath) {
      const file = await operations.request(runtimeWorkspace, 'files.read', { path: relativePath });
      return {
        path: file.path || String(relativePath || ''),
        exists: file.exists === true,
        type: file.exists === true ? 'file' : null,
        bytes: Number(file.bytes || 0) || 0,
        hash: file.hash || null
      };
    },
    read(relativePath) {
      return operations.request(runtimeWorkspace, 'files.read', { path: relativePath });
    },
    readBinary(relativePath, opts = {}) {
      return operations.request(runtimeWorkspace, 'files.readBinary', {
        path: relativePath,
        maxBytes: opts.maxBytes
      });
    },
    list(opts = {}) {
      return operations.request(runtimeWorkspace, 'files.list', opts);
    },
    write(relativePath, content, opts = {}) {
      return operations.request(runtimeWorkspace, 'files.write', {
        path: relativePath,
        content: String(content ?? ''),
        mode: Number(opts.mode || 0) || null
      });
    },
    delete(relativePath) {
      return operations.request(runtimeWorkspace, 'files.delete', { path: relativePath });
    }
  };
}

async function readWebContainerRuntimeSources({ workspace, store } = {}) {
  const { workspaceId } = assertWebContainerRunner(workspace);
  if (!store || typeof store.listRecords !== 'function') {
    throw new HttpError(500, 'StorePort is required for WebContainer source snapshot.', undefined, 'STORE_PORT_MISSING');
  }

  const records = await store.listRecords(workspaceId, 'runtime');
  const runtime = (Array.isArray(records) ? records : []).find((record) => (
    String(record?.id || '') === 'runtime' &&
    String(record?.target || '') === 'webcontainer'
  ));
  if (!runtime) return [];

  return (Array.isArray(runtime.sources) ? runtime.sources : [])
    .map((file) => ({
      path: String(file?.path || '').replace(/^\/+/, ''),
      content: String(file?.content ?? '')
    }))
    .filter((file) => file.path && !file.path.includes('\0') && !file.path.split('/').includes('..'))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function createWebContainerSnapshotFilesPort({ workspace, sources = [] } = {}) {
  const { workspaceId } = assertWebContainerRunner(workspace);
  const sourceMap = new Map((Array.isArray(sources) ? sources : []).map((file) => [
    String(file?.path || '').replace(/^\/+/, ''),
    String(file?.content ?? '')
  ]));

  function entries() {
    const result = new Map();
    for (const filePath of [...sourceMap.keys()].sort()) {
      const parts = filePath.split('/').filter(Boolean);
      for (let index = 1; index < parts.length; index += 1) {
        const dirPath = parts.slice(0, index).join('/');
        result.set(`dir:${dirPath}`, { path: dirPath, type: 'dir' });
      }
      result.set(`file:${filePath}`, { path: filePath, type: 'file' });
    }
    return [...result.values()].sort((left, right) => (
      left.path.localeCompare(right.path) || left.type.localeCompare(right.type)
    ));
  }

  return {
    async stat(relativePath) {
      const filePath = String(relativePath || '').replace(/^\/+/, '');
      const exists = sourceMap.has(filePath);
      const content = exists ? sourceMap.get(filePath) : '';
      return {
        path: filePath,
        exists,
        type: exists ? 'file' : null,
        bytes: exists ? Buffer.byteLength(content, 'utf8') : 0,
        hash: null,
        runtime: 'webcontainer',
        workspaceId,
        source: 'gate-runtime-snapshot'
      };
    },
    async read(relativePath) {
      const filePath = String(relativePath || '').replace(/^\/+/, '');
      const exists = sourceMap.has(filePath);
      const content = exists ? sourceMap.get(filePath) : '';
      return {
        path: filePath,
        exists,
        content,
        bytes: exists ? Buffer.byteLength(content, 'utf8') : 0,
        hash: null,
        runtime: 'webcontainer',
        workspaceId,
        source: 'gate-runtime-snapshot'
      };
    },
    async list(opts = {}) {
      const depth = Math.max(1, Math.min(6, Number(opts.depth || 6) || 6));
      const maxLines = Math.max(1, Number(opts.maxLines || WEBCONTAINER_SOURCE_MAX_FILES) || WEBCONTAINER_SOURCE_MAX_FILES);
      const allEntries = entries();
      const visible = allEntries.filter((entry) => entry.path.split('/').length <= depth);
      const lines = visible.slice(0, maxLines).map((entry) => {
        const parts = entry.path.split('/');
        const name = parts[parts.length - 1];
        return `${'  '.repeat(Math.max(0, parts.length - 1))}${name}${entry.type === 'dir' ? '/' : ''}`;
      });
      return {
        text: lines.join('\n'),
        entries: allEntries,
        empty: sourceMap.size === 0,
        unavailable: false,
        truncated: visible.length > maxLines,
        depth,
        runtime: 'webcontainer',
        workspaceId,
        source: 'gate-runtime-snapshot'
      };
    },
    async write() {
      throw new HttpError(
        409,
        'Gate-owned WebContainer snapshot is read-only; writes require the live browser owner.',
        { workspaceId },
        'WEBCONTAINER_SNAPSHOT_READ_ONLY'
      );
    },
    async delete() {
      throw new HttpError(
        409,
        'Gate-owned WebContainer snapshot is read-only; deletes require the live browser owner.',
        { workspaceId },
        'WEBCONTAINER_SNAPSHOT_READ_ONLY'
      );
    }
  };
}

function createWorkspaceFilesPort(options = {}) {
  const mode = String(options.workspace?.runner?.mode || '').trim().toLowerCase();
  if (mode === 'container') return createRunnerFilesPort(options);
  if (mode === 'webcontainer') return createWebContainerFilesPort(options);
  throw new HttpError(
    409,
    `Workspace ${options.workspace?.id || options.workspace?.workspaceId || '(unknown)'} has no supported files runtime.`,
    { workspaceId: options.workspace?.id || options.workspace?.workspaceId || null, mode: mode || null },
    'RUNTIME_TARGET_UNSUPPORTED'
  );
}

function createRunnerRuntimeAdapter({ workspace, store, runnerClient = null } = {}) {
  if (!workspace) throw new HttpError(500, 'Workspace is required for RunnerAdapter.', undefined, 'WORKSPACE_REQUIRED');
  if (!store) throw new HttpError(500, 'StorePort is required for RunnerAdapter.', undefined, 'STORE_PORT_MISSING');
  const config = assertContainerRunner(workspace);
  const client = runnerClient || new ProjectRunnerClient();
  const runnerWorkspaceId = config.workspaceId || workspace.workspaceId || workspace.id;
  const runnerWorkspace = {
    ...workspace,
    id: runnerWorkspaceId,
    workspaceId: runnerWorkspaceId,
  };
  const files = createRunnerFilesPort({ workspace, runnerClient: client });

  return {
    capabilities: {
      runtime: 'container',
      git: 'runner',
      process: 'sandboxed',
      persistence: 'disk',
      preview: { enabled: true, kind: config.app.enabled ? 'script' : 'static' },
      commitPrefix: workspace?.git?.commitPrefix || workspace?.id || 'itera',
    },
    files,
    git: {
      info() {
        return client.gitInfo(runnerWorkspace);
      },
      snapshot() {
        return client.gitSnapshot(runnerWorkspace);
      },
      preflight(paths = []) {
        return client.gitPreflight(runnerWorkspace, paths);
      },
      commit(paths = [], message = '') {
        return client.gitCommit(runnerWorkspace, paths, message);
      },
      publish() {
        return client.gitPublish(runnerWorkspace);
      },
      listTracked() {
        return client.gitListTracked(runnerWorkspace);
      },
    },
    preview: {
      async readConfig() {
        const status = await client.safeAppStatus(runnerWorkspace, 'read-config');
        return status.config || { enabled: false };
      },
      start() {
        return client.appAction(runnerWorkspace, 'start');
      },
      async stop() {
        await client.appAction(runnerWorkspace, 'stop');
      },
      restart() {
        return client.appAction(runnerWorkspace, 'restart');
      },
      async status() {
        const state = await client.appAction(runnerWorkspace, 'status');
        return {
          state: state.state === 'running' ? 'ready' : state.state || 'stopped',
          url: state.config?.port ? `http://127.0.0.1:${state.config.port}${state.config.readyPath || '/'}` : null,
          logsTail: Array.isArray(state.logs) ? state.logs.map((line) => line.text || '').join('\n') : '',
          reason: state.lastError || null,
        };
      },
      async waitReady() {
        const state = await client.appAction(runnerWorkspace, 'status');
        return state.state === 'running';
      },
    },
    process: {
      exec(command, args = [], opts = {}) {
        return client.processExec(runnerWorkspace, command, args, opts);
      },
      async terminal() {
        throw new HttpError(501, 'Runner terminal streaming is not implemented yet.', undefined, 'RUNNER_TERMINAL_NOT_IMPLEMENTED');
      },
    },
    store,
  };
}

function createWebContainerRuntimeAdapter({ workspace, store } = {}) {
  if (!workspace) throw new HttpError(500, 'Workspace is required for WebContainerAdapter.', undefined, 'WORKSPACE_REQUIRED');
  if (!store) throw new HttpError(500, 'StorePort is required for WebContainerAdapter.', undefined, 'STORE_PORT_MISSING');
  const { workspaceId } = assertWebContainerRunner(workspace);
  const runtimeWorkspace = {
    ...workspace,
    id: workspaceId,
    workspaceId
  };
  const operations = createWebContainerOperationBroker({ store });
  const files = createWebContainerFilesPort({ workspace, store });

  function unsupported(capability) {
    throw new HttpError(
      501,
      `WebContainer workspace capability is not implemented yet: ${capability}.`,
      { workspaceId: workspace.id || workspace.workspaceId || null, capability },
      'WEBCONTAINER_CAPABILITY_UNSUPPORTED'
    );
  }

  return {
    capabilities: {
      runtime: 'webcontainer',
      git: 'unsupported',
      process: 'browser',
      persistence: 'gate-snapshot',
      preview: { enabled: true, kind: 'browser' },
      commitPrefix: workspace?.git?.commitPrefix || workspace?.workspaceId || workspace?.id || 'itera'
    },
    files,
    git: {
      info() {
        return unsupported('git.info');
      },
      snapshot() {
        return unsupported('git.snapshot');
      },
      preflight() {
        return {
          ok: false,
          skipped: true,
          reason: 'git-unavailable-or-not-a-repository',
          runtime: 'webcontainer'
        };
      },
      commit() {
        return {
          ok: false,
          skipped: true,
          reason: 'git-unavailable-or-not-a-repository',
          runtime: 'webcontainer'
        };
      },
      publish() {
        return {
          ok: false,
          skipped: true,
          reason: 'git-publish-unavailable',
          runtime: 'webcontainer'
        };
      },
      listTracked() {
        return unsupported('git.listTracked');
      }
    },
    process: {
      exec(command, args = [], opts = {}) {
        const requestId = String(opts.requestId || opts.executionId || '').trim();
        const executionId = String(opts.executionId || requestId).trim();
        if (!requestId || !executionId) {
          throw new HttpError(
            400,
            'WebContainer process.exec requires requestId and executionId.',
            undefined,
            'WEBCONTAINER_PROCESS_ID_REQUIRED'
          );
        }
        return operations.request(runtimeWorkspace, 'process.exec', {
          requestId,
          executionId,
          command: String(command || '').trim(),
          args: Array.isArray(args) ? args.map((value) => String(value)) : [],
          cwd: opts.cwd ? String(opts.cwd) : null,
          stdin: opts.stdin === undefined ? null : String(opts.stdin),
          timeoutMs: Math.max(1_000, Number(opts.timeoutMs || 120_000) || 120_000)
        }, {
          operationId: `process:${executionId}`,
          resumeOnly: opts.resumeOnly === true
        });
      },
      terminal() {
        return unsupported('process.terminal');
      }
    },
    store
  };
}

async function createWebContainerGateSnapshotFilesPort({ workspace, store } = {}) {
  const mode = String(workspace?.runner?.mode || '').trim().toLowerCase();
  if (mode !== 'webcontainer') return null;
  const sources = await readWebContainerRuntimeSources({ workspace, store });
  return createWebContainerSnapshotFilesPort({ workspace, sources });
}

function createWorkspaceRuntimeAdapter(options = {}) {
  const mode = String(options.workspace?.runner?.mode || '').trim().toLowerCase();
  if (mode === 'container') return createRunnerRuntimeAdapter(options);
  if (mode === 'webcontainer') return createWebContainerRuntimeAdapter(options);
  throw new HttpError(
    409,
    `Workspace ${options.workspace?.id || options.workspace?.workspaceId || '(unknown)'} has no supported runtime adapter.`,
    { workspaceId: options.workspace?.id || options.workspace?.workspaceId || null, mode: mode || null },
    'RUNTIME_TARGET_UNSUPPORTED'
  );
}

async function snapshotWebContainerSources(workspace = {}, filesPort = null) {
  assertWebContainerRunner(workspace);
  if (!filesPort || typeof filesPort.list !== 'function' || typeof filesPort.read !== 'function') {
    throw new HttpError(
      500,
      'WebContainer source snapshot requires the runtime FilesPort.',
      { workspaceId: workspace.id || workspace.workspaceId || null },
      'WEBCONTAINER_FILES_PORT_MISSING'
    );
  }
  const tree = await filesPort.list({
    depth: 6,
    maxLines: WEBCONTAINER_SOURCE_MAX_FILES,
    denied: Array.isArray(workspace.denied) ? workspace.denied : []
  });

  if (tree.unavailable) {
    throw new HttpError(
      502,
      `Could not read WebContainer workspace ${workspace.id || workspace.workspaceId || '(unknown)'}.`,
      { workspaceId: workspace.id || workspace.workspaceId || null },
      'WEBCONTAINER_SOURCE_UNAVAILABLE'
    );
  }
  if (tree.truncated) {
    throw new HttpError(
      413,
      `WebContainer workspace exceeds ${WEBCONTAINER_SOURCE_MAX_FILES} source entries.`,
      { workspaceId: workspace.id || workspace.workspaceId || null, maxFiles: WEBCONTAINER_SOURCE_MAX_FILES },
      'WEBCONTAINER_SOURCE_LIMIT'
    );
  }

  const paths = tree.entries
    .filter((entry) => entry.type === 'file')
    .map((entry) => entry.path)
    .filter((relativePath) => typeof workspace.isAllowedPath !== 'function' || workspace.isAllowedPath(relativePath))
    .sort();
  const sources = [];
  let totalBytes = 0;

  for (const relativePath of paths) {
    let file;
    try {
      file = await filesPort.read(relativePath);
    } catch (error) {
      if (error.code === 'BINARY_FILE') {
        throw new HttpError(
          422,
          `WebContainer source must be text: ${relativePath}.`,
          { workspaceId: workspace.id || workspace.workspaceId || null, path: relativePath },
          'WEBCONTAINER_BINARY_SOURCE_UNSUPPORTED'
        );
      }
      throw error;
    }
    if (!file.exists) continue;
    if (file.bytes > Number(workspace.maxFileBytes || 2 * 1024 * 1024)) {
      throw new HttpError(
        413,
        `WebContainer source exceeds workspace maxFileBytes: ${relativePath}.`,
        { workspaceId: workspace.id || workspace.workspaceId || null, path: relativePath, bytes: file.bytes },
        'WEBCONTAINER_SOURCE_FILE_TOO_LARGE'
      );
    }
    totalBytes += Number(file.bytes || 0);
    if (totalBytes > WEBCONTAINER_SOURCE_MAX_BYTES) {
      throw new HttpError(
        413,
        `WebContainer sources exceed ${WEBCONTAINER_SOURCE_MAX_BYTES} bytes.`,
        { workspaceId: workspace.id || workspace.workspaceId || null, maxBytes: WEBCONTAINER_SOURCE_MAX_BYTES },
        'WEBCONTAINER_SOURCE_BYTES_LIMIT'
      );
    }
    sources.push({ path: relativePath, content: file.content || '' });
  }

  return sources;
}

module.exports = {
  WEBCONTAINER_SOURCE_MAX_BYTES,
  WEBCONTAINER_SOURCE_MAX_FILES,
  assertContainerRunner,
  assertWebContainerRunner,
  createRunnerFilesPort,
  createWebContainerFilesPort,
  createWebContainerSnapshotFilesPort,
  createWebContainerGateSnapshotFilesPort,
  readWebContainerRuntimeSources,
  createWorkspaceFilesPort,
  createRunnerRuntimeAdapter,
  createWebContainerRuntimeAdapter,
  createWorkspaceRuntimeAdapter,
  snapshotWebContainerSources
};
