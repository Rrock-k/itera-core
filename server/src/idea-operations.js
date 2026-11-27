'use strict';

const IDEA_MESSAGE_LIMIT = 60;

function normalizeIdeaRole(value = '') {
  const role = String(value || '').trim().toLowerCase();
  return ['agent', 'assistant', 'answer'].includes(role) ? 'agent' : 'user';
}

function normalizeIdeaMessage(item = {}, index = 0, now = new Date().toISOString()) {
  const replyToMessageId = String(item.replyToMessageId || '').trim() || null;
  const text = String(item.text || item.message || item.question || item.answer || '').trim();
  if (!text) return null;

  const {
    message: _message,
    question: _question,
    answer: _answer,
    type: _type,
    ...rest
  } = item;

  return {
    ...rest,
    id: String(item.id || `idea-message-${Date.now().toString(36)}-${index}`).trim(),
    role: normalizeIdeaRole(item.role || item.type),
    text,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    createdAt: item.createdAt || item.updatedAt || now,
    updatedAt: item.updatedAt || item.createdAt || now
  };
}

function normalizeIdeaReplyLinks(messages = []) {
  const normalized = [];
  const unansweredUserIds = [];
  const repliedUserIds = new Set();

  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'user') {
      normalized.push(message);
      unansweredUserIds.push(String(message.id || ''));
      continue;
    }

    if (message?.role !== 'agent') {
      normalized.push(message);
      continue;
    }

    const replyToMessageId = String(message.replyToMessageId || '').trim();
    if (replyToMessageId) {
      repliedUserIds.add(replyToMessageId);
      normalized.push(message);
      continue;
    }

    const legacyReplyToMessageIds = unansweredUserIds.filter((id) => id && !repliedUserIds.has(id));
    legacyReplyToMessageIds.forEach((id) => repliedUserIds.add(id));
    normalized.push(legacyReplyToMessageIds.length
      ? {
          ...message,
          replyToMessageId: legacyReplyToMessageIds.at(-1),
          legacyReplyToMessageIds
        }
      : message);
  }

  return normalized;
}

function normalizeIdea(item = {}, index = 0, now = new Date().toISOString()) {
  const text = String(item.text || item.notes || '').trim();
  const rawTitle = String(item.title || item.name || '').trim();
  const fallbackTitle = text.split('\n').map((line) => line.trim()).find(Boolean) || '';
  const title = (rawTitle || fallbackTitle).slice(0, 160);
  if (!title && !text) return null;

  const sourceMessages = Array.isArray(item.messages)
    ? item.messages
    : Array.isArray(item.questions)
      ? item.questions
      : Array.isArray(item.thread)
        ? item.thread
        : [];
  const messages = normalizeIdeaReplyLinks(sourceMessages
    .map((message, messageIndex) => normalizeIdeaMessage(message, messageIndex, now))
    .filter(Boolean))
    .slice(-IDEA_MESSAGE_LIMIT);
  const seenMessageId = String(item.seenMessageId || item.seenAnswerId || '').trim() || null;
  const {
    notes: _notes,
    name: _name,
    messages: _messages,
    questions: _questions,
    thread: _thread,
    seenAnswerId: _seenAnswerId,
    seenMessageId: _seenMessageId,
    op: _op,
    action: _action,
    index: _index,
    before: _before,
    after: _after,
    ...rest
  } = item;

  return {
    ...rest,
    id: String(item.id || `idea-${Date.now().toString(36)}-${index}`).trim(),
    title: title || 'Idea',
    text: text || title || rawTitle,
    messages,
    seenMessageId,
    createdAt: item.createdAt || item.updatedAt || now,
    updatedAt: item.updatedAt || item.createdAt || now
  };
}

function normalizeIdeas(items = [], now = new Date().toISOString()) {
  return (Array.isArray(items) ? items : [])
    .map((item, index) => normalizeIdea(item, index, now))
    .filter(Boolean);
}

function latestIdeaAgentMessage(idea = {}) {
  const messages = Array.isArray(idea.messages) ? idea.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'agent') return messages[index];
  }
  return null;
}

