'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryPayload,
  deliveryRecord,
  deliveryWithStatus,
  retryableDeliveryFailure
} = require('../src/delivery-storage');

function pendingDelivery(bodyId) {
  return deliveryRecord({
    id: deliveryIdForActivity('activity:1'),
    activityId: 'activity:1',
    workspaceId: 'itera-core',
    sessionScopeKey: 'scope-1',
    status: 'pending',
    bodyId,
    files: [{ encoding: 'server-file', serverFile: 'context/file.txt', fileName: 'file.txt' }],
    confirmNeedles: ['END_REPORT'],
    activityType: 'v2-command'
  });
}

test('delivery body is immutable and payload joins one canonical body', () => {
  const body = deliveryBodyRecord('REPORT', { workspaceId: 'itera-core' });
  const delivery = pendingDelivery(body.id);
  assert.equal(body.id, `delivery-body:${body.hash}`);
  assert.equal(deliveryPayload(delivery, body).text, 'REPORT');
  assert.throws(() => deliveryPayload(delivery, { ...body, id: 'wrong' }), /does not belong/);
});

test('delivery rejects inline files', () => {
  const body = deliveryBodyRecord('REPORT');
  assert.throws(() => deliveryRecord({
    ...pendingDelivery(body.id),
    files: [{ encoding: 'text', content: 'inline' }]
  }), (error) => error.code === 'DELIVERY_FILE_NOT_SERVER_OWNED');
});

test('blocked delivery explicitly retries the same identity', () => {
  const body = deliveryBodyRecord('REPORT');
  const pending = pendingDelivery(body.id);
  const sending = deliveryWithStatus(pending, 'sending', { claimedBy: 'controller', claimUntilMs: 2000, nowMs: 1000 });
  const blocked = retryableDeliveryFailure({ ...sending, attempt: 5 }, {
    code: 'DELIVERY_ATTACHMENT_REJECTED',
    error: 'capacity exhausted',
    nowMs: 1500
  });
  assert.equal(blocked.id, pending.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.retryRequested, false);
  const requested = deliveryWithStatus(blocked, 'blocked', { retryRequested: true, error: blocked.error, code: blocked.code, nowMs: 1600 });
  const retrying = deliveryWithStatus(requested, 'sending', {
    claimedBy: 'controller',
    claimUntilMs: 5000,
    retryingBlocked: true,
    nowMs: 1700
  });
  assert.equal(retrying.id, pending.id);
  assert.equal(retrying.status, 'sending');
  assert.equal(retrying.retryingBlocked, true);
});

// IT-284 stage 1 regression: two writers used to build delivery ids differently
// (`delivery:<stampedActivityId>` vs `delivery:<unstampedRecordId>`), so a confirm
// from the extension resolved a different row than the one claim handed out.
test('every writer derives one delivery id from the stamped Activity id', () => {
  const stampedActivityId = 'activity:db176cc0836152ac:v2-command:002-eval-context-file';
  const body = deliveryBodyRecord('REPORT');

  // Each production writer used to spell its own id; they must agree now.
  const writers = [
    { id: deliveryIdForActivity(stampedActivityId) },
    { id: undefined },
    {}
  ];
  const ids = writers.map((writer) => deliveryRecord({
    ...writer,
    activityId: stampedActivityId,
    workspaceId: 'eval-lab',
    sessionScopeKey: 'db176cc0836152ac',
    status: 'pending',
    bodyId: body.id
  }).id);
  assert.deepEqual(new Set(ids), new Set([`delivery:${stampedActivityId}`]));

  // The legacy scheme built from the unstamped record id is now rejected outright.
  assert.throws(() => deliveryRecord({
    id: 'delivery:v2-command:002-eval-context-file',
    activityId: stampedActivityId,
    workspaceId: 'eval-lab',
    sessionScopeKey: 'db176cc0836152ac',
    status: 'pending',
    bodyId: body.id
  }), (error) => error.code === 'DELIVERY_ID_SCHEME_INVALID');
});

test('a delivery is resolved and confirmed by the id claim returned', () => {
  const activityId = 'activity:scope:v2-command:007';
  const body = deliveryBodyRecord('REPORT');
  const pending = deliveryRecord({
    activityId,
    workspaceId: 'itera-core',
    sessionScopeKey: 'scope',
    status: 'pending',
    bodyId: body.id
  });

  const claimed = deliveryWithStatus(pending, 'sending', {
    claimedBy: 'controller-a',
    claimUntilMs: 1000
  });
  const handedToExtension = deliveryPayload(claimed, body).deliveryId;
  assert.equal(handedToExtension, pending.id);

  const confirmed = deliveryWithStatus(claimed, 'confirmed', {});
  assert.equal(confirmed.id, handedToExtension);
  assert.equal(confirmed.status, 'confirmed');
});
