'use strict';

const crypto = require('node:crypto');
const { COMMAND_DELIVERY_CONTRACT } = require('./prompt-registry');
const { deliveryBodyRecord, deliveryIdForActivity, deliveryRecord } = require('./delivery-storage');

const {
  activeThreadMessages,
  appendThreadUserMessage,
  createThreadWithUserMessage,
  pendingThreadUserMessage,
  threadReplyMessageId,
  threadUnreadCount
} = require('./thread-operations');
const {
  deleteThreadAttachments,
  hydrateDeliveryFiles,
  hydrateServerFileAttachment,
  saveThreadAttachments
} = require('./terminal-output');
const { HttpError } = require('./util');

function clean(value = '', label = 'id') {
  const text = String(value || '').trim();
  if (!text) throw new HttpError(400, `${label} is required.`, undefined, 'THREAD_TARGET_REQUIRED');
  return text.slice(0, 240);
}

function taskDraftFromText(value = '') {
  const text = String(value || '');
  const pattern = /```task-draft\s*([\s\S]*?)```/gi;
  let match = null;
  let draft = null;
  while ((match = pattern.exec(text))) {
    try {
      const parsed = JSON.parse(String(match[1] || '').trim());
      const title = String(parsed?.title || '').trim();
      if (!title) continue;
      draft = {
        title: title.slice(0, 240),
        userNotes: String(parsed?.userNotes || '').trim().slice(0, 12000)
      };
    } catch {
      // Malformed blocks remain ordinary message text and can be corrected in the next turn.
    }
  }
  return draft;
}

function newThreadRuntimeId(prefix = 'thread') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
}

function routeSession(route = {}) {
  const session = route.session && typeof route.session === 'object' ? route.session : {};
  const binding = route.binding && typeof route.binding === 'object' ? route.binding : {};
  const providerId = String(session.providerId || binding.providerId || '').trim();
  const sessionKey = String(session.sessionKey || binding.sessionKey || '').trim();
  if (!providerId || !sessionKey) {
    throw new HttpError(400, 'Threads require an exact source session.', undefined, 'THREAD_SESSION_REQUIRED');
  }
  return { providerId, sessionKey };
}

function threadMessageSession(message = {}) {
  const providerId = String(message.providerId || '').trim();
  const sessionKey = String(message.sessionKey || '').trim();
  if (!providerId || !sessionKey) {
    throw new HttpError(
      409,
      'Thread message has no exact target session.',
      { messageId: message.id || null, threadId: message.threadId || null },
      'THREAD_MESSAGE_SESSION_MISSING'
    );
  }
  return { providerId, sessionKey };
}

function assertThreadMessageSession(message = {}, route = {}) {
  const actual = threadMessageSession(message);
  const expected = routeSession(route);
  if (actual.providerId !== expected.providerId || actual.sessionKey !== expected.sessionKey) {
    throw new HttpError(
      403,
      'Thread reply must come from the session addressed by this message.',
      {
        messageId: message.id || null,
        threadId: message.threadId || null,
        providerId: actual.providerId,
        sessionKey: actual.sessionKey
      },
      'THREAD_MESSAGE_SESSION_MISMATCH'
    );
  }
  return actual;
}

function routeForThreadMessage(runtime = {}, callerRoute = {}, message = {}, options = {}) {
  const session = threadMessageSession(message);
  const binding = runtime.sessionBindings?.resolve?.(session) || null;
  if (binding && binding.workspaceId !== callerRoute.workspaceId) {
    throw new HttpError(
      409,
      'Thread target session is no longer bound to this workspace.',
      {
        messageId: message.id || null,
        threadId: message.threadId || null,
        targetWorkspaceId: binding.workspaceId,
        threadWorkspaceId: callerRoute.workspaceId
      },
      'THREAD_TARGET_WORKSPACE_MISMATCH'
    );
  }
  if (options.requireBound === true && !binding) {
    throw new HttpError(
      409,
      'Thread target session is not currently bound and cannot receive a continuation.',
      { messageId: message.id || null, threadId: message.threadId || null },
      'THREAD_TARGET_SESSION_UNAVAILABLE'
    );
  }
  return {
    workspaceId: callerRoute.workspaceId,
    session: {
      ...session,
      title: binding?.title || null,
      url: binding?.url || null
    },
    binding: binding || {
      ...session,
      workspaceId: callerRoute.workspaceId,
      source: 'thread-message'
    }
  };
}

