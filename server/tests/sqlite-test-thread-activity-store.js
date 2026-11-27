'use strict';

const {
  DELIVERY_BODY_KIND,
  DELIVERY_KIND,
  deliveryRecord
} = require('../src/delivery-storage');

function bridgeError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

function clean(value = '', label = 'id') {
  const text = String(value || '').trim();
  if (!text) throw bridgeError('THREAD_ID_REQUIRED', `${label} is required.`, { label }, 400);
  return text.slice(0, 240);
}

function parseRecord(row = null) {
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch { data = {}; }
  return {
    ...data,
    id: data.id || row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    position: Number(row.position || 0),
    createdAt: data.createdAt || row.created_at,
    updatedAt: data.updatedAt || row.updated_at
  };
}

class ThreadActivityStore {
  constructor(db, threads) {
    this.db = db;
    this.threads = threads;
  }

  activityRow(workspaceId, activityId) {
    return this.db.prepare(`
      SELECT * FROM records
      WHERE workspace_id = ? AND kind = 'activity' AND id = ?
    `).get(workspaceId, activityId);
  }

  insertActivity(workspaceId, activity = {}) {
    const id = clean(activity.id, 'activityId');
    const now = new Date().toISOString();
    const maxPosition = Number(this.db.prepare(`
      SELECT MAX(position) AS value FROM records
      WHERE workspace_id = ? AND kind = 'activity'
    `).get(workspaceId)?.value || 0);
    const position = Number.isFinite(Number(activity.position))
      ? Number(activity.position)
      : maxPosition + 1;
    const createdAt = activity.createdAt || now;
    const updatedAt = activity.updatedAt || now;
    const record = {
      ...activity,
      id,
      workspaceId,
      kind: 'activity',
      position,
      createdAt,
      updatedAt
    };

    this.db.prepare(`
      INSERT INTO records (
        workspace_id, kind, id, position, data_json, created_at, updated_at
      ) VALUES (?, 'activity', ?, ?, ?, ?, ?)
    `).run(workspaceId, id, position, JSON.stringify(record), createdAt, updatedAt);
    return record;
  }

