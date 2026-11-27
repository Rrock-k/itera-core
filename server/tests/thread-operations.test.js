'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  appendThreadUserMessage,
  cancelThreadUserMessage,
  createThreadWithUserMessage,
  deliverThreadUserMessage,
  markThreadMessageRead,
  pendingThreadUserMessage,
  replyToThreadMessage,
  threadPathToMessage,
  threadReplyMessageId,
  threadUnreadCount
} = require('../src/thread-operations');

const T0 = '2026-07-15T18:00:00.000Z';
const T1 = '2026-07-15T18:01:00.000Z';
const T2 = '2026-07-15T18:02:00.000Z';
const T3 = '2026-07-15T18:03:00.000Z';

test('new Thread starts with one queued immutable user message', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-1',
    messageId: 'thread-message-1',
    text: 'Question about architecture\nwith more context.',
    attachments: [{
      fileName: 'diagram.png',
      mimeType: 'image/png',
      encoding: 'server-file',
      serverFile: 'attachments/thread/diagram.png',
      size: 12
    }],
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });

  assert.equal(created.thread.id, 'thread-1');
  assert.equal(created.thread.title, 'Question about architecture');
  assert.equal(created.message.threadId, 'thread-1');
  assert.equal(created.message.parentMessageId, null);
  assert.equal(created.message.role, 'user');
  assert.equal(created.message.state, 'queued');
  assert.equal(created.message.text, 'Question about architecture\nwith more context.');
  assert.equal(created.message.attachments[0].serverFile, 'attachments/thread/diagram.png');
  assert.equal(pendingThreadUserMessage([created.message], created.thread.id).id, created.message.id);
});

test('queued delivery can be canceled and returned to the composer', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-cancel',
    messageId: 'message-cancel',
    text: 'Let me refine this first.',
    attachments: [{ fileName: 'notes.txt', mimeType: 'text/plain', size: 9 }],
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });

  const canceled = cancelThreadUserMessage(created.message, T1);
  assert.equal(canceled.message.state, 'canceled');
  assert.equal(canceled.message.canceledAt, T1);
  assert.equal(canceled.draft.text, created.message.text);
  assert.deepEqual(canceled.draft.attachments, created.message.attachments);
  assert.equal(pendingThreadUserMessage([canceled.message], created.thread.id), null);
  assert.equal(created.message.state, 'queued', 'the original value remains immutable');

  assert.throws(
    () => cancelThreadUserMessage(canceled.message, T2),
    /only while the user message is queued/i
  );
});

test('one Thread cannot accept a second user turn before the agent answer', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-linear',
    messageId: 'message-first',
    text: 'First question.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });

  assert.throws(
    () => appendThreadUserMessage({
      thread: created.thread,
      messages: [created.message],
      messageId: 'message-second',
      text: 'Second question too early.',
      now: T1
    }),
    /already has a user message waiting/i
  );
});

test('delivered user message receives one deterministic agent reply and becomes unread', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-reply',
    messageId: 'message-question',
    text: 'How should this work?',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  const delivered = deliverThreadUserMessage(created.message, T1);
  const replied = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'Use one linear pending turn.',
    now: T2
  });

  assert.equal(delivered.state, 'delivered');
  assert.equal(replied.target.state, 'answered');
  assert.equal(replied.target.answeredAt, T2);
  assert.equal(replied.reply.id, threadReplyMessageId(delivered.id));
  assert.equal(replied.reply.parentMessageId, delivered.id);
  assert.equal(replied.reply.role, 'agent');
  assert.equal(replied.reply.readAt, null);
  assert.equal(threadUnreadCount([replied.target, replied.reply], created.thread.id), 1);
  assert.equal(pendingThreadUserMessage([replied.target, replied.reply], created.thread.id), null);

  assert.throws(
    () => replyToThreadMessage({
      thread: created.thread,
      messages: [replied.target, replied.reply],
      replyToMessageId: delivered.id,
      text: 'Duplicate answer.',
      now: T3
    }),
    /not waiting|already has an agent reply/i
  );
});

test('Thread continues only after the reply and keeps a single linear ancestry path', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-chain',
    messageId: 'message-root',
    text: 'Root question.',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  const delivered = deliverThreadUserMessage(created.message, T1);
  const replied = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'Root answer.',
    now: T2
  });
  const continued = appendThreadUserMessage({
    thread: replied.thread,
    messages: [replied.target, replied.reply],
    messageId: 'message-follow-up',
    text: 'Follow-up question.',
    providerId: 'chatgpt',
    sessionKey: 'chat-2',
    now: T3
  });

  assert.equal(continued.message.parentMessageId, replied.reply.id);
  assert.equal(continued.message.providerId, 'chatgpt');
  assert.equal(continued.message.sessionKey, 'chat-2');
  assert.equal(continued.message.state, 'queued');
  assert.deepEqual(
    threadPathToMessage(
      [replied.target, replied.reply, continued.message],
      created.thread.id,
      continued.message.id
    ).map((message) => message.id),
    [created.message.id, replied.reply.id, continued.message.id]
  );
});

test('opening a concrete agent reply marks only that reply read', () => {
  const created = createThreadWithUserMessage({
    threadId: 'thread-read',
    messageId: 'message-read-question',
    text: 'Read lifecycle?',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    now: T0
  });
  const delivered = deliverThreadUserMessage(created.message, T1);
  const replied = replyToThreadMessage({
    thread: created.thread,
    messages: [delivered],
    replyToMessageId: delivered.id,
    text: 'Mark this reply only.',
    now: T2
  });
  const read = markThreadMessageRead(replied.reply, T3);

  assert.equal(read.readAt, T3);
  assert.equal(threadUnreadCount([replied.target, read], created.thread.id), 0);
  assert.equal(markThreadMessageRead(read, '2026-07-15T18:04:00.000Z').readAt, T3);
  assert.throws(() => markThreadMessageRead(replied.target, T3), /only an agent/i);
});