function attachmentKey(file = {}) {
  return String(file.serverFile || `${file.fileName || ''}:${file.size || 0}`).trim();
}

function threadDeliveryFiles(messages = []) {
  const files = [];
  const seen = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const file of Array.isArray(message?.attachments) ? message.attachments : []) {
      const key = attachmentKey(file);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      files.push(file);
    }
  }
  return files;
}

function threadHistoryLine(message = {}) {
  const role = message.role === 'agent' ? 'AGENT' : 'USER';
  const parent = message.parentMessageId ? ` parent=${message.parentMessageId}` : '';
  const state = message.role === 'user' ? ` state=${message.state}` : '';
  const text = String(message.text || '').trim() || '[attachments only]';
  const files = (Array.isArray(message.attachments) ? message.attachments : [])
    .map((file) => file.fileName || 'attachment')
    .filter(Boolean);
  return [
    `[${role} id=${message.id}${parent}${state}]`,
    text,
    files.length ? `attachments: ${files.join(', ')}` : null
  ].filter(Boolean).join('\n');
}

function threadDeliveryText(thread = {}, messages = [], targetMessageId = '') {
  const targetId = clean(targetMessageId, 'messageId');
  const history = activeThreadMessages(messages, thread.id);
  const target = history.find((message) => message.id === targetId) || null;
  if (!target || target.role !== 'user') {
    throw new HttpError(404, 'Thread delivery target was not found.', { threadId: thread.id, messageId: targetId }, 'THREAD_MESSAGE_NOT_FOUND');
  }

  const marker = ['ITERA', 'THREAD', 'MESSAGE', 'V1'].join('_');
  const endMarker = ['END', 'ITERA', 'THREAD', 'MESSAGE'].join('_');
  const commandMarker = ['ITERA', 'V2', 'COMMAND'].join('_');
  const commandEndMarker = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const command = {
    id: `reply-${target.id}`.slice(0, 120),
    kind: 'threads',
    action: 'reply',
    payload: {
      summary: 'Ответить на конкретное сообщение Thread',
      threadId: thread.id,
      replyToMessageId: target.id,
      text: 'Полный ответ пользователю'
    }
  };

  return [
    marker,
    `threadId: ${thread.id}`,
    `messageId: ${target.id}`,
    `title: ${thread.title}`,
    `contextRef: ${thread.contextRef ? JSON.stringify(thread.contextRef) : 'null'}`,
    '',
    'Это адресный Thread-вопрос. Ответь на него приоритетно и не закрывай никакое другое сообщение.',
    'Полный ответ помести только в payload.text команды ниже; отдельный текст ответа вне команды не нужен.',
    '',
    'Полная линейная история Thread:',
    ...history.flatMap((message, index) => [index ? '' : null, threadHistoryLine(message)]).filter(Boolean),
    '',
    COMMAND_DELIVERY_CONTRACT,
    'Сначала отправь обязательную адресную reply-команду ниже. После неё в том же ответе можно отправить дополнительные независимые top-level команды в отдельных fenced-блоках — например terminal/exec или tasks/update. У каждой команды должен быть уникальный id.',
    commandMarker,
    JSON.stringify(command, null, 2),
    commandEndMarker,
    endMarker
  ].join('\n');
}

