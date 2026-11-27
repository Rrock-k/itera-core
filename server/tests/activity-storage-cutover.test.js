'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  activityStorageParts,
  compactActivityRecord,
  hydrateActivityRecord,
  workspaceSnapshotId
} = require('../src/activity-storage');

function snapshot(fingerprint, head = 'abc123') {
  return {
    ok: true,
    head,
    branch: 'main',
    fingerprint,
    dirty: true,
    paths: ['server/src/server.js'],
    entries: { 'server/src/server.js': fingerprint }
  };
}

function sourceActivity() {
  return {
    id: 'activity:test',
    activityId: 'v2-command:test',
    workspaceId: 'itera-core',
    kind: 'activity',
    position: 1,
    commandId: 'test',
    activityType: 'apply_report',
    executionStatus: 'done',
    status: 'done',
    deliveryId: 'delivery:activity:test',
    rawText: 'ITERA_V2_COMMAND\nlarge body',
    text: 'top-level report body',
    files: [{ name: 'large.txt', content: 'x'.repeat(200000) }],
    confirmNeedles: ['done'],
    audit: { rawRecord: { body: 'y'.repeat(200000) } },
    report: { text: 'report body', files: [{ name: 'a.txt' }] },
    source: {
      type: 'assistant-code-block',
      messageId: 'm1',
      text: 'source text',
      fileNames: ['large.txt']
    },
    delivery: {
      id: 'delivery:test',
      status: 'pending',
      text: 'report body',
      files: [{ name: 'a.txt' }],
      confirmNeedles: ['done'],
      deployPlan: [{ kind: 'restart' }],
      attempt: 0
    },
    workspaceLifecycle: {
      skipped: false,
      capturedAt: '2026-08-06T00:00:00.000Z',
      before: snapshot('before')
    },
    workspaceChange: {
      changed: true,
      workspaceId: 'itera-core',
      paths: ['server/src/server.js'],
      before: snapshot('before'),
      after: snapshot('after')
    },
    createdAt: '2026-08-06T00:00:00.000Z',
    updatedAt: '2026-08-06T00:01:00.000Z'
  };
}

test('Activity uses a strict compact allowlist', () => {
  const parts = activityStorageParts(sourceActivity());
  assert.equal(parts.snapshots.length, 2);
  // Bodies and delivery state never live on the Activity.
  for (const field of [
    'text', 'files', 'confirmNeedles', 'audit', 'report', 'delivery',
    'deliveryStatus', 'deliveryError', 'workspaceLifecycle', 'workspaceChange'
  ]) {
    assert.equal(parts.activity[field], undefined, field);
  }
  // rawText and source.text stay compact: the command and skill paths read them
  // straight off the Activity, so hiding them behind hydration broke both.
  assert.equal(parts.activity.rawText, 'ITERA_V2_COMMAND\nlarge body');
  assert.equal(parts.activity.source.text, 'source text');
  assert.deepEqual(parts.activity.source.fileNames, ['large.txt']);
  assert.equal(parts.activity.deliveryId, 'delivery:activity:test');
  assert.ok(parts.activity.workspaceBeforeSnapshotId);
  assert.ok(parts.activity.workspaceAfterSnapshotId);
  assert.equal(parts.activity.workspaceChanged, true);
  assert.ok(Buffer.byteLength(JSON.stringify(parts.activity)) < 64 * 1024);
});

test('Canonical payload restores all omitted fields', () => {
  const parts = activityStorageParts(sourceActivity());
  const snapshots = new Map(parts.snapshots.map((item) => [item.id, item]));
  const hydrated = hydrateActivityRecord(parts.activity, parts.payload, snapshots);
  assert.equal(hydrated.rawText, 'ITERA_V2_COMMAND\nlarge body');
  assert.equal(hydrated.text, 'top-level report body');
  assert.equal(hydrated.files[0].content.length, 200000);
  assert.equal(hydrated.audit.rawRecord.body.length, 200000);
  assert.equal(hydrated.source.text, 'source text');
  assert.equal(hydrated.workspaceLifecycle.before.fingerprint, 'before');
  assert.equal(hydrated.workspaceChange.after.fingerprint, 'after');
  // Delivery bodies are never restored onto the Activity.
  assert.equal(hydrated.delivery, undefined);
  assert.equal(hydrated.report, undefined);
  const json = JSON.parse(JSON.stringify(hydrated));
  assert.equal(json.rawText, 'ITERA_V2_COMMAND\nlarge body');
  assert.equal(json.files, undefined);
  assert.equal(json.audit, undefined);
  assert.equal(json.workspaceChange, undefined);
});

test('Partial compact updates preserve canonical payload', () => {
  const first = activityStorageParts(sourceActivity());
  // A later compact-only save must not drop anything the payload already holds.
  const second = activityStorageParts({
    ...first.activity,
    executionStatus: 'failed',
    updatedAt: '2026-08-06T00:02:00.000Z'
  }, first.payload);
  assert.equal(second.payload.body.text, first.payload.body.text);
  assert.equal(second.payload.body.files[0].content.length, 200000);
  assert.equal(second.payload.body.audit.rawRecord.body.length, 200000);
  assert.equal(second.activity.rawText, first.activity.rawText);
  assert.equal(second.payload.lifecycle.beforeSnapshotId, first.payload.lifecycle.beforeSnapshotId);
  assert.equal(second.payload.change.afterSnapshotId, first.payload.change.afterSnapshotId);
});

test('Snapshot identity is content-addressed', () => {
  assert.equal(workspaceSnapshotId(snapshot('same')), workspaceSnapshotId(snapshot('same')));
  assert.notEqual(workspaceSnapshotId(snapshot('same')), workspaceSnapshotId(snapshot('different')));
});

test('Missing referenced snapshot fails closed', () => {
  const parts = activityStorageParts(sourceActivity());
  assert.throws(
    () => hydrateActivityRecord(parts.activity, parts.payload, new Map()),
    (error) => error.code === 'WORKSPACE_SNAPSHOT_MISSING'
  );
});

test('Oversized compact metadata fails closed', () => {
  assert.throws(
    () => compactActivityRecord({
      id: 'activity:oversized',
      activityId: 'oversized',
      workspaceId: 'itera-core',
      timeline: Array.from({ length: 10000 }, (_, index) => ({ index, detail: 'x'.repeat(40) }))
    }),
    (error) => error.code === 'ACTIVITY_COMPACT_PAYLOAD_TOO_LARGE'
  );
});