  writePlain(workspaceId, kind, record = {}) {
    const id = clean(record.id, `${kind} id`);
    const now = new Date().toISOString();
    const maxPosition = Number(this.db.prepare(`
      SELECT MAX(position) AS value FROM records
      WHERE workspace_id = ? AND kind = ?
    `).get(workspaceId, kind)?.value || 0);
    const position = Number(record.position) > 0 ? Number(record.position) : maxPosition + 1;
    const stored = { ...record, id, workspaceId, kind, position };
    this.db.prepare(`
      INSERT INTO records (
        workspace_id, kind, id, position, data_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, kind, id) DO UPDATE SET
        position = excluded.position,
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(
      workspaceId,
      kind,
      id,
      position,
      JSON.stringify(stored),
      stored.createdAt || now,
      stored.updatedAt || now
    );
    return stored;
  }

  // Canonical Delivery + immutable body, written inside the same transaction
  // that inserts the thread Activity.
  insertDelivery(workspaceId, activity = {}, delivery = {}, body = {}) {
    if (!delivery || !delivery.id) return { delivery: null, body: null };
    const storedBody = this.writePlain(workspaceId, DELIVERY_BODY_KIND, {
      ...body,
      kind: DELIVERY_BODY_KIND
    });
    const canonical = deliveryRecord({
      ...delivery,
      workspaceId,
      activityId: activity.id,
      bodyId: storedBody.id
    });
    return {
      delivery: this.writePlain(workspaceId, DELIVERY_KIND, canonical),
      body: storedBody
    };
  }


  create(thread = {}, message = {}, activity = {}, delivery = {}, body = {}) {
    const workspaceId = clean(thread.workspaceId, 'workspaceId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.threads.insertThread(thread);
      this.threads.insertMessage(message);
      const storedActivity = this.insertActivity(workspaceId, activity);
      const stored = this.insertDelivery(workspaceId, storedActivity, delivery, body);
      this.db.exec('COMMIT');
      return {
        thread: this.threads.getThread(workspaceId, thread.id),
        message: this.threads.getMessage(workspaceId, message.id),
        activity: storedActivity,
        delivery: stored.delivery,
        body: stored.body
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (String(error.message || '').includes('UNIQUE constraint failed')) {
        throw bridgeError(
          'THREAD_CREATE_CONFLICT',
          'Thread, message, or Activity already exists.',
          { threadId: thread.id || null, messageId: message.id || null, activityId: activity.id || null }
        );
      }
      throw error;
    }
  }

  append(thread = {}, message = {}, activity = {}, delivery = {}, body = {}) {
    const workspaceId = clean(thread.workspaceId, 'workspaceId');
    const threadId = clean(thread.id, 'threadId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const storedThread = this.db.prepare(`
        SELECT id FROM threads WHERE workspace_id = ? AND id = ?
      `).get(workspaceId, threadId);
      if (!storedThread) throw bridgeError('THREAD_NOT_FOUND', 'Thread was not found.', { threadId }, 404);

      const pending = this.db.prepare(`
        SELECT id, state FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND role = 'user' AND state IN ('queued', 'delivered')
        LIMIT 1
      `).get(workspaceId, threadId);
      if (pending) {
        throw bridgeError(
          'THREAD_PENDING_MESSAGE_EXISTS',
          'Thread already has a user message waiting for an answer.',
          { threadId, messageId: pending.id, state: pending.state }
        );
      }

      const latest = this.db.prepare(`
        SELECT id, role FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND NOT (role = 'user' AND state = 'canceled')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(workspaceId, threadId);
      if (!latest || latest.role !== 'agent' || message.parentMessageId !== latest.id) {
        throw bridgeError(
          'THREAD_SEQUENCE_INVALID',
          'New user message must continue from the latest agent reply.',
          { threadId, expectedParentMessageId: latest?.id || null, parentMessageId: message.parentMessageId || null }
        );
      }

      this.threads.insertMessage(message);
      this.db.prepare(`UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?`)
        .run(message.updatedAt, workspaceId, threadId);
      const storedActivity = this.insertActivity(workspaceId, activity);
      const stored = this.insertDelivery(workspaceId, storedActivity, delivery, body);
      this.db.exec('COMMIT');
      return {
        thread: this.threads.getThread(workspaceId, threadId),
        message: this.threads.getMessage(workspaceId, message.id),
        activity: storedActivity,
        delivery: stored.delivery,
        body: stored.body
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }



  cancel(workspaceId, messageId, activityId) {
    const safeWorkspaceId = clean(workspaceId, 'workspaceId');
    const safeMessageId = clean(messageId, 'messageId');
    const safeActivityId = clean(activityId, 'activityId');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const message = this.threads.getMessage(safeWorkspaceId, safeMessageId);
      if (!message) throw bridgeError('THREAD_MESSAGE_NOT_FOUND', 'Thread message was not found.', { messageId: safeMessageId }, 404);
      if (message.role !== 'user' || message.state !== 'queued') {
        throw bridgeError(
          'THREAD_MESSAGE_NOT_CANCELABLE',
          'Thread delivery can be canceled only while the user message is queued.',
          { messageId: safeMessageId, role: message.role, state: message.state }
        );
      }

      const activityRow = this.activityRow(safeWorkspaceId, safeActivityId);
      const activity = parseRecord(activityRow);
      const canonicalDeliveryId = `delivery:${safeActivityId}`;
      const deliveryRow = this.db.prepare(`
        SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?
      `).get(safeWorkspaceId, DELIVERY_KIND, canonicalDeliveryId);
      const storedDelivery = parseRecord(deliveryRow);
      if (!activity || !storedDelivery || storedDelivery.status !== 'pending') {
        throw bridgeError(
          'THREAD_DELIVERY_ALREADY_STARTED',
          'Thread delivery has already been claimed and can no longer be canceled.',
          {
            activityId: safeActivityId,
            deliveryId: canonicalDeliveryId,
            deliveryStatus: storedDelivery?.status || null
          }
        );
      }

      this.db.prepare(`DELETE FROM records WHERE workspace_id = ? AND kind = ? AND id = ?`)
        .run(safeWorkspaceId, DELIVERY_KIND, canonicalDeliveryId);
      const removed = this.db.prepare(`
        DELETE FROM records WHERE workspace_id = ? AND kind = 'activity' AND id = ?
      `).run(safeWorkspaceId, safeActivityId);
      if (Number(removed.changes || 0) !== 1) {
        throw bridgeError(
          'THREAD_ACTIVITY_STATUS_CONFLICT',
          'Thread delivery state changed before cancellation completed.',
          { activityId: safeActivityId, expectedDeliveryStatus: 'pending' }
        );
      }
      this.db.prepare(`DELETE FROM thread_messages WHERE workspace_id = ? AND id = ?`)
        .run(safeWorkspaceId, safeMessageId);

      const remaining = Number(this.db.prepare(`
        SELECT COUNT(*) AS count FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
      `).get(safeWorkspaceId, message.threadId)?.count || 0);
      const threadDeleted = remaining === 0;
      if (threadDeleted) {
        this.db.prepare(`DELETE FROM threads WHERE workspace_id = ? AND id = ?`)
          .run(safeWorkspaceId, message.threadId);
      } else {
        const latest = this.db.prepare(`
          SELECT updated_at FROM thread_messages
          WHERE workspace_id = ? AND thread_id = ?
          ORDER BY created_at DESC, id DESC LIMIT 1
        `).get(safeWorkspaceId, message.threadId);
        this.db.prepare(`UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?`)
          .run(latest?.updated_at || new Date().toISOString(), safeWorkspaceId, message.threadId);
      }

      this.db.exec('COMMIT');
      return {
        activity,
        message,
        threadId: message.threadId,
        threadDeleted
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  reply(workspaceId, threadId, targetMessageId, reply = {}, activityId, activityPatch = {}) {
    const safeWorkspaceId = clean(workspaceId, 'workspaceId');
    const safeThreadId = clean(threadId, 'threadId');
    const safeTargetId = clean(targetMessageId, 'replyToMessageId');
    const safeActivityId = clean(activityId, 'activityId');
    const at = String(reply.createdAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT * FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ? AND id = ?
      `).get(safeWorkspaceId, safeThreadId, safeTargetId);
      if (!target) {
        throw bridgeError(
          'THREAD_REPLY_TARGET_NOT_FOUND',
          'Thread reply target was not found.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId },
          404
        );
      }
      if (target.role !== 'user' || target.state !== 'delivered') {
        throw bridgeError(
          'THREAD_REPLY_TARGET_NOT_PENDING',
          'Thread reply target is not a delivered user message waiting for an answer.',
          {
            threadId: safeThreadId,
            replyToMessageId: safeTargetId,
            role: target.role,
            state: target.state
          }
        );
      }

      const latest = this.db.prepare(`
        SELECT id FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND NOT (role = 'user' AND state = 'canceled')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(safeWorkspaceId, safeThreadId);
      if (latest?.id !== safeTargetId) {
        throw bridgeError(
          'THREAD_REPLY_TARGET_NOT_LATEST',
          'Agent reply must target the latest pending user message in this linear Thread.',
          {
            threadId: safeThreadId,
            replyToMessageId: safeTargetId,
            latestMessageId: latest?.id || null
          }
        );
      }

      const activityRow = this.activityRow(safeWorkspaceId, safeActivityId);
      const currentActivity = parseRecord(activityRow);
      if (!currentActivity) {
        throw bridgeError(
          'THREAD_ACTIVITY_NOT_FOUND',
          'Thread Activity was not found.',
          { activityId: safeActivityId },
          404
        );
      }
      if (
        currentActivity.source?.type !== 'thread-message' ||
        currentActivity.source?.threadId !== safeThreadId ||
        currentActivity.source?.threadMessageId !== safeTargetId
      ) {
        throw bridgeError(
          'THREAD_ACTIVITY_TARGET_MISMATCH',
          'Thread Activity does not belong to the addressed user message.',
          {
            activityId: safeActivityId,
            threadId: safeThreadId,
            replyToMessageId: safeTargetId
          },
          400
        );
      }

      this.db.prepare(`
        UPDATE thread_messages
        SET state = 'answered', answered_at = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND role = 'user' AND state = 'delivered'
      `).run(at, at, safeWorkspaceId, safeTargetId);
      this.threads.insertMessage(reply);
      this.db.prepare(`UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?`)
        .run(at, safeWorkspaceId, safeThreadId);

      const activity = {
        ...currentActivity,
        ...activityPatch,
        id: safeActivityId,
        workspaceId: safeWorkspaceId,
        kind: 'activity',
        position: currentActivity.position,
        createdAt: currentActivity.createdAt,
        updatedAt: activityPatch.updatedAt || at
      };
      this.db.prepare(`
        UPDATE records SET data_json = ?, updated_at = ?
        WHERE workspace_id = ? AND kind = 'activity' AND id = ?
      `).run(
        JSON.stringify(activity),
        activity.updatedAt,
        safeWorkspaceId,
        safeActivityId
      );

      this.db.exec('COMMIT');
      return {
        thread: this.threads.getThread(safeWorkspaceId, safeThreadId),
        target: this.threads.getMessage(safeWorkspaceId, safeTargetId),
        reply: this.threads.getMessage(safeWorkspaceId, reply.id),
        activity
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (String(error.message || '').includes('idx_thread_messages_one_agent_reply')) {
        throw bridgeError(
          'THREAD_MESSAGE_ALREADY_ANSWERED',
          'Thread user message already has an agent reply.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId }
        );
      }
      throw error;
    }
  }

  read(workspaceId, replyMessageId, activityId, activityPatch = {}, readAt = null) {
    const safeWorkspaceId = clean(workspaceId, 'workspaceId');
    const safeReplyId = clean(replyMessageId, 'replyMessageId');
    const safeActivityId = clean(activityId, 'activityId');
    const at = String(readAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const reply = this.db.prepare(`
        SELECT * FROM thread_messages
        WHERE workspace_id = ? AND id = ?
      `).get(safeWorkspaceId, safeReplyId);
      if (!reply) {
        throw bridgeError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread reply was not found.',
          { replyMessageId: safeReplyId },
          404
        );
      }
      if (reply.role !== 'agent') {
        throw bridgeError(
          'THREAD_MESSAGE_NOT_AGENT',
          'Only an agent Thread reply can be marked read.',
          { replyMessageId: safeReplyId, role: reply.role },
          400
        );
      }

      const activityRow = this.activityRow(safeWorkspaceId, safeActivityId);
      const currentActivity = parseRecord(activityRow);
      if (!currentActivity) {
        throw bridgeError(
          'THREAD_ACTIVITY_NOT_FOUND',
          'Thread Activity was not found.',
          { activityId: safeActivityId },
          404
        );
      }
      if (
        currentActivity.source?.type !== 'thread-message' ||
        currentActivity.source?.threadId !== reply.thread_id ||
        currentActivity.source?.threadMessageId !== reply.parent_message_id
      ) {
        throw bridgeError(
          'THREAD_ACTIVITY_TARGET_MISMATCH',
          'Thread Activity does not belong to the opened reply.',
          {
            activityId: safeActivityId,
            replyMessageId: safeReplyId,
            threadId: reply.thread_id,
            parentMessageId: reply.parent_message_id || null
          },
          400
        );
      }

      if (!reply.read_at) {
        this.db.prepare(`
          UPDATE thread_messages SET read_at = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND role = 'agent' AND read_at IS NULL
        `).run(at, at, safeWorkspaceId, safeReplyId);
      }

      const activity = {
        ...currentActivity,
        ...activityPatch,
        id: safeActivityId,
        workspaceId: safeWorkspaceId,
        kind: 'activity',
        position: currentActivity.position,
        createdAt: currentActivity.createdAt,
        updatedAt: activityPatch.updatedAt || at
      };
      this.db.prepare(`
        UPDATE records SET data_json = ?, updated_at = ?
        WHERE workspace_id = ? AND kind = 'activity' AND id = ?
      `).run(
        JSON.stringify(activity),
        activity.updatedAt,
        safeWorkspaceId,
        safeActivityId
      );

      this.db.exec('COMMIT');
      return {
        reply: this.threads.getMessage(safeWorkspaceId, safeReplyId),
        activity
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

module.exports = { ThreadActivityStore };