function threadActivityRecord(thread = {}, message = {}, messages = [], route = {}) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const marker = ['ITERA', 'THREAD', 'MESSAGE', 'V1'].join('_');
  const endMarker = ['END', 'ITERA', 'THREAD', 'MESSAGE'].join('_');
  const session = assertThreadMessageSession(message, route);

  return {
    id: `thread-message:${message.id}`,
    activityId: `thread-message:${message.id}`,
    activityType: 'thread-message',
    protocol: 'ITERA_V2',
    marker,
    commandId: null,
    title: `Thread: ${thread.title}`.slice(0, 240),
    executionStatus: 'done',
    status: 'done',
    threadStatus: 'queued',
    unread: false,
    source: {
      type: 'thread-message',
      threadId: thread.id,
      threadMessageId: message.id,
      contextRef: thread.contextRef || null
    },
    openTarget: {
      threadId: thread.id,
      messageId: message.id,
      replyMessageId: null
    },
    providerId: session.providerId,
    sessionKey: session.sessionKey,
    session: route.session,
    binding: route.binding,
    workspaceId: route.workspaceId,
    createdAt: now,
    createdAtMs: nowMs,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [
      { at: now, atMs: nowMs, status: 'done', stage: 'thread-message.saved' },
      { at: now, atMs: nowMs, status: 'pending', stage: 'delivery.pending' }
    ]
  };
}

function threadActivityForMessage(records = [], threadId = '', messageId = '') {
  const safeThreadId = String(threadId || '').trim();
  const safeMessageId = String(messageId || '').trim();
  return (Array.isArray(records) ? records : []).find((record) => (
    record?.activityType === 'thread-message' &&
    record?.source?.type === 'thread-message' &&
    record?.source?.threadId === safeThreadId &&
    record?.source?.threadMessageId === safeMessageId
  )) || null;
}

function threadSummary(thread = {}, messages = []) {
  const active = activeThreadMessages(messages, thread.id);
  const latest = active.at(-1) || null;
  const pending = pendingThreadUserMessage(active, thread.id);
  const parsedDraft = latest?.role === 'agent' ? taskDraftFromText(latest.text) : null;
  const { providerId: _legacyProviderId, sessionKey: _legacySessionKey, ...projectThread } = thread;
  return {
    ...projectThread,
    unreadCount: threadUnreadCount(active, thread.id),
    pendingMessageId: pending?.id || null,
    pendingState: pending?.state || null,
    latestMessage: latest,
    taskDraft: parsedDraft ? { ...parsedDraft, messageId: latest.id } : null,
    messageCount: active.length
  };
}

async function threadDetail(store, route = {}, threadId = '') {
  const thread = await store.getThread(route.workspaceId, clean(threadId, 'threadId'));
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const messages = await store.listThreadMessages(route.workspaceId, thread.id);
  return {
    thread: threadSummary(thread, messages),
    messages: activeThreadMessages(messages, thread.id)
  };
}

async function listThreadDetails(store, route = {}) {
  const threads = await store.listThreads(route.workspaceId);
  const items = await Promise.all(threads.map(async (thread) => {
    const messages = await store.listThreadMessages(route.workspaceId, thread.id);
    return threadSummary(thread, messages);
  }));
  return {
    workspaceId: route.workspaceId,
    total: items.length,
    unreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
    items
  };
}

async function prepareThreadActivity(stampActivity, thread, message, messages, route) {
  if (typeof stampActivity !== 'function') {
    throw new HttpError(500, 'Thread runtime requires Activity stamping.', undefined, 'THREAD_ACTIVITY_STAMPER_MISSING');
  }
  const [stamped] = stampActivity([threadActivityRecord(thread, message, messages, route)], route);
  const text = threadDeliveryText(thread, messages, message.id);
  const files = threadDeliveryFiles(messages);
  const marker = ['ITERA', 'THREAD', 'MESSAGE', 'V1'].join('_');
  const endMarker = ['END', 'ITERA', 'THREAD', 'MESSAGE'].join('_');
  const body = deliveryBodyRecord(text, {
    workspaceId: route.workspaceId,
    position: stamped.position,
    createdAt: stamped.createdAt,
    updatedAt: stamped.updatedAt
  });
  const delivery = deliveryRecord({
    id: deliveryIdForActivity(stamped.id),
    activityId: stamped.id,
    workspaceId: route.workspaceId,
    sessionScopeKey: stamped.sessionScopeKey,
    status: 'pending',
    bodyId: body.id,
    files,
    confirmNeedles: [marker, `messageId: ${message.id}`, endMarker],
    deployPlan: [],
    priority: 0,
    activityType: 'thread-message',
    position: stamped.position,
    createdAt: stamped.createdAt,
    updatedAt: stamped.updatedAt
  });
  return {
    activity: { ...stamped, deliveryId: delivery.id },
    delivery,
    body
  };
}

