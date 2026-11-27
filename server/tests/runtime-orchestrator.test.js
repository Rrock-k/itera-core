'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RuntimeOrchestrator,
  runtimeTarget
} = require('../src/runtime-orchestrator');

function workspace(mode = 'container', options = {}) {
  return {
    id: options.id || 'demo',
    runner: {
      mode,
      http: { url: 'http://runner' },
      container: { name: 'itera-project-demo' },
      ...(options.app ? { app: options.app } : {})
    }
  };
}

function registry(items = {}) {
  return {
    get(id) {
      if (!items[id]) throw new Error(`Unknown workspace: ${id}`);
      return items[id];
    }
  };
}

test('runtime target is selected only from the workspace runner mode', () => {
  assert.equal(runtimeTarget(workspace('container')), 'container');
  assert.equal(runtimeTarget(workspace('webcontainer')), 'webcontainer');
  assert.throws(
    () => runtimeTarget(workspace('shared')),
    (error) => error.code === 'RUNTIME_TARGET_UNSUPPORTED'
  );
});

test('container runtime status normalizes runner health and static preview', async () => {
  const demo = workspace('container');
  const calls = [];
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ demo }),
    runnerClient: {
      async describeWorkspaceRunner(value) {
        calls.push(['status', value.id]);
        return {
          ok: true,
          health: { ok: true, reachable: true, status: 'running' },
          appStatus: null
        };
      }
    }
  });

  const state = await orchestrator.status('demo');
  assert.equal(state.schema, 'itera.runtime.v1');
  assert.equal(state.workspaceId, 'demo');
  assert.equal(state.target, 'container');
  assert.equal(state.action, 'status');
  assert.equal(state.state, 'ready');
  assert.equal(state.managed, false);
  assert.deepEqual(state.actions, ['ensure', 'status']);
  assert.equal(state.preview.kind, 'static');
  assert.equal(state.preview.ready, true);
  assert.deepEqual(calls, [['status', 'demo']]);
});

test('container ensure starts a configured app and returns one normalized state', async () => {
  const demo = workspace('container', {
    app: {
      enabled: true,
      script: '.itera/preview.sh',
      port: 5173,
      readyPath: '/'
    }
  });
  const calls = [];
  let running = false;
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ demo }),
    runnerClient: {
      async safeAppStatus(value, reason) {
        calls.push(['safeAppStatus', value.id, reason]);
        return { ok: true, state: running ? 'running' : 'stopped' };
      },
      async appAction(value, action) {
        calls.push(['appAction', value.id, action]);
        if (action === 'start') running = true;
        return { ok: true, state: running ? 'running' : 'stopped' };
      },
      async describeWorkspaceRunner(value) {
        calls.push(['describe', value.id]);
        return {
          ok: true,
          health: { ok: true, reachable: true, status: 'running' },
          appStatus: {
            ok: true,
            state: running ? 'running' : 'stopped',
            logs: [{ stream: 'stdout', text: 'ready' }]
          }
        };
      }
    }
  });

  const state = await orchestrator.ensure('demo');
  assert.equal(state.target, 'container');
  assert.equal(state.action, 'ensure');
  assert.equal(state.state, 'ready');
  assert.equal(state.managed, true);
  assert.equal(state.preview.kind, 'app');
  assert.equal(state.preview.ready, true);
  assert.deepEqual(state.logs, [{ stream: 'stdout', text: 'ready' }]);
  assert.deepEqual(calls, [
    ['safeAppStatus', 'demo', 'runtime-ensure'],
    ['appAction', 'demo', 'start'],
    ['describe', 'demo']
  ]);
});

