'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { Store } = require('./test-store');
const {
  appendThreadUserMessage,
  createThreadWithUserMessage,
  deliverThreadUserMessage,
  replyToThreadMessage
} = require('../src/thread-operations');

const T0 = '2026-07-15T18:00:00.000Z';
const T1 = '2026-07-15T18:01:00.000Z';
const T2 = '2026-07-15T18:02:00.000Z';
const T3 = '2026-07-15T18:03:00.000Z';

async function tempStore() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-store-'));
  return { dataDir, store: await new Store(dataDir).init() };
}

test('Thread and ThreadMessage persist in dedicated SQLite tables across restart', async () => {
  const { dataDir, store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-persist',
    messageId: 'message-persist',
    text: 'Persist this Thread independently.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });

  await store.createThread('itera-core', created.thread, created.message);
  store.db.close();

  const restarted = await new Store(dataDir).init();
  assert.deepEqual(
    (await restarted.listThreads('itera-core')).map((thread) => thread.id),
    ['thread-persist']
  );
  assert.deepEqual(
    (await restarted.listThreadMessages('itera-core', 'thread-persist')).map((message) => message.id),
    ['message-persist']
  );
  assert.deepEqual(await restarted.listRecords('itera-core', 'thread'), []);
  assert.deepEqual(await restarted.listRecords('itera-core', 'thread_message'), []);
});

test('Thread contextRef is assigned once and the same assignment is idempotent', async () => {
  const { store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-context-link',
    messageId: 'message-context-link',
    text: 'Prepare a task from this Thread.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  await store.createThread('itera-core', created.thread, created.message);

  const linked = await store.setThreadContextRef(
    'itera-core',
    created.thread.id,
    { kind: 'task', id: 'IT-244' }
  );
  assert.deepEqual(linked.contextRef, { kind: 'task', id: 'IT-244' });

  const repeated = await store.setThreadContextRef(
    'itera-core',
    created.thread.id,
    { kind: 'task', id: 'IT-244' }
  );
  assert.deepEqual(repeated.contextRef, { kind: 'task', id: 'IT-244' });

  await assert.rejects(
    () => store.setThreadContextRef(
      'itera-core',
      created.thread.id,
      { kind: 'task', id: 'IT-245' }
    ),
    (error) => error.code === 'THREAD_CONTEXT_ALREADY_SET'
  );

  assert.deepEqual(
    (await store.getThread('itera-core', created.thread.id)).contextRef,
    { kind: 'task', id: 'IT-244' }
  );
});

test('SQLite enforces one pending user turn and a linear continuation', async () => {
  const { store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-linear-store',
    messageId: 'message-first',
    text: 'First question.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  await store.createThread('itera-core', created.thread, created.message);

  const forgedSecond = {
    ...created.message,
    id: 'message-second',
    text: 'Second question too early.',
    createdAt: T1,
    updatedAt: T1
  };
  await assert.rejects(
    () => store.appendThreadUserMessage('itera-core', created.thread, forgedSecond),
    (error) => error.code === 'THREAD_PENDING_MESSAGE_EXISTS'
  );

  await store.markThreadMessageDelivered('itera-core', created.message.id, T1);
  const delivered = await store.getThreadMessage('itera-core', created.message.id);
  const replyShape = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'First answer.',
    now: T2
  });
  await store.replyToThreadMessage(
    'itera-core',
    created.thread.id,
    delivered.id,
    replyShape.reply
  );

  const messages = await store.listThreadMessages('itera-core', created.thread.id);
  const continuedShape = appendThreadUserMessage({
    thread: await store.getThread('itera-core', created.thread.id),
    messages,
    messageId: 'message-follow-up',
    text: 'Follow-up question.',
    providerId: 'chatgpt',
    sessionKey: 'chat-2',
    now: T3
  });
  const continued = await store.appendThreadUserMessage(
    'itera-core',
    continuedShape.thread,
    continuedShape.message
  );

  assert.equal(continued.message.parentMessageId, replyShape.reply.id);
  assert.equal(continued.message.providerId, 'chatgpt');
  assert.equal(continued.message.sessionKey, 'chat-2');
  assert.equal(continued.message.state, 'queued');
  assert.deepEqual(
    (await store.listThreadMessages('itera-core', created.thread.id)).map((message) => message.id),
    [created.message.id, replyShape.reply.id, continued.message.id]
  );
});

test('addressed reply is atomic and duplicate replies are rejected', async () => {
  const { store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-atomic-reply',
    messageId: 'message-question',
    text: 'Answer exactly this message.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  await store.createThread('itera-core', created.thread, created.message);
  await store.markThreadMessageDelivered('itera-core', created.message.id, T1);
  const delivered = await store.getThreadMessage('itera-core', created.message.id);
  const replyShape = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'Exact answer.',
    now: T2
  });

  const replied = await store.replyToThreadMessage(
    'itera-core',
    created.thread.id,
    delivered.id,
    replyShape.reply
  );
  assert.equal(replied.target.state, 'answered');
  assert.equal(replied.reply.parentMessageId, delivered.id);
  assert.equal(replied.reply.readAt, null);

  await assert.rejects(
    () => store.replyToThreadMessage(
      'itera-core',
      created.thread.id,
      delivered.id,
      { ...replyShape.reply, id: 'duplicate-reply', text: 'Duplicate.' }
    ),
    (error) => error.code === 'THREAD_REPLY_TARGET_NOT_PENDING'
  );

  const stored = await store.listThreadMessages('itera-core', created.thread.id);
  assert.equal(stored.filter((message) => message.role === 'agent').length, 1);
});

