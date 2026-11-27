'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHostCommandBroker } = require('../src/host-command-broker');

function fixture() {
  const records = new Map();
  const key = (workspaceId, kind, id) => `${workspaceId}:${kind}:$${id}`;
  return {
    store: {
      async getRecord(workspaceId, kind, id) {
        return records.get(key(workspaceId, kind, id)) || null;
      },
      async listRecords(workspaceId, kind) {
        const prefix = `${workspaceId}:${kind}:`;
        return [...records].filter(([recordKey]) => recordKey.startsWith(prefix)).map(([, record]) => record);
      },
      async insertRecordIfAbsent(workspaceId, kind, record) {
        const recordKey = key(workspaceId, kind, record.id);
        if (records.has(recordKey)) return { inserted: false, record: records.get(recordKey) };
        records.set(recordKey, { ...record, workspaceId, kind });
        return { inserted: true, record: records.get(recordKey) };
      },
      async claimRecord(workspaceId, kind, id, options) {
        const recordKey = key(workspaceId, kind, id);
        const current = records.get(recordKey);
        if (!current || current[options.expectedField] !== options.expectedValue) return null;
        records.set(recordKey, { ...current, ...options.record, workspaceId, kind });
        return records.get(recordKey);
      },
      async emit() {}
    }
  };
}

test('Gate owns replay-safe runner.ensure lifecycle', async () => {
  const broker = createHostCommandBroker(fixture());
  const first = await broker.enqueueRunnerEnsure('demo');
  const duplicate = await broker.enqueueRunnerEnsure('demo');
  assert.equal(first.command.id, duplicate.command.id);
  assert.equal(duplicate.reused, true);

  const claimed = await broker.claim('host-a');
  assert.equal(claimed.command.type, 'runner.ensure');
  assert.equal(claimed.command.service, 'itera-project-demo');
  assert.equal((await broker.claim('host-b')).claimed, false);

  const completed = await broker.report({commandId: claimed.command.id, clientId: 'host-a', ok: true, result: { ok: true } });
  assert.equal(completed.command.status, 'completed');

  const replay = await broker.enqueueRunnerEnsure('demo');
  assert.equal(replay.command.status, 'queued');
  assert.equal(replay.reused, false);
});