async function createThreadTurn(runtime, route = {}, body = {}, stampActivity) {
  const { store } = runtime;
  const threadId = String(body.threadId || '').trim() || newThreadRuntimeId('thread');
  const messageId = String(body.messageId || body.id || '').trim() || newThreadRuntimeId('thread-message');
  const files = await saveThreadAttachments(store.dataDir, messageId, body.files || body.attachments);
  const session = routeSession(route);

  try {
    const created = createThreadWithUserMessage({
      threadId,
      messageId,
      text: body.text || body.message,
      attachments: files,
      contextRef: body.contextRef || null,
      providerId: session.providerId,
      sessionKey: session.sessionKey
    });
    const write = await prepareThreadActivity(
      stampActivity,
      created.thread,
      created.message,
      [created.message],
      route
    );
    const result = await store.createThreadWithActivity(
      route.workspaceId,
      created.thread,
      created.message,
      write.activity,
      write.delivery,
      write.body
    );
    await store.emit('thread.message.queued', {
      workspaceId: route.workspaceId,
      threadId: result.thread.id,
      messageId: result.message.id,
      activityId: result.activity.id,
      deliveryId: result.delivery?.id || result.activity.deliveryId || null,
      session: route.session,
      binding: route.binding
    });
    return {
      ok: true,
      workspaceId: route.workspaceId,
      ...result,
      unreadCount: 0,
      activityRoute: route
    };
  } catch (error) {
    await deleteThreadAttachments(store.dataDir, files);
    throw error;
  }
}

async function appendThreadTurn(runtime, route = {}, body = {}, stampActivity) {
  const { store } = runtime;
  const threadId = clean(body.threadId, 'threadId');
  const thread = await store.getThread(route.workspaceId, threadId);
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const messages = await store.listThreadMessages(route.workspaceId, thread.id);
  const messageId = String(body.messageId || body.id || '').trim() || newThreadRuntimeId('thread-message');
  const files = await saveThreadAttachments(store.dataDir, messageId, body.files || body.attachments);

  try {
    const appended = appendThreadUserMessage({
      thread,
      messages,
      messageId,
      text: body.text || body.message,
      attachments: files,
      providerId: route.session.providerId,
      sessionKey: route.session.sessionKey
    });
    const nextMessages = [...messages, appended.message];
    const activityRoute = routeForThreadMessage(runtime, route, appended.message, { requireBound: true });
    const write = await prepareThreadActivity(
      stampActivity,
      appended.thread,
      appended.message,
      nextMessages,
      activityRoute
    );
    const result = await store.appendThreadUserMessageWithActivity(
      route.workspaceId,
      appended.thread,
      appended.message,
      write.activity,
      write.delivery,
      write.body
    );
    await store.emit('thread.message.queued', {
      workspaceId: route.workspaceId,
      threadId: result.thread.id,
      messageId: result.message.id,
      activityId: result.activity.id,
      deliveryId: result.delivery?.id || result.activity.deliveryId || null,
      session: activityRoute.session,
      binding: activityRoute.binding
    });
    return {
      ok: true,
      workspaceId: route.workspaceId,
      ...result,
      activityRoute
    };
  } catch (error) {
    await deleteThreadAttachments(store.dataDir, files);
    throw error;
  }
}

