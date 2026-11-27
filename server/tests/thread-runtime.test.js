'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Store } = require('./test-store');
const { deliveryWithStatus } = require('../src/delivery-storage');
const {
  appendThreadTurn,
  cancelThreadTurn,
  createThreadTurn,
  listThreadDetails,
  markThreadReplyRead,
  replyToThreadTurn,
  taskDraftFromText,
  threadDeliveryText
} = require('../src/thread-runtime');

function route(sessionKey = 'chat-1') {
  return {
    workspaceId: 'itera-core',
    session: { providerId: 'chatgpt', sessionKey },
    binding: { providerId: 'chatgpt', sessionKey, workspaceId: 'itera-core' }
  };
}

function stamp(records = [], currentRoute = {}) {
  return records.map((record) => ({
    ...record,
    id: `activity:scope:${record.id}`,
    activityId: record.activityId || record.id,
    providerId: currentRoute.session.providerId,
    sessionKey: currentRoute.session.sessionKey,
    sessionScopeKey: 'scope'
  }));
}

async function fixture() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-thread-runtime-'));
  const store = await new Store(dataDir).init();
  const sessionBindings = {
    resolve(session = {}) {
      const sessionKey = String(session.sessionKey || '').trim();
      if (!['chat-1', 'chat-2'].includes(sessionKey)) return null;
      return {
        providerId: 'chatgpt',
        sessionKey,
        workspaceId: 'itera-core',
        title: sessionKey,
        url: `https://chatgpt.com/c/${sessionKey}`
      };
    }
  };
  return { runtime: { store, sessionBindings }, store, route: route() };
}

async function activities(store) {
  return store.listRecords('itera-core', 'activity');
}

test('Thread delivery contains full linear history and an exact addressed V2 reply command', async () => {
  const text = threadDeliveryText({
    id: 'thread-history',
    title: 'History contract',
    contextRef: { kind: 'task', id: 'IT-165' }
  }, [
    {
      id: 'message-user-1',
      threadId: 'thread-history',
      parentMessageId: null,
      role: 'user',
      state: 'answered',
      text: 'First question.',
      attachments: [],
      createdAt: '2026-07-15T18:00:00.000Z',
      updatedAt: '2026-07-15T18:00:00.000Z',
      deliveredAt: '2026-07-15T18:01:00.000Z',
      answeredAt: '2026-07-15T18:02:00.000Z',
      canceledAt: null
    },
    {
      id: 'message-agent-1',
      threadId: 'thread-history',
      parentMessageId: 'message-user-1',
      role: 'agent',
      text: 'First answer.',
      attachments: [],
      readAt: null,
      createdAt: '2026-07-15T18:02:00.000Z',
      updatedAt: '2026-07-15T18:02:00.000Z'
    },
    {
      id: 'message-user-2',
      threadId: 'thread-history',
      parentMessageId: 'message-agent-1',
      role: 'user',
      state: 'queued',
      text: 'Follow-up question.',
      attachments: [],
      createdAt: '2026-07-15T18:03:00.000Z',
      updatedAt: '2026-07-15T18:03:00.000Z',
      deliveredAt: null,
      answeredAt: null,
      canceledAt: null
    }
  ], 'message-user-2');

  assert.match(text, /ITERA_THREAD_MESSAGE_V1/);
  assert.match(text, /First question\./);
  assert.match(text, /First answer\./);
  assert.match(text, /Follow-up question\./);
  assert.match(text, /"kind": "threads"/);
  assert.doesNotMatch(text, /"project"\s*:/);
  assert.match(text, /"action": "reply"/);
  assert.match(text, /"replyToMessageId": "message-user-2"/);
  assert.match(text, /Протокол-команды помещай только в финальный ответ/);
  assert.match(text, /extension сканирует только финальное сообщение assistant/);
  assert.match(text, /Команда в reasoning, analysis, черновике, commentary или промежуточном сообщении невидима для Gate/);
  assert.match(text, /Сначала отправь обязательную адресную reply-команду/);
  assert.match(text, /После неё в том же ответе можно отправить дополнительные независимые top-level команды/);
  assert.match(text, /например terminal\/exec или tasks\/update/);
  assert.match(text, /У каждой команды должен быть уникальный id/);
  assert.doesNotMatch(text, /Отправь ровно одну top-level команду/);
  assert.match(text, /END_ITERA_THREAD_MESSAGE$/);
});