test('static container preview rejects process lifecycle actions', async () => {
  const demo = workspace('container');
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ demo }),
    runnerClient: {
      async describeWorkspaceRunner() {
        return {
          ok: true,
          health: { ok: true, reachable: true, status: 'running' },
          appStatus: null
        };
      }
    }
  });

  await assert.rejects(
    () => orchestrator.start('demo'),
    (error) => error.code === 'RUNTIME_ACTION_UNSUPPORTED'
  );
  await assert.rejects(
    () => orchestrator.stop('demo'),
    (error) => error.code === 'RUNTIME_ACTION_UNSUPPORTED'
  );
  await assert.rejects(
    () => orchestrator.restart('demo'),
    (error) => error.code === 'RUNTIME_ACTION_UNSUPPORTED'
  );
});

test('WebContainer uses an injected driver instead of a container fallback', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const calls = [];
  const webContainerDriver = {
    target: 'webcontainer',
    async status(value) {
      calls.push(['status', value.id]);
      return {
        ok: true,
        schema: 'itera.runtime.v1',
        workspaceId: value.id,
        target: 'webcontainer',
        action: 'status',
        state: 'waiting_for_client',
        managed: true,
        actions: ['ensure', 'start', 'stop', 'restart', 'status'],
        preview: { kind: 'browser', ready: false, url: null },
        runner: null,
        logs: [],
        error: null
      };
    }
  };
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    webContainerDriver
  });

  const state = await orchestrator.status('browser');
  assert.equal(state.target, 'webcontainer');
  assert.equal(state.state, 'waiting_for_client');
  assert.deepEqual(calls, [['status', 'browser']]);
});

test('Gate-owned WebContainer driver persists desired state and exposes one generation command', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const records = new Map();
  const store = {
    async listRecords(workspaceId, kind) {
      assert.equal(workspaceId, 'browser');
      if (kind === 'runtime_operation') return [];
      assert.equal(kind, 'runtime');
      return records.has(workspaceId) ? [records.get(workspaceId)] : [];
    },
    async patchRecords(workspaceId, kind, patch) {
      assert.equal(kind, 'runtime');
      const record = patch.upsert[0];
      records.set(workspaceId, record);
      return [record];
    }
  };
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  const initial = await orchestrator.status('browser');
  assert.equal(initial.target, 'webcontainer');
  assert.equal(initial.state, 'stopped');
  assert.equal(initial.generation, 0);

  const ensured = await orchestrator.ensure('browser');
  assert.equal(ensured.state, 'waiting_for_client');
  assert.equal(ensured.desired, 'ready');
  assert.equal(ensured.generation, 1);

  const claim = await orchestrator.claim('browser', 'extension-next:test');
  assert.equal(claim.command.action, 'start');
  assert.equal(claim.command.generation, 1);
  assert.equal(claim.command.id, 'runtime-command:browser:1');
  assert.equal(claim.sourceRevision, 0);
  assert.deepEqual(claim.sources, []);

  const reported = await orchestrator.report('browser', {
    clientId: 'extension-next:test',
    generation: 1,
    commandId: claim.command.id,
    state: 'ready',
    previewUrl: 'https://preview.example.test/',
    logs: [{ stream: 'stdout', text: 'ready' }]
  });
  assert.equal(reported.state, 'ready');
  assert.equal(reported.preview.ready, true);
  assert.equal(reported.preview.url, 'https://preview.example.test/');
  assert.deepEqual(reported.logs, [{ at: null, stream: 'stdout', text: 'ready' }]);

  const settledClaim = await orchestrator.claim('browser', 'extension-next:test');
  assert.equal(settledClaim.command, null);
  assert.equal(settledClaim.runtime.state, 'ready');
});

test('WebContainer claim derives the preview command from .itera/preview.json', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const previewJson = JSON.stringify({
    enabled: true,
    script: 'sh .itera/preview.sh',
    port: 4173,
    readyPath: '/'
  });
  let record = {
    id: 'runtime',
    sources: [{ path: '.itera/preview.json', content: previewJson }]
  };
  const store = {
    async listRecords() {
      return record ? [record] : [];
    },
    async patchRecords(_workspaceId, _kind, patch) {
      record = patch.upsert[0];
      return [record];
    }
  };
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  const claim = await orchestrator.claim('browser', 'client-a');
  assert.equal(claim.runtimeConfig.startCommand, 'sh .itera/preview.sh');
  assert.equal(claim.runtimeConfig.previewPort, 4173);
  assert.equal(claim.runtimeConfig.readyPath, '/');
  assert.equal(claim.runtimeConfig.enabled, true);
  assert.equal(claim.runtimeConfig.reason, null);
});

