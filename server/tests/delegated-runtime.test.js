'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceRegistry, normalizeRunnerConfig } = require('../src/workspace-registry');
const { RuntimeOrchestrator, runtimeTarget } = require('../src/runtime-orchestrator');
const { createWorkspaceFilesPort, createWorkspaceRuntimeAdapter } = require('../src/runner-adapter');
const { REQUESTED_TIMEOUT_REASON, createDelegatedRuntimeDriver } = require('../src/delegated-runtime-driver');
const { writeJsonAtomic } = require('../src/util');

function delegatedWorkspace(id = 'demo') {
  return {
    id,
    runner: {
      mode: 'container',
      app: { enabled: false },
      preview: {
        owner: 'arena',
        arenaProjectId: 'arena-demo',
        previewUrl: 'https://preview.example.test/'
      }
    }
  };
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (body instanceof Error) throw body;
      return body;
    }
  };
}

function scriptedDriver(script, options = {}) {
  const calls = [];
  let nowMs = 0;
  const queue = [...script];
  const driver = createDelegatedRuntimeDriver({
    env: {
      ITERA_ARENA_GOVERNANCE_URL: 'https://arena.example.test/',
      ITERA_ARENA_PREVIEW_REFRESH_TOKEN: 'secret-token'
    },
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${url}`);
      return next;
    },
    sleepImpl: async (ms) => { nowMs += ms; },
    now: () => nowMs,
    pollIntervalMs: options.pollIntervalMs || 1,
    refreshTimeoutMs: options.refreshTimeoutMs || 3,
    requestTimeoutMs: 100
  });
  return { driver, calls, remaining: () => queue.length };
}

async function registryFixture({ runner, env, previewFile } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-delegated-'));
  const root = path.join(dir, 'root');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(path.join(root, '.itera'), { recursive: true });
  if (previewFile) {
    await writeJsonAtomic(path.join(root, '.itera', 'preview.json'), previewFile);
  }
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [{
      id: 'demo',
      root: '.',
      allowed: ['**/*'],
      runner
    }]
  });
  return new WorkspaceRegistry(configPath, { env: env || {} }).load();
}

test('untrusted workspace config cannot self-declare Arena preview ownership', () => {
  assert.throws(
    () => normalizeRunnerConfig({ mode: 'container', preview: { owner: 'arena' } }, 'demo', '.', 'workspaces.json'),
    (error) => error.code === 'WORKSPACE_RUNNER_DELEGATED_UNTRUSTED'
  );
  assert.throws(
    () => normalizeRunnerConfig({ mode: 'delegated' }, 'demo', '.', 'workspaces.json'),
    (error) => error.code === 'WORKSPACE_RUNNER_DELEGATED_UNTRUSTED'
  );
});

test('trusted env binding preserves transport and overrides preview ownership', async () => {
  const registry = await registryFixture({
    runner: {
      mode: 'container',
      app: { enabled: true },
      container: {
        name: 'trusted-transport',
        workdir: '/project'
      }
    },
    previewFile: {
      preview: {
        owner: 'arena',
        arenaProjectId: 'preview-file-project',
        previewUrl: 'https://preview-file.example.test/'
      },
      enabled: true
    },
    env: {
      ITERA_DELEGATED_WORKSPACES_JSON: JSON.stringify({
        demo: {
          arenaProjectId: 'trusted-arena-project',
          previewUrl: 'https://trusted-preview.example.test/'
        }
      })
    }
  });

  const runner = registry.get('demo').runner;
  assert.equal(runner.mode, 'container');
  assert.equal(runner.container.name, 'trusted-transport');
  assert.equal(runner.app.enabled, false);
  assert.deepEqual(runner.preview, {
    owner: 'arena',
    arenaProjectId: 'trusted-arena-project',
    previewUrl: 'https://trusted-preview.example.test/'
  });
});

test('preview file cannot opt an unbound workspace into Arena preview ownership', async () => {
  const registry = await registryFixture({
    runner: { mode: 'container' },
    previewFile: {
      preview: {
        owner: 'arena',
        arenaProjectId: 'forged',
        previewUrl: 'https://forged.example.test/'
      }
    }
  });
  assert.equal(registry.get('demo').runner.mode, 'container');
  assert.equal(registry.get('demo').runner.preview, undefined);
});

test('Arena preview ownership keeps container files and engine runtime adapters', async () => {
  const registry = await registryFixture({
    runner: {
      mode: 'container',
      app: { enabled: true },
      container: {
        name: 'transport-demo',
        workdir: '/project'
      }
    },
    env: {
      ITERA_DELEGATED_WORKSPACES_JSON: JSON.stringify({
        demo: {
          arenaProjectId: 'arena-demo',
          previewUrl: 'https://preview.example.test/'
        }
      })
    }
  });
  const workspace = registry.get('demo');
  const runnerClient = {};

  assert.equal(workspace.runner.mode, 'container');
  assert.equal(workspace.runner.app.enabled, false);
  assert.equal(runtimeTarget(workspace), 'delegated');

  const filesPort = createWorkspaceFilesPort({ workspace, runnerClient });
  assert.equal(typeof filesPort.read, 'function');
  assert.equal(typeof filesPort.write, 'function');
  assert.equal(typeof filesPort.delete, 'function');

  const runtimeAdapter = createWorkspaceRuntimeAdapter({ workspace, store: {}, runnerClient });
  assert.equal(runtimeAdapter.capabilities.runtime, 'container');
  assert.equal(typeof runtimeAdapter.files.read, 'function');
  assert.equal(typeof runtimeAdapter.files.write, 'function');

  const calls = [];
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: { get: () => workspace },
    runnerClient,
    delegatedDriver: {
      target: 'delegated',
      async status(value) {
        calls.push(value.id);
        return { target: 'delegated', state: 'ready', preview: { ready: true } };
      }
    }
  });

  assert.equal((await orchestrator.status('demo')).target, 'delegated');
  assert.deepEqual(calls, ['demo']);
  await assert.rejects(() => orchestrator.start('demo'), (error) => error.code === 'RUNTIME_ACTION_NOT_IMPLEMENTED');
  await assert.rejects(() => orchestrator.stop('demo'), (error) => error.code === 'RUNTIME_ACTION_NOT_IMPLEMENTED');
});

test('restart becomes ready only after generation changes and sends one POST', async () => {
  const { driver, calls, remaining } = scriptedDriver([
    response(200, { generation: 'g1' }),
    response(200, { success: true }),
    response(200, { generation: 'g1' }),
    response(200, { generation: 'g2' })
  ]);

  const result = await driver.restart(delegatedWorkspace());
  assert.equal(result.state, 'ready');
  assert.equal(result.preview.ready, true);
  assert.equal(result.preview.url, 'https://preview.example.test/');
  assert.equal(result.generation, 'g2');
  const generationCalls = calls.filter((call) => call.init.method === 'GET');
  assert.equal(generationCalls.length, 3);
  assert.ok(generationCalls.every((call) => call.url === 'https://arena.example.test/api/admin/ctl/projects/arena-demo/preview-status'));
  assert.ok(generationCalls.every((call) => call.init.headers.Accept === 'application/json'));
  assert.ok(generationCalls.every((call) => call.init.headers['x-arena-preview-refresh-token'] === 'secret-token'));
  assert.ok(generationCalls.every((call) => !call.url.startsWith('https://preview.example.test/')));
  const refreshCall = calls.find((call) => call.init.method === 'POST');
  assert.equal(refreshCall.url, 'https://arena.example.test/api/admin/ctl/projects/arena-demo/preview-refresh');
  assert.equal(refreshCall.init.body, '{}');
  assert.equal(refreshCall.init.headers['x-arena-preview-refresh-token'], 'secret-token');
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 1);
  assert.equal(remaining(), 0);
});

test('HTTP 200 success false fails without polling or repeated POST', async () => {
  const { driver, calls, remaining } = scriptedDriver([
    response(200, { generation: 7 }),
    response(200, { success: false })
  ]);

  const result = await driver.restart(delegatedWorkspace());
  assert.equal(result.state, 'failed');
  assert.equal(result.preview.ready, false);
  assert.match(result.error, /did not confirm success/);
  assert.equal(calls.length, 2);
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 1);
  assert.equal(remaining(), 0);
});

test('unchanged generation times out as requested, never ready', async () => {
  const { driver, calls } = scriptedDriver([
    response(200, { generation: 3 }),
    response(200, { success: true }),
    response(200, { generation: 3 }),
    response(200, { generation: 3 }),
    response(200, { generation: 3 })
  ], { refreshTimeoutMs: 3 });

  const result = await driver.afterApply(delegatedWorkspace());
  assert.equal(result.state, 'requested');
  assert.equal(result.ok, true);
  assert.equal(result.preview.ready, false);
  assert.equal(result.preview.url, null);
  assert.equal(result.error, REQUESTED_TIMEOUT_REASON);
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('HTTP 403 refresh is an error and is not polled', async () => {
  const { driver, calls } = scriptedDriver([
    response(200, { generation: 'old' }),
    response(403, new Error('body is not JSON'))
  ]);

  const result = await driver.restart(delegatedWorkspace());
  assert.equal(result.state, 'failed');
  assert.match(result.error, /HTTP 403/);
  assert.equal(calls.length, 2);
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('baseline failure prevents POST', async () => {
  const { driver, calls } = scriptedDriver([
    response(503, { error: 'unavailable' })
  ]);

  const result = await driver.afterApply(delegatedWorkspace());
  assert.equal(result.state, 'failed');
  assert.match(result.error, /HTTP 503/);
  assert.equal(calls.length, 1);
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 0);
});

test('polling network failures are tolerated until a new generation is observed', async () => {
  const { driver, calls } = scriptedDriver([
    response(200, { generation: 'old' }),
    response(200, { success: true }),
    new Error('temporary network error'),
    response(200, { generation: 'new' })
  ]);

  const result = await driver.afterApply(delegatedWorkspace());
  assert.equal(result.state, 'ready');
  assert.equal(result.generation, 'new');
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 1);
});

test('each afterApply and explicit restart sends exactly one refresh POST', async () => {
  const { driver, calls } = scriptedDriver([
    response(200, { generation: 1 }),
    response(200, { success: true }),
    response(200, { generation: 2 }),
    response(200, { generation: 2 }),
    response(200, { success: true }),
    response(200, { generation: 3 })
  ]);

  assert.equal((await driver.afterApply(delegatedWorkspace())).state, 'ready');
  assert.equal((await driver.restart(delegatedWorkspace())).state, 'ready');
  assert.equal(calls.filter((call) => call.init.method === 'POST').length, 2);
});