test('latest valid task-draft block becomes the server-owned draft projection', () => {
  const draft = taskDraftFromText([
    'Первый вариант:',
    '```task-draft',
    '{"title":"Старый вариант","userNotes":"Старый контекст"}',
    '```',
    'Исправленный вариант:',
    '```task-draft',
    '{"title":"Новая задача","userNotes":"Полный контекст и требования"}',
    '```'
  ].join('\n'));

  assert.deepEqual(draft, {
    title: 'Новая задача',
    userNotes: 'Полный контекст и требования'
  });
  assert.equal(taskDraftFromText('```task-draft\n{bad json}\n```'), null);
  assert.equal(taskDraftFromText('Обычный ответ без draft.'), null);
});

test('file-only root Thread is queued atomically and cancel restores the draft bytes', async () => {
  const { runtime, store, route: currentRoute } = await fixture();
  const created = await createThreadTurn(runtime, currentRoute, {
    threadId: 'thread-file-only',
    messageId: 'message-file-only',
    files: [{
      fileName: 'note.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('note').toString('base64')
    }]
  }, stamp);

  assert.equal(created.thread.title, 'Attachment: note.txt');
  assert.equal(created.message.text, '');
  assert.equal(created.message.state, 'queued');
  assert.equal(created.delivery.status, 'pending');
  assert.equal(created.delivery.id, `delivery:${created.activity.id}`);
  assert.equal(created.activity.deliveryId, created.delivery.id);
  const queuedBody = await store.getDeliveryPayload('itera-core', created.delivery.id);
  assert.match(queuedBody.payload.text, /\[attachments only\]/);

  const canceled = await cancelThreadTurn(
    runtime,
    currentRoute,
    { messageId: created.message.id },
    await activities(store)
  );
  assert.equal(canceled.threadDeleted, true);
  assert.equal(canceled.draft.text, '');
  assert.equal(canceled.draft.files.length, 1);
  assert.equal(Buffer.from(canceled.draft.files[0].contentBase64, 'base64').toString('utf8'), 'note');
  assert.equal(await store.getThread('itera-core', created.thread.id), null);
  assert.deepEqual(await activities(store), []);
});

test('addressed reply projects unread Activity and exact open marks only that reply read', async () => {
  const { runtime, store, route: currentRoute } = await fixture();
  const created = await createThreadTurn(runtime, currentRoute, {
    threadId: 'thread-reply-runtime',
    messageId: 'message-reply-runtime',
    text: 'Please answer this exact message.'
  }, stamp);

  const claimed = await store.claimNextDelivery('itera-core', 'scope', {
    claimedBy: 'controller-a'
  });
  assert.equal(claimed.delivery.id, created.delivery.id);
  assert.equal(claimed.delivery.status, 'sending');
  await store.confirmCanonicalThreadDelivery(
    'itera-core',
    created.message.id,
    claimed.delivery.id,
    'sending',
    deliveryWithStatus(claimed.delivery, 'confirmed', {})
  );

  const answered = await replyToThreadTurn(runtime, currentRoute, {
    threadId: created.thread.id,
    replyToMessageId: created.message.id,
    text: 'Exact answer.'
  }, await activities(store));

  assert.equal(answered.target.state, 'answered');
  assert.equal(answered.reply.parentMessageId, created.message.id);
  assert.equal(answered.reply.readAt, null);
  assert.equal(answered.activity.unread, true);
  assert.equal(answered.activity.threadStatus, 'answered');
  assert.equal(answered.activity.openTarget.replyMessageId, answered.reply.id);
  assert.doesNotMatch(answered.activity.title, /Exact answer\./);

  const read = await markThreadReplyRead(runtime, currentRoute, {
    replyMessageId: answered.reply.id
  }, await activities(store));
  assert.ok(read.reply.readAt);
  assert.equal(read.activity.unread, false);
  assert.equal(read.activity.threadStatus, 'read');

  const listed = await listThreadDetails(store, currentRoute);
  assert.equal(listed.total, 1);
  assert.equal(listed.unreadCount, 0);
  assert.equal(listed.items[0].pendingMessageId, null);
  assert.equal(listed.items[0].latestMessage.id, answered.reply.id);
});