test('WebContainer claim reports no runnable preview when .itera/preview.json is absent', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  let record = null;
  const store = {
    async listRecords() {
      return record ? [record] : [];
    },
    async patchRecords(_workspaceId, _kind, patch) {
      record = patch.upsert[0];
      return [record];
    }
  };
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  const claim = await orchestrator.claim('browser', 'client-a');
  assert.equal(claim.runtimeConfig.startCommand, null);
  assert.equal(claim.runtimeConfig.enabled, false);
  assert.equal(claim.runtimeConfig.reason, 'missing');
});

test('WebContainer driver rejects stale reports and restart always creates a new generation', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  let record = null;
  const store = {
    async listRecords() {
      return record ? [record] : [];
    },
    async patchRecords(_workspaceId, _kind, patch) {
      record = patch.upsert[0];
      return [record];
    }
  };
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  await orchestrator.ensure('browser');
  const first = await orchestrator.claim('browser', 'client-a');
  await orchestrator.restart('browser');
  const second = await orchestrator.claim('browser', 'client-a');
  assert.equal(second.command.generation, 2);
  assert.notEqual(second.command.id, first.command.id);
  assert.equal(first.sourceRevision, 0);
  assert.equal(second.sourceRevision, 0);
  assert.deepEqual(second.sources, []);

  await assert.rejects(
    () => orchestrator.report('browser', {
      clientId: 'client-a',
      generation: 1,
      commandId: first.command.id,
      state: 'ready'
    }),
    (error) => error.code === 'RUNTIME_REPORT_STALE'
  );

  await assert.rejects(
    () => orchestrator.report('browser', {
      clientId: 'client-a',
      generation: 2,
      commandId: first.command.id,
      state: 'ready'
    }),
    (error) => error.code === 'RUNTIME_REPORT_COMMAND_MISMATCH'
  );
});

test('successful WebContainer writes and deletes update the Gate-owned source snapshot', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const kinds = new Map();

  function records(kind) {
    const value = kinds.get(kind);
    return value ? [...value.values()] : [];
  }

  const store = {
    async listRecords(workspaceId, kind) {
      assert.equal(workspaceId, 'browser');
      return records(kind);
    },
    async patchRecords(workspaceId, kind, patch = {}) {
      assert.equal(workspaceId, 'browser');
      const current = kinds.get(kind) || new Map();
      for (const id of patch.removeIds || []) current.delete(id);
      for (const item of patch.upsert || []) current.set(item.id, { ...item });
      kinds.set(kind, current);
      return [...current.values()];
    },
    async claimRecord(workspaceId, kind, id, options = {}) {
      assert.equal(workspaceId, 'browser');
      const current = kinds.get(kind) || new Map();
      const existing = current.get(id);
      if (!existing || existing[options.expectedField] !== options.expectedValue) return null;
      const next = { ...existing, ...options.record, id, workspaceId, kind };
      current.set(id, next);
      kinds.set(kind, current);
      return next;
    }
  };

  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  async function claimOperation() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const claim = await orchestrator.claim('browser', 'client-a');
      if (claim.operation) return claim.operation;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('WebContainer operation was not claimable.');
  }

  const writePending = orchestrator.operation('browser', 'files.write', {
    path: 'README.md',
    content: '# Browser workspace\n'
  });
  const write = await claimOperation();
  assert.equal(write.type, 'files.write');
  await orchestrator.reportOperation('browser', {
    operationId: write.id,
    clientId: 'client-a',
    result: { path: 'README.md', written: true, bytes: 20 }
  });
  await writePending;

  let claim = await orchestrator.claim('browser', 'client-a');
  assert.equal(claim.sourceRevision, 1);
  assert.deepEqual(claim.sources, [
    { path: 'README.md', content: '# Browser workspace\n' }
  ]);

  const deletePending = orchestrator.operation('browser', 'files.delete', {
    path: 'README.md'
  });
  const remove = await claimOperation();
  assert.equal(remove.type, 'files.delete');
  await orchestrator.reportOperation('browser', {
    operationId: remove.id,
    clientId: 'client-a',
    result: { path: 'README.md', deleted: true }
  });
  await deletePending;

  claim = await orchestrator.claim('browser', 'client-a');
  assert.equal(claim.sourceRevision, 2);
  assert.deepEqual(claim.sources, []);
});

