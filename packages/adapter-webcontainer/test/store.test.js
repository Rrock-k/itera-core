import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStoreBackend, createWebContainerStorePort } from '../src/index.js';

function store() {
  return createWebContainerStorePort({ backend: createMemoryStoreBackend(), prefix: 'test' });
}

test('StorePort хранит change/package/snapshots и списки', async () => {
  const s = store();
  const record = {
    id: 'chg1',
    payloadId: '001-demo',
    projectId: 'itera',
    workspaceId: 'demo',
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    files: [{ path: 'a.txt', baseExists: true }]
  };
  await s.createChange(record, {
    envelope: { payloadId: '001-demo' },
    sources: { note: true },
    artifacts: [{
      path: 'a.txt',
      baseExists: true,
      baseContent: 'old\n',
      proposedExists: true,
      proposedContent: 'new\n',
      diff: 'diff\n'
    }]
  });

  assert.equal((await s.getChange('chg1')).payloadId, '001-demo');
  assert.deepEqual(await s.readPackage('chg1'), { payloadId: '001-demo' });
  assert.equal(await s.readSnapshot('chg1', 'a.txt', 'base'), 'old\n');
  assert.equal(await s.readSnapshot('chg1', 'a.txt', 'proposed'), 'new\n');
  assert.equal(await s.readSnapshot('chg1', 'a.txt', 'diff'), 'diff\n');
  assert.equal((await s.listChanges({ workspaceId: 'demo' })).length, 1);
  assert.equal((await s.findByProjectWorkspacePayloadId('itera', 'demo', '001-demo')).id, 'chg1');
});

test('backup и runtime-state повторяют contract node-store', async () => {
  const s = store();
  await s.createChange(
    { id: 'chg1', payloadId: '001-demo', projectId: 'itera', workspaceId: 'demo', status: 'applied', createdAt: '2026-01-01T00:00:00.000Z', files: [] },
    { artifacts: [{ path: 'a.txt', baseExists: true, baseContent: 'old\n', proposedExists: true, proposedContent: 'new\n' }] }
  );
  await s.createBackup({ id: 'bak1', changeId: 'chg1', projectId: 'itera', workspaceId: 'demo', createdAt: '2026-01-02T00:00:00.000Z' }, [
    { path: 'a.txt', baseExists: true }
  ]);

  assert.equal((await s.getBackup('bak1')).changeId, 'chg1');
  assert.equal(await s.readBackupFile('bak1', 'a.txt'), 'old\n');
  assert.equal((await s.listBackups({ workspaceId: 'demo' })).length, 1);

  const update = await s.recordAppliedUpdate({
    id: 'chg1',
    payloadId: '001-demo',
    projectId: 'itera',
    workspaceId: 'demo',
    status: 'applied',
    files: [{ path: 'a.txt', mode: 'write' }]
  });
  assert.equal(update.sequence, 1);
  assert.equal(update.appliedVersion, 'applied-000001');
  assert.equal((await s.getRuntimeState('demo')).lastAppliedUpdate.changeId, 'chg1');
});