function pendingIdeaMessages(idea = {}) {
  const messages = Array.isArray(idea.messages) ? idea.messages : [];
  const repliedUserIds = new Set();
  const precedingUserIds = [];

  for (const message of messages) {
    const role = normalizeIdeaRole(message?.role || message?.type);
    if (role === 'user') {
      const id = String(message?.id || '').trim();
      if (id) precedingUserIds.push(id);
      continue;
    }

    const explicitReplyIds = [
      String(message?.replyToMessageId || '').trim(),
      ...(Array.isArray(message?.legacyReplyToMessageIds)
        ? message.legacyReplyToMessageIds.map((id) => String(id || '').trim())
        : [])
    ].filter(Boolean);

    if (explicitReplyIds.length) {
      explicitReplyIds.forEach((id) => repliedUserIds.add(id));
    } else {
      precedingUserIds.forEach((id) => repliedUserIds.add(id));
    }
  }

  return messages.filter((message) => (
    normalizeIdeaRole(message?.role || message?.type) === 'user' &&
    !repliedUserIds.has(String(message.id || '').trim())
  ));
}

function ideaUnreadCount(idea = {}) {
  const messages = Array.isArray(idea.messages) ? idea.messages : [];
  const seenMessageId = String(idea.seenMessageId || '').trim();
  const seenIndex = seenMessageId
    ? messages.findIndex((message) => String(message?.id || '') === seenMessageId)
    : -1;
  return messages
    .slice(seenIndex + 1)
    .filter((message) => message?.role === 'agent')
    .length;
}

function ideaIndex(items = [], op = {}) {
  const id = String(op.id || op.ideaId || '').trim();
  if (id) {
    const byId = items.findIndex((item) => String(item.id || '') === id);
    if (byId !== -1) return byId;
  }

  const title = String(op.matchTitle || op.title || '').trim().toLowerCase();
  return title
    ? items.findIndex((item) => String(item.title || '').trim().toLowerCase() === title)
    : -1;
}

function boundedIndex(value, length) {
  const index = Number(value);
  if (!Number.isFinite(index)) return -1;
  return Math.max(0, Math.min(Math.floor(index), Math.max(0, length)));
}

function insertAt(items, item, index) {
  const safeIndex = index < 0 ? items.length : boundedIndex(index, items.length);
  items.splice(safeIndex, 0, item);
}

function appendIdeaMessage(idea = {}, op = {}, role = 'user', index = 0, now = new Date().toISOString()) {
  const text = String(op.text || op.message || op.answer || '').trim();
  if (!text) return { ok: false, error: 'Idea message text is required.' };

  const messages = Array.isArray(idea.messages) ? idea.messages : [];
  let replyToMessageId = null;
  if (role === 'agent') {
    replyToMessageId = String(op.replyToMessageId || '').trim();
    if (!replyToMessageId) {
      return { ok: false, error: 'Idea replyToMessageId is required.' };
    }
    const target = messages.find((message) => String(message?.id || '') === replyToMessageId) || null;
    if (!target) {
      return { ok: false, error: `Idea reply target not found: ${replyToMessageId}.` };
    }
    if (target.role !== 'user') {
      return { ok: false, error: 'Idea reply target must be a user message.' };
    }
    const alreadyAnswered = messages.some((message) => (
      message?.role === 'agent' && (
        String(message.replyToMessageId || '') === replyToMessageId ||
        (Array.isArray(message.legacyReplyToMessageIds) && message.legacyReplyToMessageIds.some((id) => String(id || '') === replyToMessageId))
      )
    ));
    if (alreadyAnswered) {
      return { ok: false, error: `Idea user message is already answered: ${replyToMessageId}.` };
    }
  }

  const message = normalizeIdeaMessage({
    id: String(role === 'user' && op.messageId ? op.messageId : `idea-message-${Date.now().toString(36)}-${index}`),
    role,
    text,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    createdAt: now,
    updatedAt: now
  }, messages.length, now);

  return {
    ok: true,
    message,
    idea: normalizeIdea({
      ...idea,
      messages: [...messages, message].slice(-IDEA_MESSAGE_LIMIT),
      updatedAt: now
    }, index, now)
  };
}

