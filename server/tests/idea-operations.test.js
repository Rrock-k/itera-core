'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizeIdeas,
  applyIdeaOperations,
  pendingIdeaMessages,
  ideaUnreadCount
} = require('../src/idea-operations');

test('Idea replies target one exact user message and preserve later pending messages', () => {
  const now = '2026-07-13T18:20:15.000Z';
  const ideas = normalizeIdeas([{
    id: 'idea-race',
    title: 'Race',
    messages: [
      { id: 'user-a', role: 'user', text: 'First question', createdAt: '2026-07-13T18:18:42.000Z' },
      { id: 'user-b', role: 'user', text: 'Second question', createdAt: '2026-07-13T18:19:40.000Z' }
    ]
  }], now);

  const repliedToFirst = applyIdeaOperations({
    ideas,
    ops: [{ op: 'reply', id: 'idea-race', replyToMessageId: 'user-a', text: 'First answer' }],
    now
  });
  assert.equal(repliedToFirst.failedCount, 0);
  assert.deepEqual(pendingIdeaMessages(repliedToFirst.ideas[0]).map((message) => message.id), ['user-b']);
  assert.equal(repliedToFirst.ideas[0].messages.at(-1).replyToMessageId, 'user-a');

  const duplicate = applyIdeaOperations({
    ideas: repliedToFirst.ideas,
    ops: [{ op: 'reply', id: 'idea-race', replyToMessageId: 'user-a', text: 'Duplicate' }],
    now
  });
  assert.equal(duplicate.failedCount, 1);
  assert.match(duplicate.results[0].error, /already answered/i);
  assert.deepEqual(duplicate.ideas, repliedToFirst.ideas);

  const repliedToSecond = applyIdeaOperations({
    ideas,
    ops: [{ op: 'reply', id: 'idea-race', replyToMessageId: 'user-b', text: 'Second answer' }],
    now
  });
  assert.deepEqual(pendingIdeaMessages(repliedToSecond.ideas[0]).map((message) => message.id), ['user-a']);
});

test('legacy Idea agent messages deterministically preserve old positional semantics', () => {
  const idea = normalizeIdeas([{
    id: 'idea-legacy',
    title: 'Legacy',
    messages: [
      { id: 'user-1', role: 'user', text: 'First' },
      { id: 'user-2', role: 'user', text: 'Second' },
      { id: 'agent-1', role: 'agent', text: 'Legacy combined answer' },
      { id: 'user-3', role: 'user', text: 'Third' }
    ]
  }], '2026-07-13T18:30:00.000Z')[0];

  const legacyReply = idea.messages.find((message) => message.id === 'agent-1');
  assert.equal(legacyReply.replyToMessageId, 'user-2');
  assert.deepEqual(legacyReply.legacyReplyToMessageIds, ['user-1', 'user-2']);
  assert.deepEqual(pendingIdeaMessages(idea).map((message) => message.id), ['user-3']);
});

test('Idea chat migrates legacy threads and keeps reply and unread lifecycle canonical', () => {
  const now = '2026-07-13T18:00:00.000Z';
  const migrated = normalizeIdeas([{
    id: 'idea-1',
    title: 'Chat',
    questions: [
      { id: 'user-1', role: 'question', text: 'First message' },
      { id: 'agent-1', role: 'answer', text: 'First reply' }
    ],
    seenAnswerId: 'agent-1'
  }], now)[0];

  assert.deepEqual(migrated.messages.map(({ id, role, text }) => ({ id, role, text })), [
    { id: 'user-1', role: 'user', text: 'First message' },
    { id: 'agent-1', role: 'agent', text: 'First reply' }
  ]);
  assert.equal(migrated.seenMessageId, 'agent-1');
  assert.equal(Object.hasOwn(migrated, 'questions'), false);
  assert.equal(Object.hasOwn(migrated, 'seenAnswerId'), false);

  const messaged = applyIdeaOperations({
    ideas: [migrated],
    ops: [{ op: 'message', id: 'idea-1', messageId: 'user-2', text: 'Second message' }],
    now
  });
  assert.equal(messaged.results[0].ok, true);
  assert.deepEqual(pendingIdeaMessages(messaged.ideas[0]).map((item) => item.id), ['user-2']);
  assert.equal(ideaUnreadCount(messaged.ideas[0]), 0);

  const replied = applyIdeaOperations({
    ideas: messaged.ideas,
    ops: [{ op: 'reply', id: 'idea-1', replyToMessageId: 'user-2', text: 'Second reply' }],
    now
  });
  assert.equal(replied.results[0].ok, true);
  assert.equal(replied.results[0].replyToMessageId, 'user-2');
  assert.equal(replied.ideas[0].messages.at(-1).replyToMessageId, 'user-2');
  assert.deepEqual(pendingIdeaMessages(replied.ideas[0]), []);
  assert.equal(ideaUnreadCount(replied.ideas[0]), 1);

  const rejected = applyIdeaOperations({
    ideas: replied.ideas,
    ops: [{ op: 'reply', id: 'idea-1', replyToMessageId: 'user-2', text: 'Duplicate reply' }],
    now
  });
  assert.equal(rejected.results[0].ok, false);
  assert.match(rejected.results[0].error, /already answered/i);
  assert.deepEqual(rejected.ideas, replied.ideas);

  const seen = applyIdeaOperations({
    ideas: replied.ideas,
    ops: [{ op: 'mark_seen', id: 'idea-1' }],
    now
  });
  assert.equal(seen.results[0].ok, true);
  assert.equal(seen.ideas[0].seenMessageId, replied.results[0].messageId);
  assert.equal(ideaUnreadCount(seen.ideas[0]), 0);
});
