'use strict';

const { SqliteTestDb } = require('./sqlite-test-db');
const { normalizeTasks, taskId, taskIdNumber } = require('../src/task-operations');
const { ThreadStore } = require('./sqlite-test-thread-store');
const { ThreadActivityStore } = require('./sqlite-test-thread-activity-store');
const { assertRecordPayload } = require('../src/payload-limits');
const { deliveryMethodsOverRecords } = require('./helpers/memory-deliveries');
const { DELIVERY_KIND, deliveryRecord } = require('../src/delivery-storage');

function stateError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

class SqliteTestStateStore {
  constructor(dataDir) {
    this.sqliteStore = new SqliteTestDb(dataDir);
    this.sqliteDb = null;
  }

  async init() {
    this.sqliteStore.init();
    this.sqliteDb = this.sqliteStore.requireDb();
    this.threads = new ThreadStore(this.sqliteDb).init();
    this.threadActivity = new ThreadActivityStore(this.sqliteDb, this.threads);
    return this;
  }

  requireDb() {
    return this.sqliteStore.requireDb();
  }

  async close() {
    this.sqliteStore.close();
  }

  async acceptThreadTask(workspaceId, threadId, taskInput = {}) {
    const safeWorkspaceId = String(workspaceId || '').trim();
    const safeThreadId = String(threadId || '').trim();
    if (!safeWorkspaceId) {
      throw stateError('THREAD_WORKSPACE_REQUIRED', 'workspaceId is required.', {}, 400);
    }
    if (!safeThreadId) {
      throw stateError('THREAD_ID_REQUIRED', 'threadId is required.', {}, 400);
    }

    const now = new Date().toISOString();
    const explicitTaskId = String(taskInput.id || taskInput.taskId || '').trim();
    const [taskSeed] = normalizeTasks([{
      ...taskInput,
      id: explicitTaskId || 'pending-thread-task',
      createdAt: taskInput.createdAt || now,
      updatedAt: taskInput.updatedAt || now
    }], now);
    if (!taskSeed) {
      throw stateError(
        'THREAD_TASK_INVALID',
        'Accepted Task requires a title.',
        { threadId: safeThreadId },
        400
      );
    }

    const db = this.sqliteDb;
    let acceptedTaskId = explicitTaskId;
    let alreadyAccepted = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare(`
        SELECT context_kind, context_id
        FROM threads
        WHERE workspace_id = ? AND id = ?
      `).get(safeWorkspaceId, safeThreadId);
      if (!current) {
        throw stateError(
          'THREAD_NOT_FOUND',
          'Thread was not found.',
          { threadId: safeThreadId },
          404
        );
      }

      if (current.context_kind || current.context_id) {
        if (current.context_kind !== 'task' || !current.context_id) {
          throw stateError(
            'THREAD_CONTEXT_ALREADY_SET',
            'Thread already points at another durable context.',
            {
              threadId: safeThreadId,
              contextRef: {
                kind: current.context_kind || null,
                id: current.context_id || null
              }
            }
          );
        }
        acceptedTaskId = current.context_id;
        alreadyAccepted = true;
      } else {
        if (!acceptedTaskId) {
          const sequenceName = 'task_v2';
          const sequence = db.prepare(`
            SELECT value FROM sequences
            WHERE workspace_id = ? AND name = ?
          `).get(safeWorkspaceId, sequenceName);
          const existingIds = db.prepare(`
            SELECT id FROM records
            WHERE workspace_id = ? AND kind = 'task'
          `).all(safeWorkspaceId);
          const existingMaximum = existingIds.reduce((maximum, row) => {
            const number = taskIdNumber(row.id, safeWorkspaceId);
            return number === null ? maximum : Math.max(maximum, number);
          }, 0);
          const nextNumber = Math.max(
            Number(sequence?.value || 0),
            existingMaximum
          ) + 1;
          db.prepare(`
            INSERT INTO sequences (workspace_id, name, value)
            VALUES (?, ?, ?)
            ON CONFLICT(workspace_id, name) DO UPDATE SET value = excluded.value
          `).run(safeWorkspaceId, sequenceName, nextNumber);
          acceptedTaskId = taskId(safeWorkspaceId, nextNumber);
        }

        const duplicate = db.prepare(`
          SELECT id FROM records
          WHERE workspace_id = ? AND kind = 'task' AND id = ?
        `).get(safeWorkspaceId, acceptedTaskId);
        if (duplicate) {
          throw stateError(
            'THREAD_TASK_ID_CONFLICT',
            'Accepted Task id already exists.',
            { threadId: safeThreadId, taskId: acceptedTaskId }
          );
        }

        const maximum = db.prepare(`
          SELECT MAX(position) AS position
          FROM records
          WHERE workspace_id = ? AND kind = 'task'
        `).get(safeWorkspaceId);
        const position = Number(maximum?.position ?? -1) + 1;
        const task = {
          ...taskSeed,
          id: acceptedTaskId,
          workspaceId: safeWorkspaceId,
          kind: 'task',
          position
        };
        assertRecordPayload(task, {
          workspaceId: safeWorkspaceId,
          kind: 'task',
          id: acceptedTaskId
        });
        db.prepare(`
          INSERT INTO records (
            workspace_id, kind, id, position, data_json, created_at, updated_at
          ) VALUES (?, 'task', ?, ?, ?, ?, ?)
        `).run(
          safeWorkspaceId,
          acceptedTaskId,
          position,
          JSON.stringify(task),
          task.createdAt,
          task.updatedAt
        );

        const linked = db.prepare(`
          UPDATE threads
          SET context_kind = 'task', context_id = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
            AND context_kind IS NULL AND context_id IS NULL
        `).run(acceptedTaskId, now, safeWorkspaceId, safeThreadId);
        if (Number(linked.changes || 0) !== 1) {
          throw stateError(
            'THREAD_CONTEXT_CONFLICT',
            'Thread context changed concurrently.',
            { threadId: safeThreadId }
          );
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const thread = this.threads.getThread(safeWorkspaceId, safeThreadId);
    const task = this.sqliteStore.getRecord(
      safeWorkspaceId,
      'task',
      acceptedTaskId
    );
    if (!task) {
      throw stateError(
        'THREAD_TASK_LINK_BROKEN',
        'Thread points at a missing Task.',
        { threadId: safeThreadId, taskId: acceptedTaskId },
        500
      );
    }
    return { thread, task, alreadyAccepted };
  }
}

const SQLITE_METHODS = [
  'sequenceValue',
  'reserveSequence',
  'listRecords',
  'getRecord',
  'listRecordsPage',
  'setRecords',
  'patchRecords',
  'upsertRecord',
  'insertRecordIfAbsent',
  'claimRecord',
  'listActivityRecordsForSession',
  'listActivityRecordsByDeliveryStatus',
  'getActivityRecordByCommandId',
  'getActivityRecordByDeliveryId',
  'getActivityRecordByIdentity',
  'getThreadActivityRecord',
  'listQueuedV2CommandRecords',
  'listProjectIdleReminderIds',
  'listActiveV2ResendRecords',
  'listUnfinishedV2CommandRecords',
  'listActivityRecordsWithExpiredDeliveryClaims',
  'activityClaimSummary'
];

for (const method of SQLITE_METHODS) {
  SqliteTestStateStore.prototype[method] = async function delegateSqlite(...args) {
    return this.sqliteStore[method](...args);
  };
}

function sqliteDeliveryMethods(store) {
  return deliveryMethodsOverRecords({
    async listRecords(workspaceId, kind) {
      return store.sqliteStore.listRecords(workspaceId, kind);
    },
    async writeRecord(workspaceId, kind, record) {
      return store.sqliteStore.upsertRecord(workspaceId, kind, record);
    },
    async upsertActivity(workspaceId, activity) {
      return store.sqliteStore.upsertRecord(workspaceId, 'activity', activity);
    }
  });
}

for (const method of Object.keys(sqliteDeliveryMethods({ sqliteStore: null }))) {
  SqliteTestStateStore.prototype[method] = async function delegateDelivery(...args) {
    return sqliteDeliveryMethods(this)[method](...args);
  };
}

// The canonical thread confirmation lives on the Delivery, not on the Activity.
SqliteTestStateStore.prototype.confirmCanonicalThreadDelivery = async function confirmCanonicalThreadDelivery(
  workspaceId,
  messageId,
  deliveryId,
  expectedStatus,
  delivery = {},
  deliveredAt = null
) {
  const stored = await this.sqliteStore.getRecord(workspaceId, DELIVERY_KIND, deliveryId);
  if (!stored) {
    throw stateError(
      'THREAD_DELIVERY_NOT_FOUND',
      'Canonical thread Delivery was not found.',
      { deliveryId },
      404
    );
  }
  const current = deliveryRecord(stored);
  const expected = String(expectedStatus || '').trim();
  if (expected && current.status !== expected) {
    throw stateError(
      'THREAD_DELIVERY_STATUS_CONFLICT',
      'Canonical thread Delivery status changed before confirmation.',
      { deliveryId, expectedStatus: expected, actualStatus: current.status }
    );
  }
  const next = deliveryRecord({
    ...current,
    ...delivery,
    id: deliveryId,
    workspaceId,
    position: current.position,
    createdAt: current.createdAt
  });
  await this.sqliteStore.upsertRecord(workspaceId, DELIVERY_KIND, next);
  // Mirrors production: only the message row moves to delivered. The thread's
  // updated_at stays put so confirmation never reorders the Thread list.
  const currentMessage = this.threads.getMessage(workspaceId, messageId);
  if (currentMessage && currentMessage.state === 'queued') {
    const at = String(deliveredAt || new Date().toISOString());
    this.requireDb().prepare(`
      UPDATE thread_messages
      SET state = 'delivered', delivered_at = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `).run(at, at, workspaceId, messageId);
  }
  return { delivery: next, message: this.threads.getMessage(workspaceId, messageId) };
};

const THREAD_METHODS = {
  listThreads: 'listThreads',
  getThread: 'getThread',
  setThreadContextRef: 'setContextRef',
  listThreadMessages: 'listMessages',
  getThreadMessage: 'getMessage',
  createThread: 'createThread',
  appendThreadUserMessage: 'appendUserMessage',
  markThreadMessageDelivered: 'markUserMessageDelivered',
  cancelThreadMessage: 'cancelQueuedMessage',
  replyToThreadMessage: 'replyToUserMessage',
  markThreadMessageRead: 'markAgentMessageRead'
};

for (const [method, target] of Object.entries(THREAD_METHODS)) {
  SqliteTestStateStore.prototype[method] = async function delegateThread(...args) {
    return this.threads[target](...args);
  };
}

const THREAD_ACTIVITY_METHODS = {
  createThreadWithActivity: 'create',
  appendThreadUserMessageWithActivity: 'append',
  cancelThreadDelivery: 'cancel',
  replyToThreadMessageWithActivity: 'reply',
  markThreadMessageReadWithActivity: 'read'
};

for (const [method, target] of Object.entries(THREAD_ACTIVITY_METHODS)) {
  SqliteTestStateStore.prototype[method] = async function delegateThreadActivity(...args) {
    return this.threadActivity[target](...args);
  };
}

module.exports = { SqliteTestStateStore };