async function cancelThreadTurn(runtime, route = {}, body = {}) {
  const { store } = runtime;
  const messageId = clean(body.messageId || body.id, 'messageId');
  const message = await store.getThreadMessage(route.workspaceId, messageId);
  if (!message) throw new HttpError(404, 'Thread message was not found.', { messageId }, 'THREAD_MESSAGE_NOT_FOUND');
  const thread = await store.getThread(route.workspaceId, message.threadId);
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const activityRoute = routeForThreadMessage(runtime, route, message);
  const activity = await store.getThreadActivityRecord(
    route.workspaceId,
    thread.id,
    message.id
  );
  if (!activity) {
    throw new HttpError(404, 'Thread delivery Activity was not found.', { threadId: thread.id, messageId }, 'THREAD_ACTIVITY_NOT_FOUND');
  }

  const restoredFiles = await hydrateDeliveryFiles(store.dataDir, message.attachments || []);
  const canceled = await store.cancelThreadDelivery(
    route.workspaceId,
    message.id,
    activity.id
  );
  await deleteThreadAttachments(store.dataDir, message.attachments || []);
  await store.emit('thread.message.canceled', {
    workspaceId: route.workspaceId,
    threadId: canceled.threadId,
    messageId: message.id,
    activityId: activity.id,
    threadDeleted: canceled.threadDeleted,
    session: activityRoute.session,
    binding: activityRoute.binding
  });
  return {
    ok: true,
    workspaceId: route.workspaceId,
    threadId: canceled.threadId,
    messageId: message.id,
    threadDeleted: canceled.threadDeleted,
    activity,
    activityRoute,
    draft: {
      text: message.text,
      files: restoredFiles
    }
  };
}

function answeredActivityPatch(activity = {}, thread = {}, reply = {}) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  return {
    ...activity,
    title: `Reply in Thread: ${thread.title}`.slice(0, 240),
    threadStatus: 'answered',
    unread: true,
    source: {
      ...(activity.source || {}),
      replyMessageId: reply.id
    },
    openTarget: {
      threadId: thread.id,
      messageId: reply.parentMessageId,
      replyMessageId: reply.id
    },
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [
      ...(Array.isArray(activity.timeline) ? activity.timeline.slice(-23) : []),
      { at: now, atMs: nowMs, status: 'answered', stage: 'thread.answered' }
    ]
  };
}

