import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createNodeStorePort } from '../src/index.js';

async function tempStore() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  return createNodeStorePort({ dataDir });
}

const RECORD = {
  id: 'chg-1',
  payloadId: '001-add-game',
  projectId: 'itera',
  workspaceId: 'demo',
  status: 'pending',
  createdAt: '2026-07-06T00:00:00.000Z',
  files: [{ path: 'game.js', mode: 'write' }]
};

test('StorePort реализует все методы контракта', () => {
  const store = createNodeStorePort({ dataDir: os.tmpdir() });
  for (const method of PORT_SPECS.store) {
    assert.equal(typeof store[method], 'function', `store.${method}`);
  }
});

test('createChange → getChange/readPackage/readSnapshot round-trip', async () => {
  const store = await tempStore();
  await store.createChange(RECORD, {
    envelope: { projectId: 'itera' },
    sources: { 'game.js': 'let x=1;' },
    artifacts: [{ path: 'game.js', baseExists: false, proposedExists: true, proposedContent: 'let x=1;\n', diff: '+let x=1;' }]
  });

  const got = await store.getChange('chg-1');
  assert.equal(got.payloadId, '001-add-game');
  assert.deepEqual(await store.readPackage('chg-1'), { projectId: 'itera' });
  assert.equal(await store.readSnapshot('chg-1', 'game.js', 'proposed'), 'let x=1;\n');
  assert.match(await store.readSnapshot('chg-1', 'game.js', 'diff'), /\+let x=1;/);
  assert.equal(await store.readSnapshot('chg-1', 'game.js', 'base'), null);
});

test('getChange отсутствующего — null; requireChange — громко', async () => {
  const store = await tempStore();
  assert.equal(await store.getChange('nope'), null);
  await assert.rejects(() => store.requireChange('nope'), (e) => e.code === 'CHANGE_NOT_FOUND');
});

test('listChanges фильтрует по status/workspace', async () => {
  const store = await tempStore();
  await store.createChange({ ...RECORD, id: 'a', status: 'applied', workspaceId: 'demo' }, {});
  await store.createChange({ ...RECORD, id: 'b', status: 'pending', workspaceId: 'demo' }, {});
  await store.createChange({ ...RECORD, id: 'c', status: 'applied', workspaceId: 'other' }, {});

  assert.equal((await store.listChanges({ status: 'applied' })).length, 2);
  assert.equal((await store.listChanges({ workspaceId: 'demo' })).length, 2);
  assert.equal((await store.listChanges({ status: 'applied', workspaceId: 'demo' })).length, 1);
});

test('createBackup сохраняет base-контент, readBackupFile его отдаёт', async () => {
  const store = await tempStore();
  await store.createChange(RECORD, {
    artifacts: [{ path: 'game.js', baseExists: true, baseContent: 'OLD\n', proposedExists: true, proposedContent: 'NEW\n' }]
  });
  await store.createBackup(
    { id: 'bak-1', changeId: 'chg-1' },
    [{ path: 'game.js', baseExists: true, baseMode: 0o644 }]
  );
  assert.equal(await store.readBackupFile('bak-1', 'game.js'), 'OLD\n');
});

test('recordAppliedUpdate инкрементит sequence; getRuntimeState отдаёт последнее', async () => {
  const store = await tempStore();
  const applied = { ...RECORD, status: 'applied', appliedAt: '2026-07-06T01:00:00.000Z' };
  const update = await store.recordAppliedUpdate(applied);
  assert.equal(update.sequence, 1);

  const state = await store.getRuntimeState('demo');
  assert.equal(state.appliedSequence, 1);
  assert.equal(state.lastAppliedUpdate.payloadId, '001-add-game');
});