function applyIdeaOperations({ ideas = [], ops = [], now = new Date().toISOString() } = {}) {
  const items = normalizeIdeas(ideas, now);
  const results = [];
  let changed = false;

  for (const [index, rawOp] of (Array.isArray(ops) ? ops : []).entries()) {
    const op = rawOp || {};
    const action = String(op.op || op.action || 'update').trim().replace(/[-\s]+/g, '_').toLowerCase();

    if (action === 'create' || action === 'add') {
      const text = String(op.text || '').trim();
      const rawTitle = String(op.title || '').trim();
      const title = (rawTitle || text.split('\n').map((line) => line.trim()).find(Boolean) || '').slice(0, 160);
      if (!title && !text) {
        results.push({ ok: false, action, index, error: 'Idea title or text is required.' });
        continue;
      }

      const idea = normalizeIdea({
        id: String(op.id || op.ideaId || `idea-${Date.now().toString(36)}-${index}`),
        title: title || 'Idea',
        text: text || title,
        messages: [],
        seenMessageId: null,
        createdAt: now,
        updatedAt: now
      }, items.length + index, now);
      insertAt(items, idea, boundedIndex(op.index, items.length));
      changed = true;
      results.push({ ok: true, action, id: idea.id, title: idea.title });
      continue;
    }

    const currentIndex = ideaIndex(items, op);
    if (currentIndex === -1) {
      results.push({ ok: false, action, index, id: op.id || op.ideaId || null, error: 'Idea not found.' });
      continue;
    }

    const current = items[currentIndex];
    if (action === 'delete' || action === 'remove') {
      items.splice(currentIndex, 1);
      changed = true;
      results.push({ ok: true, action, id: current.id, title: current.title });
      continue;
    }

    if (action === 'move') {
      const [moved] = items.splice(currentIndex, 1);
      const before = String(op.before || '').trim();
      const after = String(op.after || '').trim();
      let targetIndex = before
        ? items.findIndex((item) => String(item.id || '') === before)
        : after
          ? items.findIndex((item) => String(item.id || '') === after) + 1
          : boundedIndex(op.index, items.length);
      if (targetIndex < 0) targetIndex = items.length;
      items.splice(Math.min(targetIndex, items.length), 0, { ...moved, updatedAt: now });
      changed = true;
      results.push({ ok: true, action, id: moved.id });
      continue;
    }

    if (['message', 'add_message', 'user_message'].includes(action)) {
      const appended = appendIdeaMessage(current, op, 'user', index, now);
      if (!appended.ok) {
        results.push({ ok: false, action, index, id: current.id, error: appended.error });
        continue;
      }
      items[currentIndex] = appended.idea;
      changed = true;
      results.push({ ok: true, action: 'message', id: current.id, messageId: appended.message.id });
      continue;
    }

    if (['reply', 'agent_message'].includes(action)) {
      const appended = appendIdeaMessage(current, op, 'agent', index, now);
      if (!appended.ok) {
        results.push({ ok: false, action, index, id: current.id, error: appended.error });
        continue;
      }
      items[currentIndex] = appended.idea;
      changed = true;
      results.push({
        ok: true,
        action: 'reply',
        id: current.id,
        messageId: appended.message.id,
        replyToMessageId: appended.message.replyToMessageId
      });
      continue;
    }

    if (action === 'mark_seen') {
      const latestAgent = latestIdeaAgentMessage(current);
      const seenMessageId = latestAgent?.id || null;
      if (String(current.seenMessageId || '') !== String(seenMessageId || '')) {
        items[currentIndex] = normalizeIdea({ ...current, seenMessageId, updatedAt: now }, currentIndex, now);
        changed = true;
      }
      results.push({ ok: true, action, id: current.id, seenMessageId });
      continue;
    }

    if (action === 'update') {
      const text = op.text === undefined ? String(current.text || '') : String(op.text || '').trim();
      const title = op.title === undefined
        ? String(current.title || '').trim()
        : String(op.title || '').trim().slice(0, 160);
      if (!title && !text) {
        results.push({ ok: false, action, index, id: current.id, error: 'Idea title or text is required.' });
        continue;
      }
      items[currentIndex] = normalizeIdea({
        ...current,
        title: title || text.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 160) || 'Idea',
        text: text || title,
        updatedAt: now
      }, currentIndex, now);
      changed = true;
      results.push({ ok: true, action, id: current.id, title: items[currentIndex].title });
      continue;
    }

    results.push({ ok: false, action, index, id: current.id, error: `Unsupported Idea action: ${action || '(missing)'}.` });
  }

  return {
    ideas: items,
    changed,
    results,
    appliedCount: results.filter((item) => item.ok).length,
    failedCount: results.filter((item) => !item.ok).length
  };
}

module.exports = {
  applyIdeaOperations,
  ideaUnreadCount,
  latestIdeaAgentMessage,
  normalizeIdeas,
  pendingIdeaMessages
};