async function replyToThreadTurn(runtime, route = {}, payload = {}, activityRecords = []) {
  const { store } = runtime;
  const threadId = clean(payload.threadId, 'threadId');
  const replyToMessageId = clean(payload.replyToMessageId, 'replyToMessageId');
  const thread = await store.getThread(route.workspaceId, threadId);
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const target = await store.getThreadMessage(route.workspaceId, replyToMessageId);
  if (!target || target.threadId !== thread.id) {
    throw new HttpError(404, 'Thread reply target was not found.', { threadId, replyToMessageId }, 'THREAD_MESSAGE_NOT_FOUND');
  }
  const targetSession = assertThreadMessageSession(target, route);
  const activity = threadActivityForMessage(activityRecords, thread.id, replyToMessageId);
  if (!activity) {
    throw new HttpError(
      404,
      'Thread delivery Activity was not found for the addressed message.',
      { threadId, replyToMessageId },
      'THREAD_ACTIVITY_NOT_FOUND'
    );
  }

  const replyId = threadReplyMessageId(replyToMessageId);
  const files = await saveThreadAttachments(store.dataDir, replyId, payload.files || payload.attachments);
  const reply = {
    id: replyId,
    providerId: targetSession.providerId,
    sessionKey: targetSession.sessionKey,
    text: payload.text || payload.message,
    attachments: files,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  try {
    const result = await store.replyToThreadMessageWithActivity(
      route.workspaceId,
      thread.id,
      replyToMessageId,
      reply,
      activity.id,
      answeredActivityPatch(activity, thread, {
        ...reply,
        parentMessageId: replyToMessageId
      })
    );
    await store.emit('thread.message.answered', {
      workspaceId: route.workspaceId,
      threadId: thread.id,
      replyToMessageId,
      replyMessageId: result.reply.id,
      activityId: result.activity.id,
      session: route.session,
      binding: route.binding
    });
    return {
      ok: true,
      kind: 'threads',
      workspaceId: route.workspaceId,
      ...result,
      activityRoute: route
    };
  } catch (error) {
    await deleteThreadAttachments(store.dataDir, files);
    throw error;
  }
}

async function markThreadReplyRead(runtime, route = {}, body = {}) {
  const { store } = runtime;
  const replyMessageId = clean(body.replyMessageId || body.messageId || body.id, 'replyMessageId');
  const reply = await store.getThreadMessage(route.workspaceId, replyMessageId);
  if (!reply) throw new HttpError(404, 'Thread reply was not found.', { replyMessageId }, 'THREAD_MESSAGE_NOT_FOUND');
  const thread = await store.getThread(route.workspaceId, reply.threadId);
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const activityRoute = routeForThreadMessage(runtime, route, reply);
  const activity = await store.getThreadActivityRecord(
    route.workspaceId,
    thread.id,
    reply.parentMessageId
  );
  if (!activity) {
    throw new HttpError(404, 'Thread Activity was not found for the opened reply.', { replyMessageId }, 'THREAD_ACTIVITY_NOT_FOUND');
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const patch = {
    ...activity,
    threadStatus: 'read',
    unread: false,
    updatedAt: now,
    updatedAtMs: nowMs,
    timeline: [
      ...(Array.isArray(activity.timeline) ? activity.timeline.slice(-23) : []),
      { at: now, atMs: nowMs, status: 'read', stage: 'thread.reply.read' }
    ]
  };
  const result = await store.markThreadMessageReadWithActivity(
    route.workspaceId,
    reply.id,
    activity.id,
    patch,
    now
  );
  await store.emit('thread.message.read', {
    workspaceId: route.workspaceId,
    threadId: thread.id,
    replyMessageId: reply.id,
    activityId: activity.id,
    session: activityRoute.session,
    binding: activityRoute.binding
  });
  return {
    ok: true,
    workspaceId: route.workspaceId,
    threadId: thread.id,
    ...result,
    activityRoute
  };
}

async function readThreadAttachment(runtime, route = {}, body = {}) {
  const { store } = runtime;
  const messageId = clean(body.messageId || body.id, 'messageId');
  const serverFile = clean(body.serverFile, 'serverFile').replace(/\\/g, '/').replace(/^\/+/, '');
  const message = await store.getThreadMessage(route.workspaceId, messageId);
  if (!message) throw new HttpError(404, 'Thread message was not found.', { messageId }, 'THREAD_MESSAGE_NOT_FOUND');
  const thread = await store.getThread(route.workspaceId, message.threadId);
  if (!thread) throw new HttpError(404, 'Thread was not found.', undefined, 'THREAD_NOT_FOUND');
  const attachment = (Array.isArray(message.attachments) ? message.attachments : [])
    .find((file) => file?.encoding === 'server-file' && file.serverFile === serverFile);
  if (!attachment) {
    throw new HttpError(404, 'Thread attachment was not found.', { messageId, serverFile }, 'THREAD_ATTACHMENT_NOT_FOUND');
  }
  return {
    ok: true,
    workspaceId: route.workspaceId,
    threadId: message.threadId,
    messageId,
    attachment: await hydrateServerFileAttachment(store.dataDir, attachment)
  };
}

module.exports = {
  appendThreadTurn,
  cancelThreadTurn,
  createThreadTurn,
  listThreadDetails,
  markThreadReplyRead,
  readThreadAttachment,
  replyToThreadTurn,
  taskDraftFromText,
  threadActivityForMessage,
  threadActivityRecord,
  threadDeliveryText,
  threadDetail
};
