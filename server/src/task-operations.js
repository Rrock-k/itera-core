'use strict';

const TASK_STATUSES = new Set(['todo', 'doing', 'blocked', 'done', 'parked']);

const MAIN_TASK_QUEUE_ID = 'main';
const TASK_QUEUE_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

function normalizeTaskQueueId(value) {
  const queueId = String(value || MAIN_TASK_QUEUE_ID).trim().toLowerCase();
  return TASK_QUEUE_ID_PATTERN.test(queueId) ? queueId : MAIN_TASK_QUEUE_ID;
}

function taskIdPrefix(workspaceId = '') {
  const first = String(workspaceId || '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .find(Boolean) || 'TASK';
  const letters = first.replace(/[^A-Z]/g, '');
  const prefix = letters.slice(0, 2) || 'TS';
  return prefix.padEnd(2, 'X');
}

function taskIdNumber(id = '', workspaceId = '') {
  const value = String(id || '').trim().toUpperCase();
  const prefix = `${taskIdPrefix(workspaceId)}-`;
  if (!value.startsWith(prefix)) return null;
  const suffix = value.slice(prefix.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
}


function taskId(workspaceId = '', number = 0) {
  const value = Math.max(1, Math.floor(Number(number) || 1));
  return `${taskIdPrefix(workspaceId)}-${String(value).padStart(3, '0')}`;
}

function normalizeTaskStatus(value) {
  const status = String(value || 'todo').trim().toLowerCase();
  return TASK_STATUSES.has(status) ? status : 'todo';
}

function normalizeTaskOrigin(value) {
  const origin = String(value || '').trim().toLowerCase();
  if (['user', 'human', 'manual', 'owner'].includes(origin)) return 'user';
  return 'agent';
}

function inferTaskOrigin(item = {}) {
  const explicit = item.origin || item.createdBy || item.creator || item.source;
  if (explicit) return normalizeTaskOrigin(explicit);
  return /^task-\d+-/.test(String(item.id || '').trim()) ? 'user' : 'agent';
}

function normalizeTask(item = {}, index = 0, now = new Date().toISOString()) {
  const title = String(item.title || item.name || '').trim();
  if (!title) return null;

  const origin = inferTaskOrigin(item);
  const legacyNotes = String(item.notes || item.note || '').trim();
  const userNotes = item.userNotes === undefined
    ? origin === 'user' ? legacyNotes : ''
    : String(item.userNotes || '').trim();
  const agentNotes = item.agentNotes === undefined
    ? origin === 'agent' ? legacyNotes : ''
    : String(item.agentNotes || '').trim();
  const seenAt = item.seenAt === null
    ? null
    : String(item.seenAt || item.createdAt || now).trim() || now;
  const {
    notes: _notes,
    note: _note,
    userNotes: _userNotes,
    agentNotes: _agentNotes,
    name: _name,
    taskId: _taskId,
    createdBy: _createdBy,
    creator: _creator,
    source: _source,
    files: _files,
    op: _op,
    action: _action,
    index: _index,
    before: _before,
    after: _after,
    appendAgentNotes: _appendAgentNotes,
    addAttachments: _addAttachments,
    createIfMissing: _createIfMissing,
    matchTitle: _matchTitle,
    ...rest
  } = item;

  const status = normalizeTaskStatus(item.status);
  const archived = ['done', 'parked'].includes(status);
  const archivedAt = archived
    ? String(item.archivedAt || item.updatedAt || item.createdAt || now).trim() || now
    : null;

  return {
    ...rest,
    id: String(item.id || item.taskId || `task-${Date.now()}-${index}`).trim(),
    title,
    status,
    archivedAt,
    queueId: normalizeTaskQueueId(item.queueId || item.queue),
    origin,
    userNotes,
    agentNotes,
    seenAt,
    attachments: Array.isArray(item.attachments)
      ? item.attachments
      : Array.isArray(item.files)
        ? item.files
        : [],
    createdAt: item.createdAt || now,
    updatedAt: item.updatedAt || now
  };
}

function normalizeTasks(items = [], now = new Date().toISOString()) {
  return (Array.isArray(items) ? items : [])
    .map((item, index) => normalizeTask(item, index, now))
    .filter(Boolean);
}

function taskIndex(items, op = {}) {
  const id = String(op.id || op.taskId || '').trim();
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

function moveTask(items, fromIndex, op = {}) {
  if (fromIndex < 0 || fromIndex >= items.length) return false;

  const [task] = items.splice(fromIndex, 1);
  let targetIndex = boundedIndex(op.index, items.length);

  if (targetIndex < 0 && op.before) {
    targetIndex = taskIndex(items, { id: op.before });
  }

  if (targetIndex < 0 && op.after) {
    const afterIndex = taskIndex(items, { id: op.after });
    targetIndex = afterIndex === -1 ? -1 : afterIndex + 1;
  }

  insertAt(items, task, targetIndex);
  return true;
}

function makeTaskCurrent(items = [], currentId = '', now = new Date().toISOString()) {
  const id = String(currentId || '').trim();
  if (!id) return;

  items.forEach((task, index) => {
    if (String(task.id || '') === id || normalizeTaskStatus(task.status) !== 'doing') return;
    items[index] = updateTask(task, { status: 'todo' }, 'update', now);
  });
}

function statusForAction(action, op = {}) {
  if (op.status) return normalizeTaskStatus(op.status);
  if (['complete', 'done'].includes(action)) return 'done';
  if (['start', 'doing'].includes(action)) return 'doing';
  if (['block', 'blocked'].includes(action)) return 'blocked';
  if (['park', 'parked'].includes(action)) return 'parked';
  if (['todo', 'reopen'].includes(action)) return 'todo';
  return null;
}

function appendTaskNote(current = '', value = '') {
  const existing = String(current || '').trim();
  const append = String(value || '').trim();
  if (!append || existing.includes(append)) return existing;
  return existing ? `${existing}\n\n${append}` : append;
}

function updateTask(task, op = {}, action = 'update', now = new Date().toISOString()) {
  const next = { ...task };
  const previousStatus = normalizeTaskStatus(task.status);
  const status = statusForAction(action, op);
  const hasAgentUpdate = op.agentNotes !== undefined || op.appendAgentNotes !== undefined;

  if (op.title !== undefined || op.name !== undefined) {
    next.title = String(op.title || op.name || '').trim();
  }
  if (status) next.status = status;
  if (op.queueId !== undefined || op.queue !== undefined) {
    next.queueId = normalizeTaskQueueId(op.queueId || op.queue);
  }
  const nextStatus = normalizeTaskStatus(next.status);
  const wasArchived = ['done', 'parked'].includes(previousStatus);
  const isArchived = ['done', 'parked'].includes(nextStatus);
  if (!wasArchived && isArchived) next.archivedAt = now;
  else if (!isArchived) next.archivedAt = null;
  else if (!next.archivedAt) next.archivedAt = task.updatedAt || task.createdAt || now;

  if (op.userNotes !== undefined) {
    next.userNotes = String(op.userNotes || '').trim();
  }
  if (op.agentNotes !== undefined) {
    next.agentNotes = String(op.agentNotes || '').trim();
  }
  if (op.appendAgentNotes !== undefined) {
    next.agentNotes = appendTaskNote(next.agentNotes, op.appendAgentNotes);
  }

  if (op.attachments !== undefined || op.files !== undefined) {
    next.attachments = Array.isArray(op.attachments ?? op.files) ? (op.attachments ?? op.files) : [];
  } else if (op.addAttachments !== undefined || op.addFiles !== undefined) {
    next.attachments = [
      ...(Array.isArray(next.attachments) ? next.attachments : []),
      ...(Array.isArray(op.addAttachments ?? op.addFiles) ? (op.addAttachments ?? op.addFiles) : [])
    ];
  }

  if (hasAgentUpdate) next.seenAt = null;
  next.updatedAt = now;
  return normalizeTask(next, 0, now);
}

function taskOperations(command = {}) {
  const ops = Array.isArray(command.ops)
    ? command.ops
    : Array.isArray(command.operations)
      ? command.operations
      : Array.isArray(command.tasks)
        ? command.tasks
        : [];

  return ops.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
}

function applyTaskOperations({ tasks = [], ops = [], allocateTaskId, now = new Date().toISOString() } = {}) {
  const taskItems = normalizeTasks(tasks, now);
  const results = [];
  let tasksChanged = false;

  ops.forEach((rawOp, index) => {
    const op = rawOp || {};
    const action = String(op.op || op.action || (op.status ? 'update' : 'update')).trim().toLowerCase();

    if (action === 'add' || action === 'create') {
      const title = String(op.title || op.name || '').trim();
      if (!title) {
        results.push({ ok: false, action, index, error: 'Task title is required.' });
        return;
      }

      const origin = normalizeTaskOrigin(op.origin || op.createdBy || op.creator || 'agent');
      const id = typeof allocateTaskId === 'function'
        ? String(allocateTaskId() || '').trim()
        : String(op.id || op.taskId || '').trim();
      const task = normalizeTask({
        ...op,
        id,
        title,
        status: op.status || 'todo',
        origin,
        userNotes: op.userNotes || '',
        agentNotes: op.agentNotes || '',
        seenAt: op.seenAt === undefined
          ? origin === 'agent' ? null : now
          : op.seenAt,
        attachments: op.attachments || op.files || [],
        createdAt: now,
        updatedAt: now
      }, taskItems.length + index, now);

      const existingIndex = taskIndex(taskItems, { id: task.id, title: task.title });
      if (existingIndex !== -1) {
        taskItems[existingIndex] = updateTask(taskItems[existingIndex], op, 'update', now);
        if (normalizeTaskStatus(taskItems[existingIndex].status) === 'doing') {
          makeTaskCurrent(taskItems, taskItems[existingIndex].id, now);
        }
        tasksChanged = true;
        results.push({ ok: true, action: 'update-existing', id: task.id, index: existingIndex });
        return;
      }

      insertAt(taskItems, task, boundedIndex(op.index, taskItems.length));
      if (normalizeTaskStatus(task.status) === 'doing') makeTaskCurrent(taskItems, task.id, now);
      tasksChanged = true;
      results.push({ ok: true, action, id: task.id, title: task.title });
      return;
    }

    const indexInQueue = taskIndex(taskItems, op);
    if (indexInQueue === -1) {
      if (op.createIfMissing === true) {
        const origin = normalizeTaskOrigin(op.origin || op.createdBy || op.creator || 'agent');
        const task = normalizeTask({
          ...op,
          origin,
          seenAt: op.seenAt === undefined
            ? origin === 'agent' ? null : now
            : op.seenAt
        }, taskItems.length + index, now);
        if (task) {
          insertAt(taskItems, task, boundedIndex(op.index, taskItems.length));
          if (normalizeTaskStatus(task.status) === 'doing') makeTaskCurrent(taskItems, task.id, now);
          tasksChanged = true;
          results.push({ ok: true, action: 'create-missing', id: task.id, title: task.title });
          return;
        }
      }

      results.push({
        ok: false,
        action,
        id: op.id || op.taskId || null,
        title: op.title || null,
        error: 'Task not found.'
      });
      return;
    }

    if (action === 'mark_seen') {
      const current = taskItems[indexInQueue];
      if (!current.seenAt) {
        taskItems[indexInQueue] = normalizeTask({
          ...current,
          seenAt: now
        }, indexInQueue, now);
        tasksChanged = true;
      }
      results.push({
        ok: true,
        action,
        id: current.id,
        seenAt: taskItems[indexInQueue].seenAt
      });
      return;
    }

    if (action === 'delete' || action === 'remove') {
      const [removed] = taskItems.splice(indexInQueue, 1);
      tasksChanged = true;
      results.push({ ok: true, action, id: removed.id, title: removed.title });
      return;
    }

    if (action === 'move') {
      const id = taskItems[indexInQueue].id;
      const moved = moveTask(taskItems, indexInQueue, op);
      if (moved) tasksChanged = true;
      results.push({ ok: moved, action, id });
      return;
    }

    const updated = updateTask(taskItems[indexInQueue], op, action, now);
    if (!updated) {
      results.push({ ok: false, action, id: op.id || op.taskId || null, error: 'Updated task is invalid.' });
      return;
    }

    taskItems[indexInQueue] = updated;
    if (normalizeTaskStatus(updated.status) === 'doing') makeTaskCurrent(taskItems, updated.id, now);
    tasksChanged = true;
    results.push({ ok: true, action, id: updated.id, title: updated.title, status: updated.status });
  });

  return {
    tasks: taskItems,
    tasksChanged,
    results,
    appliedCount: results.filter((item) => item.ok).length,
    failedCount: results.filter((item) => !item.ok).length
  };
}

module.exports = {
  MAIN_TASK_QUEUE_ID,
  applyTaskOperations,
  normalizeTaskQueueId,
  normalizeTasks,
  taskId,
  taskIdNumber,
  taskIdPrefix,
  taskOperations
};