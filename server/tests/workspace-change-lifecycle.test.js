'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { finalizeWorkspaceCommandLifecycle, withWorkspaceCommandLock } = require('../src/server');

function snapshot({ head = 'h1', fingerprint = 'clean', dirty = false, entries = {}, paths = Object.keys(entries) } = {}) {
  return { ok: true, head, branch: 'task', fingerprint, dirty, entries, paths };
}

function runtime({ owner = null, preview } = {}) {
  return {
    workspaceRegistry: {
      get() {
        return {
          id: 'demo',
          runner: { mode: 'container', ...(owner ? { preview: { owner } } : {}) }
        };
      }
    },
    runtimeOrchestrator: {
      afterApply: preview || (async () => ({ state: 'ready' }))
    }
  };
}

const route = { workspaceId: 'demo' };

test('workspace change refreshes preview without commit or publish', async () => {
  const calls = [];
  const git = {
    async snapshot() {
      calls.push('snapshot');
      return snapshot({ fingerprint: 'dirty', dirty: true, entries: { 'src/a.js': 'v1' } });
    },
    async preflight() { throw new Error('must not preflight'); },
    async commit() { throw new Error('must not commit'); },
    async publish() { throw new Error('must not publish'); }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ preview: async () => { calls.push('preview'); return { state: 'ready' }; } }),
    route,
    { adapter: { git }, before: snapshot() }
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.paths, ['src/a.js']);
  assert.deepEqual(calls, ['snapshot', 'preview']);
});

test('unchanged workspace performs no preview refresh', async () => {
  let previewCount = 0;
  const before = snapshot({ fingerprint: 'same' });
  const git = {
    async snapshot() { return snapshot({ fingerprint: 'same' }); },
    async preflight() { throw new Error('must not preflight'); },
    async commit() { throw new Error('must not commit'); },
    async publish() { throw new Error('must not publish'); }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ preview: async () => { previewCount += 1; } }),
    route,
    { adapter: { git }, before }
  );

  assert.equal(result.changed, false);
  assert.equal(previewCount, 0);
});

test('command may modify a path that was already dirty', async () => {
  let previewCount = 0;
  const before = snapshot({ fingerprint: 'before', dirty: true, entries: { 'src/a.js': 'old' } });
  const git = {
    async snapshot() {
      return snapshot({ fingerprint: 'after', dirty: true, entries: { 'src/a.js': 'new' } });
    }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ preview: async () => { previewCount += 1; return { state: 'ready' }; } }),
    route,
    { adapter: { git }, before }
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.paths, ['src/a.js']);
  assert.equal(previewCount, 1);
});

test('HEAD and worktree movement refresh local preview without Git mutation', async () => {
  const calls = [];
  const git = {
    async snapshot() {
      calls.push('snapshot');
      return snapshot({ head: 'h2', fingerprint: 'after', dirty: true, entries: { 'src/a.js': 'new' } });
    },
    async commit() { throw new Error('must not commit'); },
    async publish() { throw new Error('must not publish'); }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ preview: async () => { calls.push('preview'); return { state: 'ready' }; } }),
    route,
    { adapter: { git }, before: snapshot() }
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.paths, ['src/a.js']);
  assert.deepEqual(calls, ['snapshot', 'preview']);
});

test('Arena-owned clean HEAD shift remains external', async () => {
  let previewCount = 0;
  const git = {
    async snapshot() { return snapshot({ head: 'h2', fingerprint: 'after' }); },
    async publish() { throw new Error('must not publish'); }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ owner: 'arena', preview: async () => { previewCount += 1; } }),
    route,
    { adapter: { git }, before: snapshot() }
  );

  assert.equal(result.reason, 'arena-owned-head-shift');
  assert.equal(previewCount, 0);
});

test('normal clean HEAD shift refreshes local preview without publish', async () => {
  const calls = [];
  const git = {
    async snapshot() { calls.push('snapshot'); return snapshot({ head: 'h2', fingerprint: 'after' }); },
    async commit() { throw new Error('must not commit'); },
    async publish() { throw new Error('must not publish'); }
  };

  const result = await finalizeWorkspaceCommandLifecycle(
    runtime({ preview: async () => { calls.push('preview'); return { state: 'ready' }; } }),
    route,
    { adapter: { git }, before: snapshot() }
  );

  assert.equal(result.changed, true);
  assert.deepEqual(calls, ['snapshot', 'preview']);
});

test('same workspace command windows are serialized', async () => {
  const rt = {};
  const calls = [];
  let releaseFirst;
  const blocked = new Promise((resolve) => { releaseFirst = resolve; });

  const first = withWorkspaceCommandLock(rt, 'demo', async () => {
    calls.push('first:start');
    await blocked;
    calls.push('first:end');
  });
  await new Promise((resolve) => setImmediate(resolve));

  const second = withWorkspaceCommandLock(rt, 'demo', async () => {
    calls.push('second:start');
    calls.push('second:end');
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, ['first:start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ['first:start', 'first:end', 'second:start', 'second:end']);
  assert.equal(rt.workspaceCommandLocks.size, 0);
});

test('server has one preview trigger and wraps the full command window', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.equal((source.match(/runtimeOrchestrator\.afterApply\(/g) || []).length, 1);
  assert.match(source, /return withWorkspaceCommandLock\([\s\S]*processV2QueuedCommandUnlocked\(runtime, route, record\)/);
});
