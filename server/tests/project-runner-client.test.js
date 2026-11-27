'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ProjectRunnerClient,
  runnerHealthUrl,
  workspaceRunnerConfig,
} = require('../src/project-runner-client');

test('legacy shared runner metadata is reported unavailable without an HTTP runner', async () => {
  const client = new ProjectRunnerClient({
    fetchImpl: async () => {
      throw new Error('fetch should not be called without a runner URL');
    }
  });

  const state = await client.describeWorkspaceRunner({
    id: 'itera-core',
    label: 'Itera Core',
    runner: { mode: 'shared' }
  });

  assert.equal(state.ok, false);
  assert.equal(state.mode, 'shared');
  assert.equal(state.health.status, 'missing-url');
  assert.equal(state.health.reason, 'runner-url-missing');
  assert.equal(state.http.url, '');
});

test('container runner derives service health URL from container name', () => {
  const config = workspaceRunnerConfig({
    id: 'demo',
    label: 'Demo',
    runner: {
      mode: 'container',
      container: {
        name: 'itera-project-demo',
        image: 'itera-project-runner:latest',
        workdir: '/project'
      }
    }
  });

  assert.equal(config.mode, 'container');
  assert.equal(config.container.name, 'itera-project-demo');
  assert.equal(config.http.url, 'http://itera-project-demo:17374');
  assert.equal(runnerHealthUrl(config), 'http://itera-project-demo:17374/api/runner/health');
});

test('runner client reads remote health through injected fetch', async () => {
  const calls = [];
  const client = new ProjectRunnerClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          name: 'itera-project-runner',
          workspaceId: 'demo'
        })
      };
    }
  });

  const state = await client.describeWorkspaceRunner({
    id: 'demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  });

  assert.equal(state.ok, true);
  assert.equal(state.health.status, 'running');
  assert.equal(state.health.runner.workspaceId, 'demo');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://itera-project-demo:17374/api/runner/health');
});

test('runner client reports unreachable remote runner without throwing', async () => {
  const client = new ProjectRunnerClient({
    fetchImpl: async () => {
      throw new Error('connection refused');
    }
  });

  const state = await client.describeWorkspaceRunner({
    id: 'demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  });

  assert.equal(state.ok, false);
  assert.equal(state.health.status, 'unreachable');
  assert.match(state.health.error, /connection refused/);
});

test('runner client posts file RPCs to the container runner', async () => {
  const calls = [];
  const client = new ProjectRunnerClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          file: { exists: true, content: 'hello\n', hash: 'abc', bytes: 6, mode: 0o644 }
        })
      };
    }
  });

  const file = await client.fileRead({
    id: 'demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  }, 'index.html');

  assert.equal(file.content, 'hello\n');
  assert.equal(calls[0].url, 'http://itera-project-demo:17374/api/runner/files/read');
  assert.equal(JSON.parse(calls[0].options.body).path, 'index.html');
});

