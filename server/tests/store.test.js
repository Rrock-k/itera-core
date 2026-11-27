'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('./test-store');
const { createThreadWithUserMessage } = require('../src/thread-operations');

test('events are kept as full history in SQLite and read with bounded pages', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();

  for (let index = 0; index < 505; index += 1) {
    await store.emit('activity.event', { workspaceId: 'itera-core', index });
  }

  const dbStat = await fs.stat(path.join(dataDir, 'itera.sqlite'));
  assert.equal(dbStat.isFile(), true);

  await assert.rejects(
    () => fs.stat(path.join(dataDir, 'events.json')),
    (error) => error.code === 'ENOENT'
  );

  const recent = await store.eventsAfter(0, { workspaceId: 'itera-core' });
  assert.equal(recent.lastEventId, 505);
  assert.equal(recent.limit, 120);
  assert.equal(recent.hasMoreBefore, true);
  assert.equal(recent.nextBefore, 386);
  assert.equal(recent.events.length, 120);
  assert.deepEqual(recent.events.slice(0, 3).map((event) => event.id), [386, 387, 388]);
  assert.deepEqual(recent.events.slice(-3).map((event) => event.id), [503, 504, 505]);

  const older = await store.eventsAfter(0, { workspaceId: 'itera-core', before: recent.nextBefore, limit: 120 });
  assert.equal(older.hasMoreBefore, true);
  assert.equal(older.nextBefore, 266);
  assert.deepEqual(older.events.slice(0, 3).map((event) => event.id), [266, 267, 268]);
  assert.deepEqual(older.events.slice(-3).map((event) => event.id), [383, 384, 385]);

  const cappedLargePage = await store.eventsAfter(0, { workspaceId: 'itera-core', limit: 505 });
  assert.equal(cappedLargePage.limit, 500);
  assert.equal(cappedLargePage.hasMoreBefore, true);
  assert.equal(cappedLargePage.nextBefore, 6);
  assert.equal(cappedLargePage.events.length, 500);
  assert.deepEqual(cappedLargePage.events.slice(0, 3).map((event) => event.id), [6, 7, 8]);
  assert.deepEqual(cappedLargePage.events.slice(-3).map((event) => event.id), [503, 504, 505]);

  const oldestPage = await store.eventsAfter(0, { workspaceId: 'itera-core', before: cappedLargePage.nextBefore });
  assert.equal(oldestPage.hasMoreBefore, false);
  assert.equal(oldestPage.nextBefore, null);
  assert.equal(oldestPage.events.length, 5);
  assert.deepEqual(oldestPage.events.map((event) => event.id), [1, 2, 3, 4, 5]);
});

test('event ids keep growing after restart from SQLite history', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const first = await new Store(dataDir).init();

  await first.emit('change.created', { workspaceId: 'itera-core', id: 'chg-1' });
  await first.emit('change.applied', { workspaceId: 'itera-core', id: 'chg-1' });
  first.db.close();

  const second = await new Store(dataDir).init();
  await second.emit('change.created', { workspaceId: 'itera-core', id: 'chg-2' });

  const { events, lastEventId } = await second.eventsAfter(0, { workspaceId: 'itera-core' });
  assert.equal(lastEventId, 3);
  assert.deepEqual(events.map((event) => event.id), [1, 2, 3]);
});

