'use strict';

const crypto = require('node:crypto');

const USER_MESSAGE_STATES = new Set(['queued', 'delivered', 'answered', 'canceled']);
const PENDING_USER_MESSAGE_STATES = new Set(['queued', 'delivered']);

function cleanId(value = '', label = 'id') {
  const id = String(value || '').trim();
  if (!id) throw new Error(`${label} is required.`);
  return id.slice(0, 240);
}

function cleanMessageText(value = '', attachments = []) {
  const text = String(value || '').trim();
  if (!text && !(Array.isArray(attachments) && attachments.length)) {
    throw new Error('Thread message requires text or at least one attachment.');
  }
  return text;
}

function normalizedTime(value = '', fallback = new Date().toISOString()) {
  const text = String(value || '').trim();
  return text && Number.isFinite(Date.parse(text)) ? text : fallback;
}

function normalizeContextRef(value = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kind = String(value.kind || '').trim().toLowerCase();
  const id = String(value.id || '').trim();
  if (!kind || !id) return null;
  return {
    kind: kind.slice(0, 80),
    id: id.slice(0, 240)
  };
}

function normalizeThreadAttachments(items = []) {
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .slice(0, 8)
    .map((item) => ({
      fileName: String(item.fileName || item.name || 'attachment.bin').trim().slice(0, 180) || 'attachment.bin',
      mimeType: String(item.mimeType || item.type || 'application/octet-stream').trim().slice(0, 160) || 'application/octet-stream',
      encoding: String(item.encoding || '').trim() || null,
      serverFile: String(item.serverFile || '').trim() || null,
      size: Math.max(0, Number(item.size || item.originalBytes || 0) || 0),
      originalBytes: Math.max(0, Number(item.originalBytes || item.size || 0) || 0)
    }));
}

function threadTitleFromText(value = '', attachments = []) {
  const text = String(value || '').trim();
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  if (firstLine) return firstLine.replace(/\s+/g, ' ').slice(0, 120);
  const firstFile = String(attachments?.[0]?.fileName || attachments?.[0]?.name || '').trim();
  return firstFile ? `Attachment: ${firstFile}`.slice(0, 120) : 'Thread';
}

function normalizeThread(item = {}, now = new Date().toISOString()) {
  const createdAt = normalizedTime(item.createdAt, now);
  const workspaceId = String(item.workspaceId || '').trim();
  return {
    ...(workspaceId ? { workspaceId } : {}),
    id: cleanId(item.id, 'Thread id'),
    title: String(item.title || '').trim().slice(0, 120) || 'Thread',
    contextRef: normalizeContextRef(item.contextRef),
    createdAt,
    updatedAt: normalizedTime(item.updatedAt, createdAt)
  };
}

function normalizeThreadMessage(item = {}, now = new Date().toISOString()) {
  const role = String(item.role || '').trim().toLowerCase();
  if (!['user', 'agent'].includes(role)) throw new Error('Thread message role must be user or agent.');
  const createdAt = normalizedTime(item.createdAt, now);
  const workspaceId = String(item.workspaceId || '').trim();
  const parentMessageId = String(item.parentMessageId || '').trim() || null;
  const attachments = normalizeThreadAttachments(item.attachments);
  const providerId = String(item.providerId || '').trim();
  const sessionKey = String(item.sessionKey || '').trim();
  if (Boolean(providerId) !== Boolean(sessionKey)) {
    throw new Error('Thread message session must include both providerId and sessionKey.');
  }
  const message = {
    ...(workspaceId ? { workspaceId } : {}),
    id: cleanId(item.id, 'Thread message id'),
    threadId: cleanId(item.threadId, 'Thread message threadId'),
    parentMessageId: parentMessageId ? parentMessageId.slice(0, 240) : null,
    role,
    ...(providerId && sessionKey
      ? {
          providerId: cleanId(providerId, 'Thread message providerId'),
          sessionKey: cleanId(sessionKey, 'Thread message sessionKey')
        }
      : {}),
    text: cleanMessageText(item.text, attachments),
    attachments,
    createdAt,
    updatedAt: normalizedTime(item.updatedAt, createdAt)
  };

  if (role === 'user') {
    const state = String(item.state || 'queued').trim().toLowerCase();
    if (!USER_MESSAGE_STATES.has(state)) throw new Error(`Unsupported Thread user message state: ${state || '(missing)'}.`);
    message.state = state;
    message.deliveredAt = state === 'delivered' || state === 'answered'
      ? normalizedTime(item.deliveredAt, message.updatedAt)
      : null;
    message.answeredAt = state === 'answered'
      ? normalizedTime(item.answeredAt, message.updatedAt)
      : null;
    message.canceledAt = state === 'canceled'
      ? normalizedTime(item.canceledAt, message.updatedAt)
      : null;
  } else {
    message.readAt = item.readAt ? normalizedTime(item.readAt, message.updatedAt) : null;
  }

  return message;
}

