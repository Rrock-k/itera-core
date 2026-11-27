'use strict';

function threadStoreError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

function cleanWorkspaceId(value = '') {
  const workspaceId = String(value || '').trim();
  if (!workspaceId) throw threadStoreError('THREAD_WORKSPACE_REQUIRED', 'workspaceId is required.', {}, 400);
  return workspaceId;
}

function cleanId(value = '', label = 'id') {
  const id = String(value || '').trim();
  if (!id) throw threadStoreError('THREAD_ID_REQUIRED', `${label} is required.`, { label }, 400);
  return id.slice(0, 240);
}

function parseJson(value = '', fallback = []) {
  try {
    return JSON.parse(value || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

function threadRow(row = null) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    contextRef: row.context_kind && row.context_id
      ? { kind: row.context_kind, id: row.context_id }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function messageRow(row = null) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    parentMessageId: row.parent_message_id || null,
    role: row.role,
    providerId: row.provider_id,
    sessionKey: row.session_key,
    text: row.text,
    attachments: parseJson(row.attachments_json, []),
    ...(row.role === 'user'
      ? {
          state: row.state,
          deliveredAt: row.delivered_at || null,
          answeredAt: row.answered_at || null,
          canceledAt: row.canceled_at || null
        }
      : {
          readAt: row.read_at || null
        }),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

class ThreadStore {
  constructor(db) {
    this.db = db;
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        context_kind TEXT,
        context_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_threads_workspace_updated
      ON threads(workspace_id, updated_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS thread_messages (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        parent_message_id TEXT,
        role TEXT NOT NULL CHECK(role IN ('user', 'agent')),
        provider_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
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

      CREATE INDEX IF NOT EXISTS idx_thread_messages_thread_created
      ON thread_messages(workspace_id, thread_id, created_at ASC, id ASC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_messages_one_pending_user
      ON thread_messages(workspace_id, thread_id)
      WHERE role = 'user' AND state IN ('queued', 'delivered');

      CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_messages_one_agent_reply
      ON thread_messages(workspace_id, parent_message_id)
      WHERE role = 'agent' AND parent_message_id IS NOT NULL;
    `);

    const messageColumns = new Set(
      this.db.prepare('PRAGMA table_info(thread_messages)').all().map((column) => column.name)
    );
    if (!messageColumns.has('provider_id')) {
      this.db.exec('ALTER TABLE thread_messages ADD COLUMN provider_id TEXT');
    }
    if (!messageColumns.has('session_key')) {
      this.db.exec('ALTER TABLE thread_messages ADD COLUMN session_key TEXT');
    }
    const threadColumns = new Set(
      this.db.prepare('PRAGMA table_info(threads)').all().map((column) => column.name)
    );
    const legacyThreadSession = threadColumns.has('provider_id') && threadColumns.has('session_key');
    if (legacyThreadSession) {
      this.db.exec(`
        UPDATE thread_messages
        SET provider_id = COALESCE(
          NULLIF(provider_id, ''),
          (SELECT provider_id FROM threads
            WHERE threads.workspace_id = thread_messages.workspace_id
              AND threads.id = thread_messages.thread_id)
        )
        WHERE provider_id IS NULL OR provider_id = '';

        UPDATE thread_messages
        SET session_key = COALESCE(
          NULLIF(session_key, ''),
          (SELECT session_key FROM threads
            WHERE threads.workspace_id = thread_messages.workspace_id
              AND threads.id = thread_messages.thread_id)
        )
        WHERE session_key IS NULL OR session_key = '';

        DROP INDEX IF EXISTS idx_threads_workspace_session_updated;
        ALTER TABLE threads DROP COLUMN provider_id;
        ALTER TABLE threads DROP COLUMN session_key;
      `);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_thread_messages_workspace_session_created
      ON thread_messages(workspace_id, provider_id, session_key, created_at ASC, id ASC);
    `);
    return this;
  }

  listThreads(workspaceId) {
    return this.db.prepare(`
      SELECT *
      FROM threads
      WHERE workspace_id = ?
      ORDER BY updated_at DESC, id DESC
    `).all(cleanWorkspaceId(workspaceId)).map(threadRow);
  }

  getThread(workspaceId, threadId) {
    return threadRow(this.db.prepare(`
      SELECT * FROM threads WHERE workspace_id = ? AND id = ?
    `).get(cleanWorkspaceId(workspaceId), cleanId(threadId, 'threadId')));
  }

  listMessages(workspaceId, threadId = null) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = String(threadId || '').trim();
    const rows = safeThreadId
      ? this.db.prepare(`
          SELECT *
          FROM thread_messages
          WHERE workspace_id = ? AND thread_id = ?
          ORDER BY created_at ASC, id ASC
        `).all(safeWorkspaceId, safeThreadId)
      : this.db.prepare(`
          SELECT *
          FROM thread_messages
          WHERE workspace_id = ?
          ORDER BY created_at ASC, id ASC
        `).all(safeWorkspaceId);
    return rows.map(messageRow);
  }

  getMessage(workspaceId, messageId) {
    return messageRow(this.db.prepare(`
      SELECT * FROM thread_messages WHERE workspace_id = ? AND id = ?
    `).get(cleanWorkspaceId(workspaceId), cleanId(messageId, 'messageId')));
  }

  insertThreadStatement() {
    return this.db.prepare(`
      INSERT INTO threads (
        workspace_id, id, title, context_kind, context_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
  }

  insertMessageStatement() {
    return this.db.prepare(`
      INSERT INTO thread_messages (
        workspace_id, id, thread_id, parent_message_id, role,
        provider_id, session_key, state,
        text, attachments_json, delivered_at, answered_at, canceled_at,
        read_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  insertThread(thread = {}) {
    this.insertThreadStatement().run(
      thread.workspaceId,
      thread.id,
      thread.title,
      thread.contextRef?.kind || null,
      thread.contextRef?.id || null,
      thread.createdAt,
      thread.updatedAt
    );
  }

  insertMessage(message = {}) {
    this.insertMessageStatement().run(
      message.workspaceId,
      message.id,
      message.threadId,
      message.parentMessageId || null,
      message.role,
      cleanId(message.providerId, 'message.providerId'),
      cleanId(message.sessionKey, 'message.sessionKey'),
      message.role === 'user' ? message.state : null,
      message.text,
      JSON.stringify(Array.isArray(message.attachments) ? message.attachments : []),
      message.role === 'user' ? message.deliveredAt || null : null,
      message.role === 'user' ? message.answeredAt || null : null,
      message.role === 'user' ? message.canceledAt || null : null,
      message.role === 'agent' ? message.readAt || null : null,
      message.createdAt,
      message.updatedAt
    );
  }

  createThread(thread = {}, message = {}) {
    const safeWorkspaceId = cleanWorkspaceId(thread.workspaceId);
    if (message.workspaceId !== safeWorkspaceId || message.threadId !== thread.id) {
      throw threadStoreError(
        'THREAD_CREATE_RELATION_INVALID',
        'Initial Thread message must belong to the new Thread and workspace.',
        { threadId: thread.id || null, messageId: message.id || null },
        400
      );
    }
    if (message.role !== 'user' || message.state !== 'queued' || message.parentMessageId) {
      throw threadStoreError(
        'THREAD_CREATE_MESSAGE_INVALID',
        'A new Thread must start with one queued root user message.',
        { threadId: thread.id || null, messageId: message.id || null },
        400
      );
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.insertThread(thread);
      this.insertMessage(message);
      this.db.exec('COMMIT');
      return {
        thread: this.getThread(safeWorkspaceId, thread.id),
        message: this.getMessage(safeWorkspaceId, message.id)
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (String(error.message || '').includes('UNIQUE constraint failed')) {
        throw threadStoreError(
          'THREAD_ALREADY_EXISTS',
          'Thread or initial message already exists.',
          { threadId: thread.id || null, messageId: message.id || null }
        );
      }
      throw error;
    }
  }

  appendUserMessage(thread = {}, message = {}) {
    const workspaceId = cleanWorkspaceId(thread.workspaceId);
    const threadId = cleanId(thread.id, 'threadId');
    if (message.workspaceId !== workspaceId || message.threadId !== threadId) {
      throw threadStoreError(
        'THREAD_MESSAGE_RELATION_INVALID',
        'Thread message must belong to the target Thread and workspace.',
        { threadId, messageId: message.id || null },
        400
      );
    }
    if (message.role !== 'user' || message.state !== 'queued') {
      throw threadStoreError(
        'THREAD_USER_MESSAGE_INVALID',
        'A user Thread turn must start in queued state.',
        { threadId, messageId: message.id || null },
        400
      );
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const storedThread = this.db.prepare(`
        SELECT * FROM threads WHERE workspace_id = ? AND id = ?
      `).get(workspaceId, threadId);
      if (!storedThread) {
        throw threadStoreError('THREAD_NOT_FOUND', 'Thread was not found.', { threadId }, 404);
      }

      const pending = this.db.prepare(`
        SELECT id, state
        FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND role = 'user' AND state IN ('queued', 'delivered')
        LIMIT 1
      `).get(workspaceId, threadId);
      if (pending) {
        throw threadStoreError(
          'THREAD_PENDING_MESSAGE_EXISTS',
          'Thread already has a user message waiting for an answer.',
          { threadId, messageId: pending.id, state: pending.state }
        );
      }

      const latest = this.db.prepare(`
        SELECT *
        FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND NOT (role = 'user' AND state = 'canceled')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(workspaceId, threadId);
      if (!latest || latest.role !== 'agent') {
        throw threadStoreError(
          'THREAD_SEQUENCE_INVALID',
          'Thread can continue only after the agent has answered.',
          { threadId, latestMessageId: latest?.id || null }
        );
      }
      if (message.parentMessageId !== latest.id) {
        throw threadStoreError(
          'THREAD_PARENT_MISMATCH',
          'New user message must continue from the latest agent reply.',
          { threadId, expectedParentMessageId: latest.id, parentMessageId: message.parentMessageId || null },
          400
        );
      }

      this.insertMessage(message);
      this.db.prepare(`
        UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?
      `).run(message.updatedAt, workspaceId, threadId);
      this.db.exec('COMMIT');
      return {
        thread: this.getThread(workspaceId, threadId),
        message: this.getMessage(workspaceId, message.id)
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (String(error.message || '').includes('idx_thread_messages_one_pending_user')) {
        throw threadStoreError(
          'THREAD_PENDING_MESSAGE_EXISTS',
          'Thread already has a user message waiting for an answer.',
          { threadId }
        );
      }
      throw error;
    }
  }

  markUserMessageDelivered(workspaceId, messageId, deliveredAt) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanId(messageId, 'messageId');
    const at = String(deliveredAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
        UPDATE thread_messages
        SET state = 'delivered', delivered_at = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND role = 'user' AND state = 'queued'
      `).run(at, at, safeWorkspaceId, safeMessageId);
      if (Number(result.changes || 0) !== 1) {
        const current = this.db.prepare(`
          SELECT role, state FROM thread_messages WHERE workspace_id = ? AND id = ?
        `).get(safeWorkspaceId, safeMessageId);
        if (!current) throw threadStoreError('THREAD_MESSAGE_NOT_FOUND', 'Thread message was not found.', { messageId: safeMessageId }, 404);
        throw threadStoreError(
          'THREAD_MESSAGE_NOT_QUEUED',
          'Only a queued user Thread message can be marked delivered.',
          { messageId: safeMessageId, role: current.role, state: current.state }
        );
      }
      const message = this.getMessage(safeWorkspaceId, safeMessageId);
      this.db.prepare(`
        UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?
      `).run(at, safeWorkspaceId, message.threadId);
      this.db.exec('COMMIT');
      return message;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cancelQueuedMessage(workspaceId, messageId, canceledAt) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanId(messageId, 'messageId');
    const at = String(canceledAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const before = this.db.prepare(`
        SELECT * FROM thread_messages WHERE workspace_id = ? AND id = ?
      `).get(safeWorkspaceId, safeMessageId);
      if (!before) throw threadStoreError('THREAD_MESSAGE_NOT_FOUND', 'Thread message was not found.', { messageId: safeMessageId }, 404);
      if (before.role !== 'user' || before.state !== 'queued') {
        throw threadStoreError(
          'THREAD_MESSAGE_NOT_CANCELABLE',
          'Thread delivery can be canceled only while the user message is queued.',
          { messageId: safeMessageId, role: before.role, state: before.state }
        );
      }

      this.db.prepare(`
        UPDATE thread_messages
        SET state = 'canceled', canceled_at = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND role = 'user' AND state = 'queued'
      `).run(at, at, safeWorkspaceId, safeMessageId);

      const activeCount = Number(this.db.prepare(`
        SELECT COUNT(*) AS count
        FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND NOT (role = 'user' AND state = 'canceled')
      `).get(safeWorkspaceId, before.thread_id)?.count || 0);
      const threadDeleted = activeCount === 0;
      if (threadDeleted) {
        this.db.prepare(`DELETE FROM threads WHERE workspace_id = ? AND id = ?`)
          .run(safeWorkspaceId, before.thread_id);
      } else {
        this.db.prepare(`UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?`)
          .run(at, safeWorkspaceId, before.thread_id);
      }

      this.db.exec('COMMIT');
      return {
        threadId: before.thread_id,
        threadDeleted,
        message: {
          ...messageRow(before),
          state: 'canceled',
          canceledAt: at,
          updatedAt: at
        }
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  replyToUserMessage(workspaceId, threadId, targetMessageId, reply = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanId(threadId, 'threadId');
    const safeTargetId = cleanId(targetMessageId, 'replyToMessageId');
    const at = String(reply.createdAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT *
        FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ? AND id = ?
      `).get(safeWorkspaceId, safeThreadId, safeTargetId);
      if (!target) {
        throw threadStoreError(
          'THREAD_REPLY_TARGET_NOT_FOUND',
          'Thread reply target was not found.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId },
          404
        );
      }
      if (target.role !== 'user' || target.state !== 'delivered') {
        throw threadStoreError(
          'THREAD_REPLY_TARGET_NOT_PENDING',
          'Thread reply target is not a delivered user message waiting for an answer.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId, role: target.role, state: target.state }
        );
      }

      const latest = this.db.prepare(`
        SELECT id
        FROM thread_messages
        WHERE workspace_id = ? AND thread_id = ?
          AND NOT (role = 'user' AND state = 'canceled')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(safeWorkspaceId, safeThreadId);
      if (latest?.id !== safeTargetId) {
        throw threadStoreError(
          'THREAD_REPLY_TARGET_NOT_LATEST',
          'Agent reply must target the latest pending user message in this linear Thread.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId, latestMessageId: latest?.id || null }
        );
      }

      this.db.prepare(`
        UPDATE thread_messages
        SET state = 'answered', answered_at = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND role = 'user' AND state = 'delivered'
      `).run(at, at, safeWorkspaceId, safeTargetId);
      this.insertMessage(reply);
      this.db.prepare(`UPDATE threads SET updated_at = ? WHERE workspace_id = ? AND id = ?`)
        .run(at, safeWorkspaceId, safeThreadId);
      this.db.exec('COMMIT');

      return {
        thread: this.getThread(safeWorkspaceId, safeThreadId),
        target: this.getMessage(safeWorkspaceId, safeTargetId),
        reply: this.getMessage(safeWorkspaceId, reply.id)
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (String(error.message || '').includes('idx_thread_messages_one_agent_reply')) {
        throw threadStoreError(
          'THREAD_MESSAGE_ALREADY_ANSWERED',
          'Thread user message already has an agent reply.',
          { threadId: safeThreadId, replyToMessageId: safeTargetId }
        );
      }
      throw error;
    }
  }

  setContextRef(workspaceId, threadId, contextRef = {}, updatedAt = null) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanId(threadId, 'threadId');
    const kind = cleanId(contextRef.kind, 'contextRef.kind');
    const id = cleanId(contextRef.id, 'contextRef.id');
    const at = String(updatedAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare(`
        SELECT context_kind, context_id
        FROM threads
        WHERE workspace_id = ? AND id = ?
      `).get(safeWorkspaceId, safeThreadId);
      if (!current) {
        throw threadStoreError('THREAD_NOT_FOUND', 'Thread was not found.', { threadId: safeThreadId }, 404);
      }
      if (current.context_kind || current.context_id) {
        if (current.context_kind === kind && current.context_id === id) {
          this.db.exec('COMMIT');
          return this.getThread(safeWorkspaceId, safeThreadId);
        }
        throw threadStoreError(
          'THREAD_CONTEXT_ALREADY_SET',
          'Thread already points at another durable context.',
          {
            threadId: safeThreadId,
            contextRef: { kind: current.context_kind, id: current.context_id }
          }
        );
      }

      const result = this.db.prepare(`
        UPDATE threads
        SET context_kind = ?, context_id = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
          AND context_kind IS NULL AND context_id IS NULL
      `).run(kind, id, at, safeWorkspaceId, safeThreadId);
      if (Number(result.changes || 0) !== 1) {
        throw threadStoreError(
          'THREAD_CONTEXT_CONFLICT',
          'Thread context changed concurrently.',
          { threadId: safeThreadId }
        );
      }

      this.db.exec('COMMIT');
      return this.getThread(safeWorkspaceId, safeThreadId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  markAgentMessageRead(workspaceId, messageId, readAt) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanId(messageId, 'messageId');
    const at = String(readAt || new Date().toISOString());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare(`
        SELECT * FROM thread_messages WHERE workspace_id = ? AND id = ?
      `).get(safeWorkspaceId, safeMessageId);
      if (!current) throw threadStoreError('THREAD_MESSAGE_NOT_FOUND', 'Thread message was not found.', { messageId: safeMessageId }, 404);
      if (current.role !== 'agent') {
        throw threadStoreError(
          'THREAD_MESSAGE_NOT_AGENT',
          'Only an agent Thread message can be marked read.',
          { messageId: safeMessageId, role: current.role },
          400
        );
      }
      if (!current.read_at) {
        this.db.prepare(`
          UPDATE thread_messages SET read_at = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND role = 'agent' AND read_at IS NULL
        `).run(at, at, safeWorkspaceId, safeMessageId);
      }
      this.db.exec('COMMIT');
      return this.getMessage(safeWorkspaceId, safeMessageId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

module.exports = { ThreadStore };
