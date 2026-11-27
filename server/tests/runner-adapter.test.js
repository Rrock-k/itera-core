'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRunnerRuntimeAdapter } = require('../src/runner-adapter');

test('RunnerAdapter rejects non-container workspaces', () => {
  assert.throws(
    () => createRunnerRuntimeAdapter({ workspace: { id: 'demo', runner: { mode: 'shared' } }, store: {} }),
    (error) => error.code === 'RUNNER_REQUIRED'
  );
});

test('RunnerAdapter maps files and git calls through ProjectRunnerClient', async () => {
  const calls = [];
  const runnerClient = {
    fileRead: async (workspace, path) => {
      calls.push(['fileRead', workspace.id, path]);
      return { exists: true, content: 'ok\n', hash: 'h', bytes: 3, mode: 0o644 };
    },
    fileWrite: async (workspace, path, content) => {
      calls.push(['fileWrite', workspace.id, path, content]);
    },
    gitPreflight: async (workspace, paths) => {
      calls.push(['gitPreflight', workspace.id, paths.join(',')]);
      return { ok: true, paths };
    },
  };

  const adapter = createRunnerRuntimeAdapter({
    workspace: {
      id: 'demo',
      git: { commitPrefix: 'demo' },
      runner: { mode: 'container', http: { url: 'http://runner' } }
    },
    store: {},
    runnerClient
  });

  assert.equal(adapter.capabilities.runtime, 'container');
  assert.equal((await adapter.files.read('index.html')).content, 'ok\n');
  await adapter.files.write('index.html', 'next\n');
  assert.equal((await adapter.git.preflight(['index.html'])).ok, true);
  assert.deepEqual(calls, [
    ['fileRead', 'demo', 'index.html'],
    ['fileWrite', 'demo', 'index.html', 'next\n'],
    ['gitPreflight', 'demo', 'index.html'],
  ]);
});

test('RunnerAdapter prefers workspaceId for project-shaped workspace objects', async () => {
  const calls = [];
  const runnerClient = {
    fileRead: async (workspace, path) => {
      calls.push(['fileRead', workspace.id, workspace.workspaceId, path]);
      return { exists: true, content: 'ok\n', hash: 'h', bytes: 3, mode: 0o644 };
    },
  };

  const adapter = createRunnerRuntimeAdapter({
    workspace: {
      id: 'itera',
      workspaceId: 'demo',
      runner: {
        mode: 'container',
        container: { name: 'itera-project-demo', workdir: '/project' },
        http: { url: 'http://runner' }
      }
    },
    store: {},
    runnerClient
  });

  assert.equal(adapter.capabilities.runtime, 'container');
  await adapter.files.read('index.html');
  assert.deepEqual(calls, [
    ['fileRead', 'demo', 'demo', 'index.html'],
  ]);
});