function compareMessages(left = {}, right = {}) {
  const time = Date.parse(String(left.createdAt || '')) - Date.parse(String(right.createdAt || ''));
  if (time) return time;
  return String(left.id || '').localeCompare(String(right.id || ''));
}

function threadMessages(messages = [], threadId = '') {
  const id = cleanId(threadId, 'Thread id');
  return (Array.isArray(messages) ? messages : [])
    .map((item) => normalizeThreadMessage(item))
    .filter((item) => item.threadId === id)
    .sort(compareMessages);
}

function activeThreadMessages(messages = [], threadId = '') {
  return threadMessages(messages, threadId)
    .filter((message) => !(message.role === 'user' && message.state === 'canceled'));
}

function latestThreadMessage(messages = [], threadId = '') {
  return activeThreadMessages(messages, threadId).at(-1) || null;
}

function pendingThreadUserMessage(messages = [], threadId = '') {
  return activeThreadMessages(messages, threadId)
    .find((message) => message.role === 'user' && PENDING_USER_MESSAGE_STATES.has(message.state)) || null;
}

function threadUnreadCount(messages = [], threadId = '') {
  return activeThreadMessages(messages, threadId)
    .filter((message) => message.role === 'agent' && !message.readAt)
    .length;
}

function threadPathToMessage(messages = [], threadId = '', messageId = '') {
  const items = threadMessages(messages, threadId);
  const byId = new Map(items.map((message) => [message.id, message]));
  const targetId = cleanId(messageId, 'Thread message id');
  let current = byId.get(targetId) || null;
  if (!current) throw new Error('Thread message was not found.');

  const seen = new Set();
  const path = [];
  while (current) {
    if (seen.has(current.id)) throw new Error('Thread message ancestry contains a cycle.');
    seen.add(current.id);
    path.push(current);
    current = current.parentMessageId ? byId.get(current.parentMessageId) || null : null;
  }
  return path.reverse();
}

function threadReplyMessageId(targetMessageId = '') {
  const target = cleanId(targetMessageId, 'replyToMessageId');
  const digest = crypto.createHash('sha256').update(target).digest('hex').slice(0, 32);
  return `thread-reply-${digest}`;
}

function createThreadWithUserMessage({
  threadId,
  messageId,
  text,
  attachments = [],
  contextRef = null,
  providerId,
  sessionKey,
  now = new Date().toISOString()
} = {}) {
  const normalizedAttachments = normalizeThreadAttachments(attachments);
  const messageText = cleanMessageText(text, normalizedAttachments);
  const thread = normalizeThread({
    id: threadId,
    title: threadTitleFromText(messageText, normalizedAttachments),
    contextRef,
    createdAt: now,
    updatedAt: now
  }, now);
  const message = normalizeThreadMessage({
    id: messageId,
    threadId: thread.id,
    parentMessageId: null,
    role: 'user',
    providerId,
    sessionKey,
    text: messageText,
    attachments: normalizedAttachments,
    state: 'queued',
    createdAt: now,
    updatedAt: now
  }, now);
  return { thread, message };
}

