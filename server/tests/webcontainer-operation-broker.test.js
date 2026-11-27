'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OPERATION_KIND,
  createWebContainerOperationBroker
} = require('../src/webcontainer-operation-broker');

function workspace() {
  return { id: 'browser', runner: { mode: 'webcontainer' } };
}

function memoryStore() {
  const kinds = new Map();

  function key(workspaceId, kind) {
    return `${workspaceId}:${kind}`;
  }

  function records(workspaceId, kind) {
    const value = kinds.get(key(workspaceId, kind));
    return value ? [...value.values()] : [];
  }

  return {
    records,

    async listRecords(workspaceId, kind) {
      return records(workspaceId, kind);
    },

    async patchRecords(workspaceId, kind, patch = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      for (const id of patch.removeIds || []) current.delete(id);
      for (const item of patch.upsert || []) current.set(item.id, { ...item });
      kinds.set(mapKey, current);
      return [...current.values()];
    },

    async claimRecord(workspaceId, kind, id, options = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      const existing = current.get(id);
      if (!existing || existing[options.expectedField] !== options.expectedValue) return null;
      const next = { ...existing, ...options.record, id, workspaceId, kind };
      current.set(id, next);
      kinds.set(mapKey, current);
      return next;
    }
  };
}

async function waitForQueuedOperation(store, limit = 100) {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const [operation] = store.records('browser', OPERATION_KIND);
    if (operation) return operation;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Operation was not queued.');
}

test('WebContainer operation is atomically claimed by one browser owner and completed by its report', async () => {
  const store = memoryStore();
  const broker = createWebContainerOperationBroker({
    store,
    timeoutMs: 2_000,
    pollMs: 5,
    leaseMs: 1_000
  });
  const browser = workspace();
  const pending = broker.request(browser, 'files.read', { path: 'README.md' });
  await waitForQueuedOperation(store);

  const [first, second] = await Promise.all([
    broker.claim(browser, 'controller-a'),
    broker.claim(browser, 'controller-b')
  ]);
  const claimed = [first, second].filter(Boolean);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].type, 'files.read');
  assert.deepEqual(claimed[0].request, { path: 'README.md' });

  await assert.rejects(
    () => broker.report(browser, {
      operationId: claimed[0].id,
      clientId: claimed[0].claimedBy === 'controller-a' ? 'controller-b' : 'controller-a',
      result: { path: 'README.md', exists: true, content: 'wrong owner' }
    }),
    (error) => error.code === 'RUNTIME_OPERATION_CLIENT_MISMATCH'
  );

  await broker.report(browser, {
    operationId: claimed[0].id,
    clientId: claimed[0].claimedBy,
    result: {
      path: 'README.md',
      exists: true,
      content: '# Browser workspace\n',
      bytes: 20
    }
  });

  assert.deepEqual(await pending, {
    path: 'README.md',
    exists: true,
    content: '# Browser workspace\n',
    bytes: 20
  });
  const [stored] = store.records('browser', OPERATION_KIND);
  assert.equal(stored.status, 'completed');
  assert.equal(stored.claimedBy, claimed[0].claimedBy);
});

test('expired WebContainer operation lease returns the same operation to the queue', async () => {
  const store = memoryStore();
  const broker = createWebContainerOperationBroker({
    store,
    timeoutMs: 2_000,
    pollMs: 5,
    leaseMs: 1_000
  });
  const browser = workspace();
  const pending = broker.request(browser, 'files.list', { depth: 2, maxLines: 40 });
  await waitForQueuedOperation(store);

  const first = await broker.claim(browser, 'controller-a');
  const running = store.records('browser', OPERATION_KIND)[0];
  await store.patchRecords('browser', OPERATION_KIND, {
    upsert: [{ ...running, claimUntilMs: Date.now() - 1 }],
    removeIds: []
  });

  const recovered = await broker.claim(browser, 'controller-b');
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.claimedBy, 'controller-b');
  assert.equal(recovered.attempt, 2);

  await broker.report(browser, {
    operationId: recovered.id,
    clientId: 'controller-b',
    result: {
      text: '',
      entries: [],
      empty: true,
      unavailable: false,
      truncated: false,
      depth: 2
    }
  });
  assert.equal((await pending).empty, true);
});

test('WebContainer file operation completes only after the durable Gate hook succeeds', async () => {
  const store = memoryStore();
  const broker = createWebContainerOperationBroker({
    store,
    timeoutMs: 2_000,
    pollMs: 5,
    leaseMs: 1_000
  });
  const browser = workspace();
  const pending = broker.request(browser, 'files.write', {
    path: 'package.json',
    content: '{}\n'
  });
  await waitForQueuedOperation(store);

  const operation = await broker.claim(browser, 'controller-a');
  await assert.rejects(
    () => broker.report(browser, {
      operationId: operation.id,
      clientId: 'controller-a',
      result: { path: 'package.json', written: true }
    }, {
      async beforeComplete(current) {
        assert.equal(current.status, 'running');
        assert.equal(store.records('browser', OPERATION_KIND)[0].status, 'running');
        throw new Error('durable snapshot write failed');
      }
    }),
    /durable snapshot write failed/
  );

  assert.equal(store.records('browser', OPERATION_KIND)[0].status, 'running');

  let durableHookCompleted = false;
  await broker.report(browser, {
    operationId: operation.id,
    clientId: 'controller-a',
    result: { path: 'package.json', written: true }
  }, {
    async beforeComplete(current) {
      assert.equal(current.status, 'running');
      assert.equal(store.records('browser', OPERATION_KIND)[0].status, 'running');
      durableHookCompleted = true;
    }
  });

  assert.equal(durableHookCompleted, true);
  assert.equal(store.records('browser', OPERATION_KIND)[0].status, 'completed');
  assert.deepEqual(await pending, { path: 'package.json', written: true });
});

test('WebContainer operation fails explicitly when no browser owner claims it', async () => {
  const store = memoryStore();
  const broker = createWebContainerOperationBroker({
    store,
    timeoutMs: 1_000,
    pollMs: 10,
    leaseMs: 1_000
  });

  await assert.rejects(
    () => broker.request(workspace(), 'files.list', { depth: 2 }),
    (error) => error.code === 'WEBCONTAINER_RUNTIME_UNAVAILABLE' && error.status === 503
  );
  const [stored] = store.records('browser', OPERATION_KIND);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.error.code, 'WEBCONTAINER_RUNTIME_UNAVAILABLE');
});