test('insertRecordIfAbsent atomically creates one durable record for concurrent idle materialization', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();
  const epoch = 1784112000000;
  const record = {
    id: `activity:scope:project-idle-reminder:${epoch}`,
    activityId: `project-idle-reminder:${epoch}`,
    activityType: 'project-idle-reminder',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    sessionScopeKey: 'scope',
    executionStatus: 'done',
    deliveryStatus: 'pending',
    status: 'done',
    report: {
      text: 'ITERA_PROJECT_REMINDER_V1\nCurrent task\nEND_ITERA_PROJECT_REMINDER',
      files: [],
      confirmNeedles: ['ITERA_PROJECT_REMINDER_V1', 'END_ITERA_PROJECT_REMINDER']
    },
    delivery: {
      id: `delivery:project-idle-reminder:${epoch}`,
      status: 'pending',
      text: 'ITERA_PROJECT_REMINDER_V1\nCurrent task\nEND_ITERA_PROJECT_REMINDER',
      files: [],
      confirmNeedles: ['ITERA_PROJECT_REMINDER_V1', 'END_ITERA_PROJECT_REMINDER']
    },
    source: {
      type: 'gate-idle-reminder',
      idleEpochMs: epoch
    },
    createdAt: '2026-07-15T12:00:00.000Z',
    createdAtMs: epoch,
    updatedAt: '2026-07-15T12:00:00.000Z',
    updatedAtMs: epoch
  };

  const attempts = await Promise.all(
    Array.from({ length: 12 }, () => store.insertRecordIfAbsent('itera-core', 'activity', record))
  );

  assert.equal(attempts.filter((attempt) => attempt.inserted === true).length, 1);
  assert.equal(attempts.every((attempt) => attempt.record.id === record.id), true);
  assert.equal(attempts.every((attempt) => attempt.record.delivery.id === record.delivery.id), true);

  const stored = await store.listRecords('itera-core', 'activity');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, record.id);
  assert.equal(stored[0].source.idleEpochMs, epoch);
});

test('activity claim summary exposes the latest processed command', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();
  const sessionScopeKey = 'scope-last-command';
  const baseMs = Date.now() - 10_000;
  const activity = (commandId, executionStatus, updatedAtMs) => ({
    id: `activity:${sessionScopeKey}:v2-command:${commandId}`,
    activityId: `v2-command:${commandId}`,
    activityType: 'v2-command',
    providerId: 'chatgpt',
    sessionKey: 'chat-last-command',
    sessionScopeKey,
    commandId,
    executionStatus,
    deliveryStatus: 'none',
    status: executionStatus,
    createdAt: new Date(updatedAtMs).toISOString(),
    createdAtMs: updatedAtMs,
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs
  });

  await store.patchRecords('itera-core', 'activity', {
    upsert: [
      activity('processed-done', 'done', baseMs + 1),
      activity('processed-failed', 'failed', baseMs + 2),
      activity('newer-running', 'running', baseMs + 3)
    ]
  });

  const summary = await store.activityClaimSummary('itera-core', sessionScopeKey);
  assert.equal(summary.latestActivityMs, baseMs + 3);
  assert.equal(summary.activeExecutionCount, 1);
  assert.deepEqual(summary.activeCommands, [{
    id: 'newer-running',
    status: 'running'
  }]);
  assert.deepEqual(summary.lastProcessedCommand, {
    id: 'processed-failed',
    status: 'failed'
  });
});

test('acceptThreadTask allocates and links exactly one Task under repeated Accept', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-task-accept-'));
  const store = await new Store(dataDir).init();
  const created = createThreadWithUserMessage({
    threadId: 'thread-task-accept',
    messageId: 'message-task-accept',
    text: 'Prepare one durable task.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: '2026-07-29T17:00:00.000Z'
  });
  await store.createThread('alpha', created.thread, created.message);

  const input = {
    title: 'Atomic accepted Task',
    userNotes: 'Created and linked in one SQLite transaction.',
    status: 'todo',
    origin: 'user',
    queueId: 'main'
  };
  const [first, repeated] = await Promise.all([
    store.acceptThreadTask('alpha', created.thread.id, input),
    store.acceptThreadTask('alpha', created.thread.id, input)
  ]);

  assert.equal(first.alreadyAccepted, false);
  assert.equal(repeated.alreadyAccepted, true);
  assert.equal(first.task.id, 'AL-001');
  assert.equal(repeated.task.id, first.task.id);
  assert.deepEqual(first.thread.contextRef, { kind: 'task', id: first.task.id });
  assert.deepEqual(repeated.thread.contextRef, first.thread.contextRef);
  assert.equal((await store.listRecords('alpha', 'task')).length, 1);
  assert.equal(store.db.sequenceValue('alpha', 'task_v2'), 1);
});

