'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('./test-store');
const { createThreadWithUserMessage } = require('../src/thread-operations');
const {
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryRecord,
  deliveryWithStatus
} = require('../src/delivery-storage');

const ACTIVITY_ID = 'activity:scope:thread-message:message-atomic';

async function fixture() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-activity-'));
  const store = await new Store(dataDir).init();
  const created = createThreadWithUserMessage({
    threadId: 'thread-atomic',
    messageId: 'message-atomic',
    text: 'Atomic delivery?',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: '2026-07-15T18:00:00.000Z'
  });
  const activity = {
    id: ACTIVITY_ID,
    activityId: 'thread-message:message-atomic',
    activityType: 'thread-message',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    sessionScopeKey: 'scope',
    executionStatus: 'done',
    status: 'done',
    deliveryId: deliveryIdForActivity(ACTIVITY_ID),
    source: {
      type: 'thread-message',
      threadId: created.thread.id,
      threadMessageId: created.message.id
    },
    createdAt: '2026-07-15T18:00:00.000Z',
    updatedAt: '2026-07-15T18:00:00.000Z'
  };
  const body = deliveryBodyRecord('Thread delivery', {
    workspaceId: 'itera-core',
    createdAt: activity.createdAt,
    updatedAt: activity.updatedAt
  });
  const delivery = deliveryRecord({
    id: deliveryIdForActivity(ACTIVITY_ID),
    activityId: ACTIVITY_ID,
    workspaceId: 'itera-core',
    sessionScopeKey: 'scope',
    status: 'pending',
    bodyId: body.id,
    activityType: 'thread-message',
    priority: 0,
    confirmNeedles: ['message-atomic'],
    createdAt: activity.createdAt,
    updatedAt: activity.updatedAt
  });
  return { store, created, activity, delivery, body };
}

test('Thread, first message, and delivery Activity are created atomically', async () => {
  const { store, created, activity, delivery, body } = await fixture();
  const result = await store.createThreadWithActivity(
    'itera-core',
    created.thread,
    created.message,
    activity,
    delivery,
    body
  );

  assert.equal(result.thread.id, created.thread.id);
  assert.equal(result.message.id, created.message.id);
  assert.equal(result.activity.id, activity.id);
  assert.equal((await store.listRecords('itera-core', 'activity')).length, 1);
  const stored = await store.getDeliveryPayload('itera-core', delivery.id);
  assert.equal(stored.delivery.status, 'pending');
  assert.equal(stored.payload.text, 'Thread delivery');

  const conflicting = createThreadWithUserMessage({
    threadId: 'thread-must-rollback',
    messageId: 'message-must-rollback',
    text: 'Must roll back.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  });
  await assert.rejects(
    () => store.createThreadWithActivity(
      'itera-core',
      conflicting.thread,
      conflicting.message,
      activity,
      delivery,
      body
    ),
    (error) => error.code === 'THREAD_CREATE_CONFLICT'
  );
  assert.equal(await store.getThread('itera-core', conflicting.thread.id), null);
  assert.equal(await store.getThreadMessage('itera-core', conflicting.message.id), null);
});

test('cancel wins only while the Delivery is pending and removes the undelivered turn', async () => {
  const { store, created, activity, delivery, body } = await fixture();
  await store.createThreadWithActivity(
    'itera-core',
    created.thread,
    created.message,
    activity,
    delivery,
    body
  );

  const canceled = await store.cancelThreadDelivery(
    'itera-core',
    created.message.id,
    activity.id
  );
  assert.equal(canceled.threadDeleted, true);
  assert.equal(canceled.message.text, created.message.text);
  assert.equal(await store.getThread('itera-core', created.thread.id), null);
  assert.deepEqual(await store.listRecords('itera-core', 'activity'), []);
  // Cancel must take the canonical Delivery with it, or the claim loop keeps
  // serving a delivery whose Activity no longer exists.
  assert.equal(await store.getDelivery('itera-core', delivery.id), null);
});

test('delivery claim atomically closes cancellation without changing Thread activity order', async () => {
  const { store, created, activity, delivery, body } = await fixture();
  const stored = await store.createThreadWithActivity(
    'itera-core',
    created.thread,
    created.message,
    activity,
    delivery,
    body
  );
  const originalThreadUpdatedAt = stored.thread.updatedAt;

  const claimed = await store.claimNextDelivery('itera-core', 'scope', {
    claimedBy: 'controller-a',
    nowMs: Date.parse('2026-07-15T18:01:00.000Z')
  });
  assert.equal(claimed.delivery.id, delivery.id);
  assert.equal(claimed.delivery.status, 'sending');
  assert.equal(claimed.delivery.claimedBy, 'controller-a');

  const confirmed = await store.confirmCanonicalThreadDelivery(
    'itera-core',
    created.message.id,
    claimed.delivery.id,
    'sending',
    deliveryWithStatus(claimed.delivery, 'sent', {}),
    '2026-07-15T18:01:00.000Z'
  );
  assert.equal(confirmed.message.state, 'delivered');
  assert.equal(confirmed.message.deliveredAt, '2026-07-15T18:01:00.000Z');
  assert.equal((await store.getThread('itera-core', created.thread.id)).updatedAt, originalThreadUpdatedAt);

  await assert.rejects(
    () => store.cancelThreadDelivery('itera-core', created.message.id, activity.id),
    (error) => error.code === 'THREAD_MESSAGE_NOT_CANCELABLE'
  );
});

test('provider confirmation preserves the Thread delivery timestamp established by claim', async () => {
  const { store, created, activity, delivery, body } = await fixture();
  await store.createThreadWithActivity(
    'itera-core',
    created.thread,
    created.message,
    activity,
    delivery,
    body
  );

  const claimed = await store.claimNextDelivery('itera-core', 'scope', {
    claimedBy: 'controller-a',
    nowMs: Date.parse('2026-07-15T18:01:00.000Z')
  });
  const sent = await store.confirmCanonicalThreadDelivery(
    'itera-core',
    created.message.id,
    claimed.delivery.id,
    'sending',
    deliveryWithStatus(claimed.delivery, 'sent', {}),
    '2026-07-15T18:01:00.000Z'
  );
  assert.equal(sent.message.state, 'delivered');

  const confirmed = await store.confirmCanonicalThreadDelivery(
    'itera-core',
    created.message.id,
    claimed.delivery.id,
    'sent',
    deliveryWithStatus(sent.delivery, 'confirmed', {}),
    '2026-07-15T18:02:00.000Z'
  );

  assert.equal((await store.getThread('itera-core', created.thread.id)).updatedAt, created.thread.updatedAt);
  assert.equal(confirmed.delivery.status, 'confirmed');
  assert.equal(confirmed.message.state, 'delivered');
  // The delivered timestamp is established once, by the first confirmation.
  assert.equal(confirmed.message.deliveredAt, '2026-07-15T18:01:00.000Z');

  await assert.rejects(
    () => store.cancelThreadDelivery('itera-core', created.message.id, activity.id),
    (error) => error.code === 'THREAD_MESSAGE_NOT_CANCELABLE'
  );
});