test('concurrent WebContainer writes preserve every file in one serialized Gate snapshot', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const kinds = new Map();

  function records(kind) {
    const value = kinds.get(kind);
    return value ? [...value.values()] : [];
  }

  const store = {
    async listRecords(workspaceId, kind) {
      assert.equal(workspaceId, 'browser');
      return records(kind);
    },
    async patchRecords(workspaceId, kind, patch = {}) {
      assert.equal(workspaceId, 'browser');
      const current = kinds.get(kind) || new Map();
      for (const id of patch.removeIds || []) current.delete(id);
      for (const item of patch.upsert || []) current.set(item.id, { ...item });
      kinds.set(kind, current);
      if (kind === 'runtime') await new Promise((resolve) => setTimeout(resolve, 10));
      return [...current.values()];
    },
    async claimRecord(workspaceId, kind, id, options = {}) {
      assert.equal(workspaceId, 'browser');
      const current = kinds.get(kind) || new Map();
      const existing = current.get(id);
      if (!existing || existing[options.expectedField] !== options.expectedValue) return null;
      const next = { ...existing, ...options.record, id, workspaceId, kind };
      current.set(id, next);
      kinds.set(kind, current);
      return next;
    }
  };

  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {},
    store
  });

  const firstPending = orchestrator.operation('browser', 'files.write', {
    path: 'alpha.txt',
    content: 'alpha\n'
  });
  const secondPending = orchestrator.operation('browser', 'files.write', {
    path: 'beta.txt',
    content: 'beta\n'
  });

  async function claimOperation(clientId) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const claim = await orchestrator.claim('browser', clientId);
      if (claim.operation) return claim.operation;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('WebContainer operation was not claimable.');
  }

  const first = await claimOperation('client-a');
  const second = await claimOperation('client-b');
  assert.notEqual(first.id, second.id);

  await Promise.all([
    orchestrator.reportOperation('browser', {
      operationId: first.id,
      clientId: first.claimedBy,
      result: { path: first.request.path, written: true }
    }),
    orchestrator.reportOperation('browser', {
      operationId: second.id,
      clientId: second.claimedBy,
      result: { path: second.request.path, written: true }
    })
  ]);
  await Promise.all([firstPending, secondPending]);

  const claim = await orchestrator.claim('browser', 'client-a');
  assert.equal(claim.sourceRevision, 2);
  assert.deepEqual(claim.sources, [
    { path: 'alpha.txt', content: 'alpha\n' },
    { path: 'beta.txt', content: 'beta\n' }
  ]);
});

test('missing WebContainer driver fails loudly and unsupported actions are rejected', async () => {
  const browser = workspace('webcontainer', { id: 'browser' });
  const orchestrator = new RuntimeOrchestrator({
    workspaceRegistry: registry({ browser }),
    runnerClient: {}
  });

  await assert.rejects(
    () => orchestrator.status('browser'),
    (error) => error.code === 'RUNTIME_DRIVER_UNAVAILABLE'
  );
  await assert.rejects(
    () => orchestrator.execute('browser', 'destroy'),
    (error) => error.code === 'RUNTIME_ACTION_UNSUPPORTED'
  );
});