test('acceptThreadTask leaves no Task or sequence residue when Thread context is occupied', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-task-conflict-'));
  const store = await new Store(dataDir).init();
  const created = createThreadWithUserMessage({
    threadId: 'thread-task-conflict',
    messageId: 'message-task-conflict',
    text: 'This Thread already belongs to another context.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: '2026-07-29T17:00:00.000Z'
  });
  await store.createThread('alpha', created.thread, created.message);
  await store.setThreadContextRef(
    'alpha',
    created.thread.id,
    { kind: 'idea', id: 'idea-1' }
  );

  await assert.rejects(
    () => store.acceptThreadTask('alpha', created.thread.id, {
      title: 'Must not exist',
      userNotes: 'No orphan record.',
      status: 'todo',
      origin: 'user',
      queueId: 'main'
    }),
    (error) => error.code === 'THREAD_CONTEXT_ALREADY_SET'
  );

  assert.deepEqual(
    (await store.getThread('alpha', created.thread.id)).contextRef,
    { kind: 'idea', id: 'idea-1' }
  );
  assert.equal(store.db.sequenceValue('alpha', 'task_v2'), null);
  assert.deepEqual(store.db.listRecords('alpha', 'task'), []);
});

test('Gate store delegates change persistence to the node StorePort', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();

  await store.createChange(
    {
      id: 'chg-store-port',
      payloadId: 'payload-store-port',
      projectId: 'itera',
      workspaceId: 'demo',
      status: 'pending',
      createdAt: '2026-07-06T00:00:00.000Z',
      files: [{ path: 'src/app.js', mode: 'write' }]
    },
    { projectId: 'itera' },
    { 'src/app.js': 'console.log("source");\n' },
    [{
      path: 'src/app.js',
      baseExists: false,
      proposedExists: true,
      proposedContent: 'console.log("source");\n',
      diff: '+console.log("source");\n'
    }]
  );

  assert.equal((await store.getChange('chg-store-port')).workspaceId, 'demo');
  assert.deepEqual(await store.readPackage('chg-store-port'), { projectId: 'itera' });
  assert.equal(await store.readSnapshot('chg-store-port', 'src/app.js', 'proposed'), 'console.log("source");\n');
});

// Reading a large activity table used to serialize it twice — once as
// `normalized`, once as `items` — purely to compare two references that are
// identical for every kind except task and idea. Past a few hundred MB that
// throws `RangeError: Invalid string length` inside boot recovery, which killed
// the Gate before it could listen and left it restarting in a loop.
test('listRecords does not serialize kinds it never canonicalizes', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();

  await store.patchRecords('itera-core', 'activity', {
    upsert: [
      { id: 'activity:one', activityType: 'v2-command', executionStatus: 'done' },
      { id: 'activity:two', activityType: 'v2-command', executionStatus: 'queued' }
    ]
  });

  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = function countingStringify(...args) {
    stringifyCalls += 1;
    return originalStringify.apply(this, args);
  };

  let records;
  try {
    records = await store.listRecords('itera-core', 'activity');
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(records.length, 2);
  assert.equal(stringifyCalls, 0, 'activity records must never be serialized just to compare them');
});

test('boot recovery reads only unfinished v2 commands, not the whole table', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-store-'));
  const store = await new Store(dataDir).init();

  await store.patchRecords('itera-core', 'activity', {
    upsert: [
      { id: 'activity:done', activityType: 'v2-command', executionStatus: 'done' },
      { id: 'activity:failed', activityType: 'v2-command', executionStatus: 'failed' },
      { id: 'activity:queued', activityType: 'v2-command', executionStatus: 'queued' },
      { id: 'activity:running', activityType: 'v2-command', executionStatus: 'running' },
      { id: 'activity:reminder', activityType: 'project-idle-reminder', executionStatus: 'running' }
    ]
  });

  const unfinished = await store.listUnfinishedV2CommandRecords('itera-core');
  assert.deepEqual(
    unfinished.map((record) => record.id).sort(),
    ['activity:queued', 'activity:running']
  );
});