test('Thread reads are project-global while each new user write follows the current caller session', async () => {
  const { runtime, store } = await fixture();
  const firstSession = route('chat-1');
  const secondSession = route('chat-2');
  const created = await createThreadTurn(runtime, firstSession, {
    threadId: 'thread-cross-session',
    messageId: 'message-cross-session-root',
    text: 'Root question from the first session.'
  }, stamp);

  const rootClaim = await store.claimNextDelivery('itera-core', 'scope', {
    claimedBy: 'controller-first'
  });
  assert.equal(rootClaim.delivery.id, created.delivery.id);
  await store.confirmCanonicalThreadDelivery(
    'itera-core',
    created.message.id,
    rootClaim.delivery.id,
    'sending',
    deliveryWithStatus(rootClaim.delivery, 'confirmed', {})
  );

  const firstAnswer = await replyToThreadTurn(runtime, firstSession, {
    threadId: created.thread.id,
    replyToMessageId: created.message.id,
    text: 'Answer written in the first session.'
  }, await activities(store));

  const visibleFromSecondSession = await listThreadDetails(store, secondSession);
  assert.equal(visibleFromSecondSession.total, 1);
  assert.equal(visibleFromSecondSession.items[0].id, created.thread.id);
  assert.equal(visibleFromSecondSession.items[0].providerId, undefined);
  assert.equal(visibleFromSecondSession.items[0].sessionKey, undefined);

  const followUp = await appendThreadTurn(runtime, secondSession, {
    threadId: created.thread.id,
    messageId: 'message-cross-session-follow-up',
    text: 'Follow-up submitted while viewing from the second session.'
  }, stamp);

  assert.equal(followUp.message.parentMessageId, firstAnswer.reply.id);
  assert.equal(followUp.message.providerId, 'chatgpt');
  assert.equal(followUp.message.sessionKey, 'chat-2');
  assert.equal(followUp.activity.providerId, 'chatgpt');
  assert.equal(followUp.activity.sessionKey, 'chat-2');
  assert.equal(followUp.activityRoute.session.sessionKey, 'chat-2');

  const followUpClaim = await store.claimNextDelivery('itera-core', 'scope', {
    claimedBy: 'controller-first'
  });
  assert.equal(followUpClaim.delivery.id, followUp.delivery.id);
  await store.confirmCanonicalThreadDelivery(
    'itera-core',
    followUp.message.id,
    followUpClaim.delivery.id,
    'sending',
    deliveryWithStatus(followUpClaim.delivery, 'confirmed', {})
  );

  const secondAnswer = await replyToThreadTurn(runtime, secondSession, {
    threadId: created.thread.id,
    replyToMessageId: followUp.message.id,
    text: 'Answer written in the second session.'
  }, await activities(store));
  assert.equal(secondAnswer.reply.providerId, 'chatgpt');
  assert.equal(secondAnswer.reply.sessionKey, 'chat-2');

  const readFromSecondSession = await markThreadReplyRead(runtime, secondSession, {
    replyMessageId: secondAnswer.reply.id
  });
  assert.ok(readFromSecondSession.reply.readAt);
});