function appendThreadUserMessage({
  thread,
  messages = [],
  messageId,
  text,
  attachments = [],
  providerId,
  sessionKey,
  now = new Date().toISOString()
} = {}) {
  const normalizedThread = normalizeThread(thread, now);
  const items = activeThreadMessages(messages, normalizedThread.id);
  const pending = pendingThreadUserMessage(items, normalizedThread.id);
  if (pending) throw new Error('Thread already has a user message waiting for an answer.');

  const latest = items.at(-1) || null;
  if (!latest || latest.role !== 'agent') {
    throw new Error('Thread can continue only after the agent has answered.');
  }
  return {
    thread: { ...normalizedThread, updatedAt: now },
    message: normalizeThreadMessage({
      id: messageId,
      threadId: normalizedThread.id,
      parentMessageId: latest.id,
      role: 'user',
      providerId,
      sessionKey,
      text,
      attachments,
      state: 'queued',
      createdAt: now,
      updatedAt: now
    }, now)
  };
}

function deliverThreadUserMessage(message = {}, now = new Date().toISOString()) {
  const current = normalizeThreadMessage(message, now);
  if (current.role !== 'user' || current.state !== 'queued') {
    throw new Error('Only a queued user Thread message can be marked delivered.');
  }
  return normalizeThreadMessage({
    ...current,
    state: 'delivered',
    deliveredAt: now,
    updatedAt: now
  }, now);
}

function cancelThreadUserMessage(message = {}, now = new Date().toISOString()) {
  const current = normalizeThreadMessage(message, now);
  if (current.role !== 'user' || current.state !== 'queued') {
    throw new Error('Thread delivery can be canceled only while the user message is queued.');
  }
  const canceled = normalizeThreadMessage({
    ...current,
    state: 'canceled',
    canceledAt: now,
    updatedAt: now
  }, now);
  return {
    message: canceled,
    draft: {
      text: current.text,
      attachments: current.attachments
    }
  };
}

function replyToThreadMessage({
  thread,
  messages = [],
  replyToMessageId,
  text,
  attachments = [],
  now = new Date().toISOString()
} = {}) {
  const normalizedThread = normalizeThread(thread, now);
  const items = threadMessages(messages, normalizedThread.id);
  const targetId = cleanId(replyToMessageId, 'replyToMessageId');
  const target = items.find((message) => message.id === targetId) || null;
  if (!target) throw new Error('Thread reply target was not found.');
  if (target.role !== 'user') throw new Error('Thread replies must target a user message.');
  if (target.state !== 'delivered') throw new Error('Thread reply target is not waiting for an answer.');
  if (items.some((message) => message.role === 'agent' && message.parentMessageId === target.id)) {
    throw new Error('Thread user message already has an agent reply.');
  }

  const reply = normalizeThreadMessage({
    id: threadReplyMessageId(target.id),
    threadId: normalizedThread.id,
    parentMessageId: target.id,
    role: 'agent',
    providerId: target.providerId,
    sessionKey: target.sessionKey,
    text,
    attachments,
    readAt: null,
    createdAt: now,
    updatedAt: now
  }, now);
  const answered = normalizeThreadMessage({
    ...target,
    state: 'answered',
    answeredAt: now,
    updatedAt: now
  }, now);

  return {
    thread: { ...normalizedThread, updatedAt: now },
    target: answered,
    reply
  };
}

function markThreadMessageRead(message = {}, now = new Date().toISOString()) {
  const current = normalizeThreadMessage(message, now);
  if (current.role !== 'agent') throw new Error('Only an agent Thread message can be marked read.');
  if (current.readAt) return current;
  return normalizeThreadMessage({ ...current, readAt: now, updatedAt: now }, now);
}

module.exports = {
  PENDING_USER_MESSAGE_STATES,
  USER_MESSAGE_STATES,
  activeThreadMessages,
  appendThreadUserMessage,
  cancelThreadUserMessage,
  createThreadWithUserMessage,
  deliverThreadUserMessage,
  latestThreadMessage,
  markThreadMessageRead,
  normalizeContextRef,
  normalizeThread,
  normalizeThreadAttachments,
  normalizeThreadMessage,
  pendingThreadUserMessage,
  replyToThreadMessage,
  threadMessages,
  threadPathToMessage,
  threadReplyMessageId,
  threadTitleFromText,
  threadUnreadCount
};