test('runner client lists files through the container runner', async () => {
  const calls = [];
  const client = new ProjectRunnerClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          tree: {
            text: 'index.html',
            entries: [{ path: 'index.html', type: 'file' }],
            empty: false,
            unavailable: false,
            depth: 2,
          }
        })
      };
    }
  });

  const tree = await client.fileList({
    id: 'demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  }, { depth: 2, denied: ['node_modules/**'] });

  assert.equal(tree.text, 'index.html');
  assert.equal(calls[0].url, 'http://itera-project-demo:17374/api/runner/files/list');
  assert.deepEqual(JSON.parse(calls[0].options.body).denied, ['node_modules/**']);
});

test('runner client posts snapshot requests to the container runner', async () => {
  const calls = [];
  const client = new ProjectRunnerClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: { schema: 'itera.snapshot.v1', source: 'filesystem-gitignore-fallback' },
          files: [{ path: 'index.html', ok: true }],
          attachments: [],
        })
      };
    }
  });

  const snapshot = await client.fetchSnapshot({
    id: 'demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  }, { projectId: 'itera', include: ['snapshot'] });

  assert.equal(snapshot.routedViaRunner, true);
  assert.equal(snapshot.runnerRoute.url, 'http://itera-project-demo:17374/api/runner/snapshot');
  assert.equal(calls[0].url, 'http://itera-project-demo:17374/api/runner/snapshot');
  assert.equal(JSON.parse(calls[0].options.body).projectId, 'itera');
});

function staleRunnerFixture(options = {}) {
  const calls = [];
  const events = [];
  const workspace = {
    id: 'demo',
    label: 'Demo',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo' }
    }
  };
  const client = new ProjectRunnerClient({
    store: { async emit(type, payload) { events.push({ type, payload }); } },
    codeHashImpl: () => options.expectedHash ?? 'hash-on-disk',
    fetchImpl: async (url, requestOptions) => {
      calls.push({ url, options: requestOptions });
      if (url.endsWith('/api/runner/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            runnerId: 'demo',
            codeHash: options.reportedHash ?? 'hash-in-process'
          })
        };
      }
      if (options.restartFails === true) throw new Error('runner refused restart');
      return { ok: true, status: 200, json: async () => ({ ok: true, restart: { pending: true } }) };
    }
  });
  return { client, workspace, calls, events };
}

function restartCalls(calls) {
  return calls.filter((call) => call.url.endsWith('/api/runner/lifecycle/restart'));
}

test('Gate restarts a runner whose loaded code no longer matches the code on disk', async () => {
  const { client, workspace, calls, events } = staleRunnerFixture();

  const described = await client.describeWorkspaceRunner(workspace);

  assert.equal(described.codeStale.stale, true);
  assert.equal(described.codeStale.restartRequested, true);
  assert.equal(described.codeStale.workspaceId, 'demo');
  assert.equal(restartCalls(calls).length, 1);
  assert.equal(
    JSON.parse(restartCalls(calls)[0].options.body).reason,
    'runner-code-stale'
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'runner.code.stale');
  assert.equal(events[0].payload.workspaceId, 'demo');
  assert.equal(events[0].payload.reportedCodeHash, 'hash-in-process');
  assert.equal(events[0].payload.expectedCodeHash, 'hash-on-disk');
  assert.equal(events[0].payload.restartRequested, true);
});

test('Gate leaves a runner alone when its loaded code matches the code on disk', async () => {
  const { client, workspace, calls, events } = staleRunnerFixture({
    reportedHash: 'same-hash',
    expectedHash: 'same-hash'
  });

  const described = await client.describeWorkspaceRunner(workspace);

  assert.equal(described.codeStale, null);
  assert.equal(restartCalls(calls).length, 0);
  assert.deepEqual(events, []);
});

test('Gate requests one restart per stale runner until the cooldown expires', async () => {
  const { client, workspace, calls, events } = staleRunnerFixture();
  // The runner keeps reporting the stale hash until it finishes its jobs and
  // exits, so every poll in that window would otherwise request a restart.
  const health = { ok: true, runner: { runnerId: 'demo', codeHash: 'hash-in-process' } };

  const first = await client.ensureRunnerCodeCurrent(workspace, health, 1_000);
  const duringCooldown = await client.ensureRunnerCodeCurrent(workspace, health, 1_000 + 60_000);
  const afterCooldown = await client.ensureRunnerCodeCurrent(
    workspace,
    health,
    1_000 + client.staleRestartCooldownMs + 1
  );

  assert.equal(first.restartRequested, true);
  assert.equal(duringCooldown.restartRequested, false);
  assert.equal(duringCooldown.reason, 'cooldown');
  assert.equal(afterCooldown.restartRequested, true);

  assert.equal(restartCalls(calls).length, 2);
  assert.equal(events.length, 2);
});

test('a failed restart request is recorded and never breaks the health read', async () => {
  const { client, workspace, events } = staleRunnerFixture({ restartFails: true });

  const described = await client.describeWorkspaceRunner(workspace);

  assert.equal(described.ok, true);
  assert.equal(described.codeStale.stale, true);
  assert.equal(described.codeStale.restartRequested, false);
  assert.match(described.codeStale.error, /restart/i);
  assert.equal(events[0].payload.restartRequested, false);
});

test('a runner that reports no codeHash is left alone', async () => {
  const { client, workspace, calls, events } = staleRunnerFixture({ reportedHash: '' });

  const described = await client.describeWorkspaceRunner(workspace);

  assert.equal(described.codeStale, null);
  assert.equal(restartCalls(calls).length, 0);
  assert.deepEqual(events, []);
});

test('the runner reports the same code hash the Gate computes from disk', async () => {
  const { runnerCodeHash, RUNNER_CODE_FILES } = require('../src/util');
  const { createRunnerHealthPayload } = require('../src/project-runner');

  const payload = await createRunnerHealthPayload();

  assert.equal(typeof payload.codeHash, 'string');
  assert.match(payload.codeHash, /^[0-9a-f]{64}$/);
  assert.equal(payload.codeHash, runnerCodeHash());
  assert.ok(RUNNER_CODE_FILES.includes('project-runner.js'));
});