test('canceling the first queued turn removes the empty Thread and returns the immutable draft', async () => {
  const { store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-cancel-root',
    messageId: 'message-cancel-root',
    text: 'Return this text to the composer.',
    attachments: [{ fileName: 'note.txt', mimeType: 'text/plain', size: 4 }],
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  await store.createThread('itera-core', created.thread, created.message);

  const canceled = await store.cancelThreadMessage('itera-core', created.message.id, T1);
  assert.equal(canceled.threadDeleted, true);
  assert.equal(canceled.message.text, created.message.text);
  assert.deepEqual(canceled.message.attachments, created.message.attachments);
  assert.equal(await store.getThread('itera-core', created.thread.id), null);
  assert.deepEqual(await store.listThreadMessages('itera-core', created.thread.id), []);
});

test('read state belongs to one concrete agent reply', async () => {
  const { store } = await tempStore();
  const created = createThreadWithUserMessage({
    threadId: 'thread-read-store',
    messageId: 'message-read-question',
    text: 'Unread lifecycle?',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  await store.createThread('itera-core', created.thread, created.message);
  await store.markThreadMessageDelivered('itera-core', created.message.id, T1);
  const delivered = await store.getThreadMessage('itera-core', created.message.id);
  const replyShape = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'Unread until opened.',
    now: T2
  });
  await store.replyToThreadMessage('itera-core', created.thread.id, delivered.id, replyShape.reply);

  const read = await store.markThreadMessageRead('itera-core', replyShape.reply.id, T3);
  assert.equal(read.readAt, T3);
  assert.equal((await store.markThreadMessageRead('itera-core', replyShape.reply.id, '2026-07-15T18:04:00.000Z')).readAt, T3);
});

test('legacy Thread session columns migrate once into message ownership and are removed', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-legacy-migration-'));
  const dbPath = path.join(dataDir, 'itera.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE threads (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      context_kind TEXT,
      context_id TEXT,
      provider_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id)
    );

    CREATE INDEX idx_threads_workspace_updated
    ON threads(workspace_id, updated_at DESC, id DESC);

    CREATE INDEX idx_threads_workspace_session_updated
    ON threads(workspace_id, provider_id, session_key, updated_at DESC, id DESC);

    CREATE TABLE thread_messages (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      parent_message_id TEXT,
      role TEXT NOT NULL CHECK(role IN ('user', 'agent')),
      state TEXT CHECK(
        (role = 'user' AND state IN ('queued', 'delivered', 'answered', 'canceled')) OR
        (role = 'agent' AND state IS NULL)
      ),
      text TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      delivered_at TEXT,
      answered_at TEXT,
      canceled_at TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id),
      FOREIGN KEY (workspace_id, thread_id)
        REFERENCES threads(workspace_id, id)
        ON DELETE CASCADE,
      FOREIGN KEY (workspace_id, parent_message_id)
        REFERENCES thread_messages(workspace_id, id)
    );

    INSERT INTO threads (
      workspace_id, id, title, provider_id, session_key, created_at, updated_at
    ) VALUES (
      'itera-core', 'thread-legacy', 'Legacy Thread',
      'chatgpt', 'chat-legacy', '${T0}', '${T0}'
    );

    INSERT INTO thread_messages (
      workspace_id, id, thread_id, parent_message_id, role, state,
      text, attachments_json, created_at, updated_at
    ) VALUES (
      'itera-core', 'message-legacy', 'thread-legacy', NULL, 'user', 'queued',
      'Legacy question.', '[]', '${T0}', '${T0}'
    );
  `);
  legacy.close();

  const store = await new Store(dataDir).init();
  const threadColumns = store.db.requireDb()
    .prepare('PRAGMA table_info(threads)')
    .all()
    .map((column) => column.name);
  const messageColumns = store.db.requireDb()
    .prepare('PRAGMA table_info(thread_messages)')
    .all()
    .map((column) => column.name);

  assert.equal(threadColumns.includes('provider_id'), false);
  assert.equal(threadColumns.includes('session_key'), false);
  assert.equal(messageColumns.includes('provider_id'), true);
  assert.equal(messageColumns.includes('session_key'), true);

  const thread = await store.getThread('itera-core', 'thread-legacy');
  const message = await store.getThreadMessage('itera-core', 'message-legacy');
  assert.equal(thread.providerId, undefined);
  assert.equal(thread.sessionKey, undefined);
  assert.equal(message.providerId, 'chatgpt');
  assert.equal(message.sessionKey, 'chat-legacy');

  store.db.close();

  const restarted = await new Store(dataDir).init();
  const restartedMessage = await restarted.getThreadMessage('itera-core', 'message-legacy');
  assert.equal(restartedMessage.providerId, 'chatgpt');
  assert.equal(restartedMessage.sessionKey, 'chat-legacy');
});
