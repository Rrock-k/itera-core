'use strict';

const { Pool } = require('pg');
const {
  assertRecordBatch,
  assertRecordPayload
} = require('./payload-limits');
const {
  normalizeTasks,
  taskId,
  taskIdNumber
} = require('./task-operations');
const {
  ACTIVITY_PAYLOAD_KIND,
  WORKSPACE_SNAPSHOT_KIND,
  activityStorageParts,
  hydrateActivityRecord
} = require('./activity-storage');
const {
  DELIVERY_BODY_KIND,
  DELIVERY_KIND,
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryPayload,
  deliveryRecord,
  deliveryWithStatus
} = require('./delivery-storage');

function cleanIdentifier(value = '', fallback = 'public') {
  const text = String(value || fallback).trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(text)) {
    throw new Error(`Invalid PostgreSQL identifier: ${text || '(missing)'}.`);
  }
  return text;
}

function quoteIdentifier(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function cleanKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(kind)) {
    throw new Error(`Invalid record kind: ${kind || '(missing)'}.`);
  }
  return kind;
}

function cleanWorkspaceId(value) {
  const workspaceId = String(value || '').trim();
  if (!workspaceId) throw new Error('workspaceId is required.');
  return workspaceId;
}

function recordIdFromData(data = {}, index = 0) {
  const id = String(data.id || data.key || '').trim();
  if (id) return id.slice(0, 240);
  return `record-${Date.now().toString(36)}-${index}`;
}

function cleanRecordPageLimit(value, fallback = 40) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), 100));
}

function cleanRecordPageCursor(value = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const updatedAt = String(value.updatedAt || '').trim();
  const id = String(value.id || '').trim();
  if (!updatedAt || !id || !Number.isFinite(Date.parse(updatedAt))) return null;
  return { updatedAt, id: id.slice(0, 240) };
}

function parseRecordJson(value = '') {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function recordFromRow(row = null) {
  if (!row) return null;
  const data = parseRecordJson(row.data_json);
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

function cleanThreadId(value = '', label = 'id') {
  const id = String(value || '').trim();
  if (!id) {
    throw stateError(
      'THREAD_ID_REQUIRED',
      `${label} is required.`,
      { label },
      400
    );
  }
  return id.slice(0, 240);
}

function parseArrayJson(value = '') {
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function threadFromRow(row = null) {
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

function threadMessageFromRow(row = null) {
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
    attachments: parseArrayJson(row.attachments_json),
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

function stateError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

function isUniqueViolation(error) {
  return String(error?.code || '') === '23505';
}

class PostgresStateStore {
  constructor({
    connectionString,
    schema = 'public',
    pool = null,
    maxConnections = 12
  } = {}) {
    if (!connectionString && !pool) {
      throw new Error('PostgreSQL connectionString is required.');
    }
    this.schema = cleanIdentifier(schema);
    this.schemaSql = quoteIdentifier(this.schema);
    this.pool = pool || new Pool({
      connectionString,
      max: Math.max(2, Number(maxConnections) || 12),
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000
    });
    this.ownsPool = !pool;
    this.active = false;
  }

  table(name) {
    return `${this.schemaSql}.${quoteIdentifier(name)}`;
  }

  async hydrateActivityRecordsTx(
    client,
    workspaceId,
    activities = []
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const records = (Array.isArray(activities) ? activities : [])
      .filter((activity) => activity && typeof activity === 'object');
    if (!records.length) return [];

    const payloadIds = [...new Set(records
      .map((activity) => String(activity.activityPayloadId || '').trim())
      .filter(Boolean))];
    const payloadResult = payloadIds.length
      ? await client.query(
          `SELECT * FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2
             AND id = ANY($3::text[])`,
          [safeWorkspaceId, ACTIVITY_PAYLOAD_KIND, payloadIds]
        )
      : { rows: [] };
    const payloads = new Map(
      payloadResult.rows.map((row) => [row.id, recordFromRow(row)])
    );

    const snapshotIds = [...new Set([...payloads.values()].flatMap((payload) => [
      payload?.lifecycle?.beforeSnapshotId,
      payload?.change?.beforeSnapshotId,
      payload?.change?.afterSnapshotId
    ]).map((value) => String(value || '').trim()).filter(Boolean))];
    const snapshotResult = snapshotIds.length
      ? await client.query(
          `SELECT * FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2
             AND id = ANY($3::text[])`,
          [safeWorkspaceId, WORKSPACE_SNAPSHOT_KIND, snapshotIds]
        )
      : { rows: [] };
    const snapshots = new Map(
      snapshotResult.rows.map((row) => [row.id, recordFromRow(row)])
    );

    return records.map((activity) => hydrateActivityRecord(
      activity,
      payloads.get(String(activity.activityPayloadId || '').trim()) || null,
      snapshots
    ));
  }

  async hydrateActivityRecordTx(
    client,
    workspaceId,
    activity = {}
  ) {
    if (!activity) return null;
    const [hydrated] = await this.hydrateActivityRecordsTx(
      client,
      workspaceId,
      [activity]
    );
    return hydrated || null;
  }

  async ensureSchema(client) {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.schemaSql}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('records')} (
        source_rowid BIGINT,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        position BIGINT NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, kind, id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_records_workspace_kind_position
      ON ${this.table('records')}(workspace_id, kind, position, updated_at, id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_records_workspace_kind_updated
      ON ${this.table('records')}(workspace_id, kind, updated_at DESC, id DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_scope_updated
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'sessionScopeKey'),
        updated_at DESC,
        id DESC
      ) WHERE kind = 'activity'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_scope_delivery
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'sessionScopeKey'),
        (data_json::jsonb ->> 'deliveryStatus'),
        updated_at,
        id
      ) WHERE kind = 'activity'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_type_execution
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'activityType'),
        (data_json::jsonb ->> 'executionStatus'),
        updated_at,
        id
      ) WHERE kind = 'activity'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_scope_command
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'sessionScopeKey'),
        (data_json::jsonb ->> 'commandId')
      ) WHERE kind = 'activity'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_scope_delivery_id
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'sessionScopeKey'),
        (data_json::jsonb #>> '{delivery,id}')
      ) WHERE kind = 'activity'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_delivery_scope_status
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'sessionScopeKey'),
        (data_json::jsonb ->> 'status'),
        updated_at,
        id
      ) WHERE kind = 'delivery'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_delivery_activity
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb ->> 'activityId')
      ) WHERE kind = 'delivery'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_activity_thread_message
      ON ${this.table('records')}(
        workspace_id,
        (data_json::jsonb #>> '{source,threadId}'),
        (data_json::jsonb #>> '{source,threadMessageId}')
      ) WHERE kind = 'activity'
        AND data_json::jsonb ->> 'activityType' = 'thread-message'
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('sequences')} (
        source_rowid BIGINT,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        value BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, name)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('threads')} (
        source_rowid BIGINT,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        context_kind TEXT,
        context_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_threads_workspace_updated
      ON ${this.table('threads')}(workspace_id, updated_at DESC, id DESC)
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('thread_messages')} (
        source_rowid BIGINT,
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
          REFERENCES ${this.table('threads')}(workspace_id, id)
          ON DELETE CASCADE,
        FOREIGN KEY (workspace_id, parent_message_id)
          REFERENCES ${this.table('thread_messages')}(workspace_id, id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_thread_messages_thread_created
      ON ${this.table('thread_messages')}(workspace_id, thread_id, created_at, id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_thread_messages_session_created
      ON ${this.table('thread_messages')}(workspace_id, provider_id, session_key, created_at, id)
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_thread_messages_one_pending_user
      ON ${this.table('thread_messages')}(workspace_id, thread_id)
      WHERE role = 'user' AND state IN ('queued', 'delivered')
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_thread_messages_one_agent_reply
      ON ${this.table('thread_messages')}(workspace_id, parent_message_id)
      WHERE role = 'agent' AND parent_message_id IS NOT NULL
    `);
  }

  async init() {
    await this.withClient((client) => this.ensureSchema(client));
    this.active = true;
    return this;
  }

  async close() {
    if (this.ownsPool) await this.pool.end();
  }

  async withClient(operation) {
    const client = await this.pool.connect();
    try {
      return await operation(client);
    } finally {
      client.release();
    }
  }

  async transaction(operation) {
    return this.withClient(async (client) => {
      await client.query('BEGIN');
      try {
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  }

  async lockRecordKind(client, workspaceId, kind) {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [`itera:records:${workspaceId}:${kind}`]
    );
  }

  async sequenceValue(workspaceId, name) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeName = cleanKind(name);
    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT value::text AS value
         FROM ${this.table('sequences')}
         WHERE workspace_id = $1 AND name = $2`,
        [safeWorkspaceId, safeName]
      );
      return result.rows[0] ? Number(result.rows[0].value || 0) : null;
    });
  }

  async reserveSequence(workspaceId, name, count = 1, minimum = 0) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeName = cleanKind(name);
    const safeCount = Math.max(0, Math.floor(Number(count) || 0));
    const safeMinimum = Math.max(0, Math.floor(Number(minimum) || 0));
    return this.transaction(async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`itera:sequence:${safeWorkspaceId}:${safeName}`]
      );
      const result = await client.query(
        `INSERT INTO ${this.table('sequences')} (workspace_id, name, value)
         VALUES ($1, $2, $3::bigint + $4::bigint)
         ON CONFLICT (workspace_id, name) DO UPDATE SET
           value = GREATEST(${this.table('sequences')}.value, $3::bigint) + $4::bigint
         RETURNING value::text AS value`,
        [safeWorkspaceId, safeName, safeMinimum, safeCount]
      );
      const next = Number(result.rows[0]?.value || 0);
      const previous = next - safeCount;
      return Array.from(
        { length: safeCount },
        (_item, index) => previous + index + 1
      );
    });
  }

  async listRecordsTx(client, workspaceId, kind) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const result = await client.query(
      `SELECT * FROM ${this.table('records')}
       WHERE workspace_id = $1 AND kind = $2
       ORDER BY position ASC, updated_at ASC, id ASC`,
      [safeWorkspaceId, safeKind]
    );
    return result.rows.map(recordFromRow);
  }

  async listRecords(workspaceId, kind) {
    return this.withClient(
      (client) => this.listRecordsTx(client, workspaceId, kind)
    );
  }

  async getRecordTx(
    client,
    workspaceId,
    kind,
    id,
    { forUpdate = false } = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeId = String(id || '').trim();
    if (!safeId) return null;
    const result = await client.query(
      `SELECT * FROM ${this.table('records')}
       WHERE workspace_id = $1 AND kind = $2 AND id = $3
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [safeWorkspaceId, safeKind, safeId]
    );
    return recordFromRow(result.rows[0] || null);
  }

  async getRecord(workspaceId, kind, id) {
    const safeKind = cleanKind(kind);
    return this.withClient(async (client) => {
      const record = await this.getRecordTx(
        client,
        workspaceId,
        safeKind,
        id
      );
      return safeKind === 'activity'
        ? this.hydrateActivityRecordTx(client, workspaceId, record)
        : record;
    });
  }

  async listRecordsPage(workspaceId, kind, options = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeLimit = cleanRecordPageLimit(options.limit);
    const pageLimit = safeLimit + 1;
    const sessionScopeKey = String(options.sessionScopeKey || '').trim();
    const before = cleanRecordPageCursor(options.before);

    return this.withClient(async (client) => {
      const conditions = ['workspace_id = $1', 'kind = $2'];
      const baseParams = [safeWorkspaceId, safeKind];
      if (sessionScopeKey) {
        baseParams.push(sessionScopeKey);
        conditions.push(
          `data_json::jsonb ->> 'sessionScopeKey' = $${baseParams.length}`
        );
      }

      const pageConditions = [...conditions];
      const pageParams = [...baseParams];
      if (before) {
        const updatedAtIndex = pageParams.push(before.updatedAt);
        const idIndex = pageParams.push(before.id);
        pageConditions.push(
          `(updated_at < $${updatedAtIndex}
            OR (updated_at = $${updatedAtIndex} AND id < $${idIndex}))`
        );
      }
      const limitIndex = pageParams.push(pageLimit);

      const [pageResult, totalResult] = await Promise.all([
        client.query(
          `SELECT * FROM ${this.table('records')}
           WHERE ${pageConditions.join(' AND ')}
           ORDER BY updated_at DESC, id DESC
           LIMIT $${limitIndex}`,
          pageParams
        ),
        client.query(
          `SELECT COUNT(*)::text AS total
           FROM ${this.table('records')}
           WHERE ${conditions.join(' AND ')}`,
          baseParams
        )
      ]);

      const hasMore = pageResult.rows.length > safeLimit;
      const rows = pageResult.rows.slice(0, safeLimit);
      const lastRow = rows[rows.length - 1] || null;
      return {
        items: rows.map(recordFromRow),
        total: Number(totalResult.rows[0]?.total || 0),
        count: rows.length,
        limit: safeLimit,
        hasMore,
        nextBefore: hasMore && lastRow
          ? { updatedAt: lastRow.updated_at, id: lastRow.id }
          : null
      };
    });
  }

  async writePlainRecordTx(
    client,
    workspaceId,
    kind,
    item,
    conflict = 'error'
  ) {
    let conflictSql = '';
    if (conflict === 'ignore') {
      conflictSql = 'ON CONFLICT (workspace_id, kind, id) DO NOTHING';
    } else if (conflict === 'update') {
      conflictSql = `ON CONFLICT (workspace_id, kind, id) DO UPDATE SET
        position = EXCLUDED.position,
        data_json = EXCLUDED.data_json,
        updated_at = EXCLUDED.updated_at`;
    }
    return client.query(
      `INSERT INTO ${this.table('records')} (
         workspace_id, kind, id, position, data_json, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ${conflictSql}
       RETURNING *`,
      [
        workspaceId,
        kind,
        item.id,
        item.position,
        JSON.stringify(item.record),
        item.createdAt,
        item.updatedAt
      ]
    );
  }

  async writeActivityRecordTx(
    client,
    workspaceId,
    item,
    conflict = 'error'
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const payloadId = String(
      item?.record?.activityPayloadId || ''
    ).trim();
    const currentPayload = payloadId
      ? await this.getRecordTx(
          client,
          safeWorkspaceId,
          ACTIVITY_PAYLOAD_KIND,
          payloadId,
          { forUpdate: conflict === 'update' }
        )
      : null;
    const parts = activityStorageParts(item.record, currentPayload);
    assertRecordPayload(parts.activity, {
      workspaceId: safeWorkspaceId,
      kind: 'activity',
      id: parts.activity.id
    });
    assertRecordPayload(parts.payload, {
      workspaceId: safeWorkspaceId,
      kind: ACTIVITY_PAYLOAD_KIND,
      id: parts.payload.id
    });
    for (const snapshot of parts.snapshots) {
      assertRecordPayload(snapshot, {
        workspaceId: safeWorkspaceId,
        kind: WORKSPACE_SNAPSHOT_KIND,
        id: snapshot.id
      });
    }

    const activityItem = {
      id: parts.activity.id,
      position: Number(parts.activity.position || item.position || 0),
      createdAt: parts.activity.createdAt || item.createdAt,
      updatedAt: parts.activity.updatedAt || item.updatedAt,
      record: parts.activity
    };
    const activityResult = await this.writePlainRecordTx(
      client,
      safeWorkspaceId,
      'activity',
      activityItem,
      conflict
    );
    if (activityResult.rowCount === 0) return activityResult;

    for (const snapshot of parts.snapshots) {
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        WORKSPACE_SNAPSHOT_KIND,
        {
          id: snapshot.id,
          position: Number(snapshot.position || 0),
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.updatedAt,
          record: snapshot
        },
        'ignore'
      );
    }
    await this.writePlainRecordTx(
      client,
      safeWorkspaceId,
      ACTIVITY_PAYLOAD_KIND,
      {
        id: parts.payload.id,
        position: Number(parts.payload.position || activityItem.position || 0),
        createdAt: parts.payload.createdAt || activityItem.createdAt,
        updatedAt: parts.payload.updatedAt || activityItem.updatedAt,
        record: parts.payload
      },
      'update'
    );
    return activityResult;
  }

  async writeRecordTx(
    client,
    workspaceId,
    kind,
    item,
    conflict = 'error'
  ) {
    if (kind === 'activity') {
      return this.writeActivityRecordTx(
        client,
        workspaceId,
        item,
        conflict
      );
    }
    return this.writePlainRecordTx(
      client,
      workspaceId,
      kind,
      item,
      conflict
    );
  }

  async setRecords(workspaceId, kind, items = []) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const now = new Date().toISOString();
    const records = (Array.isArray(items) ? items : []).map((raw, index) => {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : {};
      const id = recordIdFromData(source, index);
      const createdAt = source.createdAt || now;
      const updatedAt = source.updatedAt || now;
      const position = index;
      return {
        id,
        position,
        createdAt,
        updatedAt,
        record: {
          ...source,
          id,
          workspaceId: safeWorkspaceId,
          kind: safeKind,
          createdAt,
          updatedAt
        }
      };
    });
    assertRecordBatch(records.map((item) => item.record), {
      workspaceId: safeWorkspaceId,
      kind: safeKind
    });

    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, safeKind);
      await client.query(
        `DELETE FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = $2`,
        [safeWorkspaceId, safeKind]
      );
      if (safeKind === 'activity') {
        await client.query(
          `DELETE FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2`,
          [safeWorkspaceId, ACTIVITY_PAYLOAD_KIND]
        );
      }
      for (const item of records) {
        await this.writeRecordTx(
          client,
          safeWorkspaceId,
          safeKind,
          item
        );
      }
      return this.listRecordsTx(client, safeWorkspaceId, safeKind);
    });
  }

  async patchRecords(workspaceId, kind, patch = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const upsert = Array.isArray(patch.upsert) ? patch.upsert : [];
    const removeIds = (
      Array.isArray(patch.removeIds)
        ? patch.removeIds
        : Array.isArray(patch.deleteIds)
          ? patch.deleteIds
          : []
    )
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .slice(0, 500);

    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, safeKind);
      if (removeIds.length) {
        if (safeKind === 'activity') {
          const removed = await client.query(
            `SELECT data_json::jsonb ->> 'activityPayloadId' AS payload_id
             FROM ${this.table('records')}
             WHERE workspace_id = $1 AND kind = 'activity'
               AND id = ANY($2::text[])`,
            [safeWorkspaceId, removeIds]
          );
          const payloadIds = removed.rows
            .map((row) => String(row.payload_id || '').trim())
            .filter(Boolean);
          if (payloadIds.length) {
            await client.query(
              `DELETE FROM ${this.table('records')}
               WHERE workspace_id = $1 AND kind = $2
                 AND id = ANY($3::text[])`,
              [safeWorkspaceId, ACTIVITY_PAYLOAD_KIND, payloadIds]
            );
          }
        }
        await client.query(
          `DELETE FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2
             AND id = ANY($3::text[])`,
          [safeWorkspaceId, safeKind, removeIds]
        );
      }

      if (upsert.length) {
        const existingResult = await client.query(
          `SELECT * FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2
           FOR UPDATE`,
          [safeWorkspaceId, safeKind]
        );
        const existing = new Map(
          existingResult.rows.map((row) => [row.id, row])
        );
        let nextPosition = existingResult.rows.reduce(
          (maximum, row) => Math.max(maximum, Number(row.position || 0)),
          0
        ) + 1;
        const now = new Date().toISOString();
        const records = upsert.map((raw, index) => {
          const source = raw && typeof raw === 'object' && !Array.isArray(raw)
            ? raw
            : {};
          const id = recordIdFromData(source, index);
          const current = recordFromRow(existing.get(id) || null);
          const explicitPosition = Number(source.position);
          const position = Number.isFinite(explicitPosition)
            ? explicitPosition
            : current?.position ?? nextPosition++;
          const createdAt = source.createdAt || current?.createdAt || now;
          const updatedAt = source.updatedAt || now;
          return {
            id,
            position,
            createdAt,
            updatedAt,
            record: {
              ...(current || {}),
              ...source,
              id,
              workspaceId: safeWorkspaceId,
              kind: safeKind,
              position,
              createdAt,
              updatedAt
            }
          };
        });
        assertRecordBatch(records.map((item) => item.record), {
          workspaceId: safeWorkspaceId,
          kind: safeKind
        });
        for (const item of records) {
          await this.writeRecordTx(
            client,
            safeWorkspaceId,
            safeKind,
            item,
            'update'
          );
        }
      }

      return this.listRecordsTx(client, safeWorkspaceId, safeKind);
    });
  }

  async upsertRecord(workspaceId, kind, raw = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const source = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : {};
    const id = recordIdFromData(source, 0);

    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, safeKind);
      const existing = await this.getRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        id,
        { forUpdate: true }
      );
      let position = existing?.position;
      if (position === undefined) {
        const maximum = await client.query(
          `SELECT COALESCE(MAX(position), 0)::text AS value
           FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = $2`,
          [safeWorkspaceId, safeKind]
        );
        position = Number(maximum.rows[0]?.value || 0) + 1;
      }
      const explicitPosition = Number(source.position);
      if (Number.isFinite(explicitPosition)) position = explicitPosition;

      const now = new Date().toISOString();
      const createdAt = source.createdAt || existing?.createdAt || now;
      const updatedAt = source.updatedAt || now;
      const record = {
        ...(existing || {}),
        ...source,
        id,
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        position,
        createdAt,
        updatedAt
      };
      assertRecordPayload(record, {
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        id
      });
      await this.writeRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        { id, position, createdAt, updatedAt, record },
        'update'
      );
      if (safeKind !== 'activity') return record;
      const stored = await this.getRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        id
      );
      return this.hydrateActivityRecordTx(client, safeWorkspaceId, stored);
    });
  }

  async insertRecordIfAbsent(workspaceId, kind, raw = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const source = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : {};
    const id = recordIdFromData(source, 0);

    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, safeKind);
      const existing = await this.getRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        id,
        { forUpdate: true }
      );
      if (existing) {
        return {
          inserted: false,
          record: safeKind === 'activity'
            ? await this.hydrateActivityRecordTx(client, safeWorkspaceId, existing)
            : existing
        };
      }

      const maximum = await client.query(
        `SELECT COALESCE(MAX(position), 0)::text AS value
         FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = $2`,
        [safeWorkspaceId, safeKind]
      );
      const explicitPosition = Number(source.position);
      const position = Number.isFinite(explicitPosition)
        ? explicitPosition
        : Number(maximum.rows[0]?.value || 0) + 1;
      const now = new Date().toISOString();
      const createdAt = source.createdAt || now;
      const updatedAt = source.updatedAt || now;
      const record = {
        ...source,
        id,
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        position,
        createdAt,
        updatedAt
      };
      assertRecordPayload(record, {
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        id
      });
      const result = await this.writeRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        { id, position, createdAt, updatedAt, record },
        'ignore'
      );
      if (result.rowCount === 1) {
        const stored = safeKind === 'activity'
          ? await this.hydrateActivityRecordTx(
              client,
              safeWorkspaceId,
              await this.getRecordTx(client, safeWorkspaceId, safeKind, id)
            )
          : record;
        return { inserted: true, record: stored };
      }
      const stored = await this.getRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        id
      );
      return {
        inserted: false,
        record: safeKind === 'activity'
          ? await this.hydrateActivityRecordTx(client, safeWorkspaceId, stored)
          : stored
      };
    });
  }

  async claimRecord(workspaceId, kind, id, options = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeId = String(id || '').trim();
    const expectedField = String(options.expectedField || '').trim();
    const expectedValue = options.expectedValue;
    const source = options.record &&
      typeof options.record === 'object' &&
      !Array.isArray(options.record)
      ? options.record
      : null;

    if (!safeId) throw new Error('record id is required.');
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(expectedField)) {
      throw new Error('expectedField is invalid.');
    }
    if (!source) throw new Error('claimed record is required.');

    return this.transaction(async (client) => {
      const existing = await this.getRecordTx(
        client,
        safeWorkspaceId,
        safeKind,
        safeId,
        { forUpdate: true }
      );
      if (!existing || existing[expectedField] !== expectedValue) return null;

      const now = new Date().toISOString();
      const createdAt = source.createdAt || existing.createdAt || now;
      const updatedAt = source.updatedAt || now;
      const record = {
        ...existing,
        ...source,
        id: safeId,
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        position: existing.position,
        createdAt,
        updatedAt
      };
      assertRecordPayload(record, {
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        id: safeId
      });
      if (safeKind === 'activity') {
        await this.writeActivityRecordTx(
          client,
          safeWorkspaceId,
          {
            id: safeId,
            position: existing.position,
            createdAt,
            updatedAt,
            record
          },
          'update'
        );
        return this.hydrateActivityRecordTx(
          client,
          safeWorkspaceId,
          await this.getRecordTx(client, safeWorkspaceId, safeKind, safeId)
        );
      }
      await client.query(
        `UPDATE ${this.table('records')}
         SET data_json = $1, updated_at = $2
         WHERE workspace_id = $3 AND kind = $4 AND id = $5`,
        [
          JSON.stringify(record),
          updatedAt,
          safeWorkspaceId,
          safeKind,
          safeId
        ]
      );
      return record;
    });
  }

  canonicalDeliveryParts(workspaceId, rawDelivery = {}, rawBody = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const body = deliveryBodyRecord(rawBody.text, {
      ...rawBody,
      workspaceId: safeWorkspaceId
    });
    if (rawBody.id && rawBody.id !== body.id) {
      throw stateError(
        'DELIVERY_BODY_ID_MISMATCH',
        'Delivery body id does not match its immutable hash.',
        { bodyId: rawBody.id, expectedBodyId: body.id },
        409
      );
    }
    const delivery = deliveryRecord({
      ...rawDelivery,
      workspaceId: safeWorkspaceId,
      bodyId: body.id
    });
    return { delivery, body };
  }

  async writeDeliveryBodyTx(client, workspaceId, body = {}) {
    const existing = await this.getRecordTx(
      client,
      workspaceId,
      DELIVERY_BODY_KIND,
      body.id,
      { forUpdate: true }
    );
    if (existing) {
      if (existing.hash !== body.hash || existing.text !== body.text) {
        throw stateError(
          'DELIVERY_BODY_IMMUTABLE_CONFLICT',
          'Immutable delivery body conflicts with an existing record.',
          { bodyId: body.id },
          409
        );
      }
      return existing;
    }
    await this.writePlainRecordTx(
      client,
      workspaceId,
      DELIVERY_BODY_KIND,
      {
        id: body.id,
        position: Number(body.position || 0),
        createdAt: body.createdAt,
        updatedAt: body.updatedAt,
        record: body
      },
      'ignore'
    );
    return body;
  }

  async createDelivery(workspaceId, rawDelivery = {}, rawBody = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const { delivery, body } = this.canonicalDeliveryParts(
      safeWorkspaceId,
      rawDelivery,
      rawBody
    );
    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, DELIVERY_KIND);
      await this.writeDeliveryBodyTx(client, safeWorkspaceId, body);
      const existing = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        delivery.id,
        { forUpdate: true }
      );
      if (existing) {
        return { inserted: false, delivery: deliveryRecord(existing), body };
      }
      const maximum = await client.query(
        `SELECT COALESCE(MAX(position), 0)::text AS value
         FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = $2`,
        [safeWorkspaceId, DELIVERY_KIND]
      );
      const position = Number(delivery.position) > 0
        ? Number(delivery.position)
        : Number(maximum.rows[0]?.value || 0) + 1;
      const stored = deliveryRecord({ ...delivery, position });
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        {
          id: stored.id,
          position,
          createdAt: stored.createdAt,
          updatedAt: stored.updatedAt,
          record: stored
        }
      );
      return { inserted: true, delivery: stored, body };
    });
  }

  async saveActivityWithDelivery(
    workspaceId,
    rawActivity = {},
    rawDelivery = {},
    rawBody = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const { delivery, body } = this.canonicalDeliveryParts(
      safeWorkspaceId,
      rawDelivery,
      rawBody
    );
    const activityId = String(rawActivity.id || '').trim();
    if (!activityId || delivery.activityId !== activityId) {
      throw stateError(
        'DELIVERY_ACTIVITY_MISMATCH',
        'Delivery must reference the Activity saved in the same transaction.',
        { activityId: activityId || null, deliveryActivityId: delivery.activityId },
        409
      );
    }
    return this.transaction(async (client) => {
      await this.lockRecordKind(client, safeWorkspaceId, 'activity');
      await this.lockRecordKind(client, safeWorkspaceId, DELIVERY_KIND);
      const currentActivity = await this.getRecordTx(
        client,
        safeWorkspaceId,
        'activity',
        activityId,
        { forUpdate: true }
      );
      const currentDelivery = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        delivery.id,
        { forUpdate: true }
      );
      const now = new Date().toISOString();
      const activity = {
        ...(currentActivity || {}),
        ...rawActivity,
        id: activityId,
        workspaceId: safeWorkspaceId,
        kind: 'activity',
        deliveryId: delivery.id,
        position: currentActivity?.position ?? Number(rawActivity.position || 0),
        createdAt: rawActivity.createdAt || currentActivity?.createdAt || now,
        updatedAt: rawActivity.updatedAt || now
      };
      assertRecordPayload(activity, {
        workspaceId: safeWorkspaceId,
        kind: 'activity',
        id: activityId
      });
      // Через канонический писатель: он же кладёт activity_payload в этой же
      // транзакции — прямой writePlainRecordTx оставлял Activity без payload,
      // и каждый последующий hydrate падал ACTIVITY_PAYLOAD_MISSING.
      await this.writeActivityRecordTx(
        client,
        safeWorkspaceId,
        {
          id: activity.id,
          position: Number(activity.position || 0),
          createdAt: activity.createdAt,
          updatedAt: activity.updatedAt,
          record: activity
        },
        'update'
      );
      await this.writeDeliveryBodyTx(client, safeWorkspaceId, body);
      const storedDelivery = deliveryRecord({
        ...(currentDelivery || {}),
        ...delivery,
        position: currentDelivery?.position ?? Number(delivery.position || activity.position || 0),
        createdAt: delivery.createdAt || currentDelivery?.createdAt || activity.createdAt,
        updatedAt: delivery.updatedAt || activity.updatedAt
      });
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        {
          id: storedDelivery.id,
          position: storedDelivery.position,
          createdAt: storedDelivery.createdAt,
          updatedAt: storedDelivery.updatedAt,
          record: storedDelivery
        },
        'update'
      );
      return { activity, delivery: storedDelivery, body };
    });
  }

  async getDelivery(workspaceId, deliveryId) {
    const record = await this.getRecord(workspaceId, DELIVERY_KIND, deliveryId);
    return record ? deliveryRecord(record) : null;
  }

  async getDeliveryByActivityId(workspaceId, activityId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeActivityId = String(activityId || '').trim();
    if (!safeActivityId) return null;
    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = $2
           AND data_json::jsonb ->> 'activityId' = $3
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, DELIVERY_KIND, safeActivityId]
      );
      return result.rows[0]
        ? deliveryRecord(recordFromRow(result.rows[0]))
        : null;
    });
  }

  async getDeliveryPayload(workspaceId, deliveryId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeDeliveryId = String(deliveryId || '').trim();
    if (!safeDeliveryId) return null;
    return this.withClient(async (client) => {
      const delivery = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        safeDeliveryId
      );
      if (!delivery) return null;
      const canonicalDelivery = deliveryRecord(delivery);
      const body = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_BODY_KIND,
        canonicalDelivery.bodyId
      );
      return {
        delivery: canonicalDelivery,
        body,
        payload: deliveryPayload(canonicalDelivery, body)
      };
    });
  }

  async listDeliveriesByStatus(workspaceId, sessionScopeKey, statuses = []) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeStatuses = (Array.isArray(statuses) ? statuses : [statuses])
      .map((value) => String(value || '').trim())
      .filter(Boolean);
    if (!safeScope) throw new Error('sessionScopeKey is required.');
    if (!safeStatuses.length) return [];
    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = $2
           AND data_json::jsonb ->> 'sessionScopeKey' = $3
           AND data_json::jsonb ->> 'status' = ANY($4::text[])
         ORDER BY position ASC, updated_at ASC, id ASC`,
        [safeWorkspaceId, DELIVERY_KIND, safeScope, safeStatuses]
      );
      return result.rows.map((row) => deliveryRecord(recordFromRow(row)));
    });
  }

  async updateDelivery(
    workspaceId,
    deliveryId,
    expectedStatus,
    rawDelivery = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeDeliveryId = String(deliveryId || '').trim();
    const safeExpectedStatus = String(expectedStatus || '').trim();
    if (!safeDeliveryId) throw new Error('deliveryId is required.');
    return this.transaction(async (client) => {
      const current = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        safeDeliveryId,
        { forUpdate: true }
      );
      if (!current || (safeExpectedStatus && current.status !== safeExpectedStatus)) {
        return null;
      }
      const next = deliveryRecord({
        ...current,
        ...rawDelivery,
        id: safeDeliveryId,
        workspaceId: safeWorkspaceId,
        position: current.position,
        createdAt: current.createdAt
      });
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        {
          id: next.id,
          position: next.position,
          createdAt: next.createdAt,
          updatedAt: next.updatedAt,
          record: next
        },
        'update'
      );
      return next;
    });
  }

  async claimNextDelivery(
    workspaceId,
    sessionScopeKey,
    { claimedBy = 'unknown', leaseMs = 120000, nowMs = Date.now() } = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeClaimedBy = String(claimedBy || 'unknown').trim().slice(0, 200);
    const safeNowMs = Number(nowMs) || Date.now();
    const safeLeaseMs = Math.max(1000, Number(leaseMs) || 120000);
    if (!safeScope) throw new Error('sessionScopeKey is required.');
    return this.transaction(async (client) => {
      const candidate = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = $2
           AND data_json::jsonb ->> 'sessionScopeKey' = $3
           AND (
             (
               data_json::jsonb ->> 'status' = 'pending'
               AND CASE
                 WHEN jsonb_typeof(data_json::jsonb -> 'retryAtMs') = 'number'
                 THEN (data_json::jsonb ->> 'retryAtMs')::numeric <= $4::numeric
                 ELSE true
               END
             )
             OR (
               data_json::jsonb ->> 'status' = 'blocked'
               AND data_json::jsonb ->> 'retryRequested' = 'true'
             )
           )
         ORDER BY
           CASE WHEN data_json::jsonb ->> 'activityType' = 'thread-message' THEN 0 ELSE 1 END,
           CASE
             WHEN jsonb_typeof(data_json::jsonb -> 'priority') = 'number'
             THEN (data_json::jsonb ->> 'priority')::numeric
             ELSE 100
           END ASC,
           position ASC,
           updated_at ASC,
           id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        [safeWorkspaceId, DELIVERY_KIND, safeScope, safeNowMs]
      );
      if (!candidate.rows[0]) return null;
      const current = deliveryRecord(recordFromRow(candidate.rows[0]));
      const next = deliveryWithStatus(current, 'sending', {
        claimedBy: safeClaimedBy,
        claimedAt: new Date(safeNowMs).toISOString(),
        claimUntilMs: safeNowMs + safeLeaseMs,
        retryingBlocked: current.status === 'blocked',
        nowMs: safeNowMs
      });
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        {
          id: next.id,
          position: next.position,
          createdAt: next.createdAt,
          updatedAt: next.updatedAt,
          record: next
        },
        'update'
      );
      const body = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_BODY_KIND,
        next.bodyId
      );
      return {
        delivery: next,
        body,
        payload: deliveryPayload(next, body)
      };
    });
  }

  async recoverExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeNowMs = Number(nowMs) || Date.now();
    return this.transaction(async (client) => {
      const expired = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = $2
           AND data_json::jsonb ->> 'status' = 'sending'
           AND CASE
             WHEN jsonb_typeof(data_json::jsonb -> 'claimUntilMs') = 'number'
             THEN (data_json::jsonb ->> 'claimUntilMs')::numeric <= $3::numeric
             ELSE true
           END
         ORDER BY updated_at ASC, id ASC
         FOR UPDATE SKIP LOCKED`,
        [safeWorkspaceId, DELIVERY_KIND, safeNowMs]
      );
      const recovered = [];
      for (const row of expired.rows) {
        const current = deliveryRecord(recordFromRow(row));
        const next = deliveryWithStatus(current, 'pending', {
          nowMs: safeNowMs,
          retryCode: 'DELIVERY_CLAIM_EXPIRED'
        });
        await this.writePlainRecordTx(
          client,
          safeWorkspaceId,
          DELIVERY_KIND,
          {
            id: next.id,
            position: next.position,
            createdAt: next.createdAt,
            updatedAt: next.updatedAt,
            record: next
          },
          'update'
        );
        recovered.push(next);
      }
      return recovered;
    });
  }

  async listThreads(workspaceId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('threads')}
         WHERE workspace_id = $1
         ORDER BY updated_at DESC, id DESC`,
        [safeWorkspaceId]
      );
      return result.rows.map(threadFromRow);
    });
  }

  async getThreadTx(
    client,
    workspaceId,
    threadId,
    { forUpdate = false } = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanThreadId(threadId, 'threadId');
    const result = await client.query(
      `SELECT * FROM ${this.table('threads')}
       WHERE workspace_id = $1 AND id = $2
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [safeWorkspaceId, safeThreadId]
    );
    return threadFromRow(result.rows[0] || null);
  }

  async getThread(workspaceId, threadId) {
    return this.withClient(
      (client) => this.getThreadTx(client, workspaceId, threadId)
    );
  }

  async listThreadMessages(workspaceId, threadId = null) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = String(threadId || '').trim();
    return this.withClient(async (client) => {
      const result = safeThreadId
        ? await client.query(
            `SELECT * FROM ${this.table('thread_messages')}
             WHERE workspace_id = $1 AND thread_id = $2
             ORDER BY created_at ASC, id ASC`,
            [safeWorkspaceId, safeThreadId]
          )
        : await client.query(
            `SELECT * FROM ${this.table('thread_messages')}
             WHERE workspace_id = $1
             ORDER BY created_at ASC, id ASC`,
            [safeWorkspaceId]
          );
      return result.rows.map(threadMessageFromRow);
    });
  }

  async getThreadMessageTx(
    client,
    workspaceId,
    messageId,
    { forUpdate = false } = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const result = await client.query(
      `SELECT * FROM ${this.table('thread_messages')}
       WHERE workspace_id = $1 AND id = $2
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [safeWorkspaceId, safeMessageId]
    );
    return threadMessageFromRow(result.rows[0] || null);
  }

  async getThreadMessage(workspaceId, messageId) {
    return this.withClient(
      (client) => this.getThreadMessageTx(client, workspaceId, messageId)
    );
  }

  async insertThreadTx(client, thread = {}) {
    await client.query(
      `INSERT INTO ${this.table('threads')} (
         workspace_id, id, title, context_kind, context_id,
         created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        cleanWorkspaceId(thread.workspaceId),
        cleanThreadId(thread.id, 'threadId'),
        String(thread.title || '').trim(),
        thread.contextRef?.kind || null,
        thread.contextRef?.id || null,
        thread.createdAt,
        thread.updatedAt
      ]
    );
  }

  async insertThreadMessageTx(client, message = {}) {
    await client.query(
      `INSERT INTO ${this.table('thread_messages')} (
         workspace_id, id, thread_id, parent_message_id, role,
         provider_id, session_key, state, text, attachments_json,
         delivered_at, answered_at, canceled_at, read_at,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14, $15, $16
       )`,
      [
        cleanWorkspaceId(message.workspaceId),
        cleanThreadId(message.id, 'messageId'),
        cleanThreadId(message.threadId, 'threadId'),
        message.parentMessageId || null,
        message.role,
        cleanThreadId(message.providerId, 'message.providerId'),
        cleanThreadId(message.sessionKey, 'message.sessionKey'),
        message.role === 'user' ? message.state : null,
        String(message.text || ''),
        JSON.stringify(Array.isArray(message.attachments) ? message.attachments : []),
        message.role === 'user' ? message.deliveredAt || null : null,
        message.role === 'user' ? message.answeredAt || null : null,
        message.role === 'user' ? message.canceledAt || null : null,
        message.role === 'agent' ? message.readAt || null : null,
        message.createdAt,
        message.updatedAt
      ]
    );
  }

  validateThreadCreate(thread = {}, message = {}) {
    const workspaceId = cleanWorkspaceId(thread.workspaceId);
    const threadId = cleanThreadId(thread.id, 'threadId');
    if (message.workspaceId !== workspaceId || message.threadId !== threadId) {
      throw stateError(
        'THREAD_CREATE_RELATION_INVALID',
        'Initial Thread message must belong to the new Thread and workspace.',
        { threadId, messageId: message.id || null },
        400
      );
    }
    if (
      message.role !== 'user' ||
      message.state !== 'queued' ||
      message.parentMessageId
    ) {
      throw stateError(
        'THREAD_CREATE_MESSAGE_INVALID',
        'A new Thread must start with one queued root user message.',
        { threadId, messageId: message.id || null },
        400
      );
    }
    return workspaceId;
  }

  async createThread(thread = {}, message = {}) {
    const workspaceId = this.validateThreadCreate(thread, message);
    try {
      return await this.transaction(async (client) => {
        await this.insertThreadTx(client, thread);
        await this.insertThreadMessageTx(client, message);
        return {
          thread: await this.getThreadTx(client, workspaceId, thread.id),
          message: await this.getThreadMessageTx(client, workspaceId, message.id)
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_ALREADY_EXISTS',
          'Thread or initial message already exists.',
          { threadId: thread.id || null, messageId: message.id || null }
        );
      }
      throw error;
    }
  }

  async appendThreadUserMessage(thread = {}, message = {}) {
    const workspaceId = cleanWorkspaceId(thread.workspaceId);
    const threadId = cleanThreadId(thread.id, 'threadId');
    if (message.workspaceId !== workspaceId || message.threadId !== threadId) {
      throw stateError(
        'THREAD_MESSAGE_RELATION_INVALID',
        'Thread message must belong to the target Thread and workspace.',
        { threadId, messageId: message.id || null },
        400
      );
    }
    if (message.role !== 'user' || message.state !== 'queued') {
      throw stateError(
        'THREAD_USER_MESSAGE_INVALID',
        'A user Thread turn must start in queued state.',
        { threadId, messageId: message.id || null },
        400
      );
    }

    try {
      return await this.transaction(async (client) => {
        const storedThread = await this.getThreadTx(
          client,
          workspaceId,
          threadId,
          { forUpdate: true }
        );
        if (!storedThread) {
          throw stateError(
            'THREAD_NOT_FOUND',
            'Thread was not found.',
            { threadId },
            404
          );
        }

        const pending = await client.query(
          `SELECT id, state FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND role = 'user' AND state IN ('queued', 'delivered')
           LIMIT 1
           FOR UPDATE`,
          [workspaceId, threadId]
        );
        if (pending.rows[0]) {
          throw stateError(
            'THREAD_PENDING_MESSAGE_EXISTS',
            'Thread already has a user message waiting for an answer.',
            {
              threadId,
              messageId: pending.rows[0].id,
              state: pending.rows[0].state
            }
          );
        }

        const latest = await client.query(
          `SELECT * FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND NOT (role = 'user' AND state = 'canceled')
           ORDER BY created_at DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
          [workspaceId, threadId]
        );
        const latestMessage = threadMessageFromRow(latest.rows[0] || null);
        if (!latestMessage || latestMessage.role !== 'agent') {
          throw stateError(
            'THREAD_SEQUENCE_INVALID',
            'Thread can continue only after the agent has answered.',
            { threadId, latestMessageId: latestMessage?.id || null }
          );
        }
        if (message.parentMessageId !== latestMessage.id) {
          throw stateError(
            'THREAD_PARENT_MISMATCH',
            'New user message must continue from the latest agent reply.',
            {
              threadId,
              expectedParentMessageId: latestMessage.id,
              parentMessageId: message.parentMessageId || null
            },
            400
          );
        }

        await this.insertThreadMessageTx(client, message);
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [message.updatedAt, workspaceId, threadId]
        );
        return {
          thread: await this.getThreadTx(client, workspaceId, threadId),
          message: await this.getThreadMessageTx(client, workspaceId, message.id)
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_PENDING_MESSAGE_EXISTS',
          'Thread already has a user message waiting for an answer.',
          { threadId }
        );
      }
      throw error;
    }
  }

  async setThreadContextRef(
    workspaceId,
    threadId,
    contextRef = {},
    updatedAt = null
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanThreadId(threadId, 'threadId');
    const kind = cleanThreadId(contextRef.kind, 'contextRef.kind');
    const id = cleanThreadId(contextRef.id, 'contextRef.id');
    const at = String(updatedAt || new Date().toISOString());

    return this.transaction(async (client) => {
      const current = await this.getThreadTx(
        client,
        safeWorkspaceId,
        safeThreadId,
        { forUpdate: true }
      );
      if (!current) {
        throw stateError(
          'THREAD_NOT_FOUND',
          'Thread was not found.',
          { threadId: safeThreadId },
          404
        );
      }
      if (current.contextRef) {
        if (
          current.contextRef.kind === kind &&
          current.contextRef.id === id
        ) {
          return current;
        }
        throw stateError(
          'THREAD_CONTEXT_ALREADY_SET',
          'Thread already points at another durable context.',
          { threadId: safeThreadId, contextRef: current.contextRef }
        );
      }

      const result = await client.query(
        `UPDATE ${this.table('threads')}
         SET context_kind = $1, context_id = $2, updated_at = $3
         WHERE workspace_id = $4 AND id = $5
           AND context_kind IS NULL AND context_id IS NULL
         RETURNING *`,
        [kind, id, at, safeWorkspaceId, safeThreadId]
      );
      if (result.rowCount !== 1) {
        throw stateError(
          'THREAD_CONTEXT_CONFLICT',
          'Thread context changed concurrently.',
          { threadId: safeThreadId }
        );
      }
      return threadFromRow(result.rows[0]);
    });
  }

  async acceptThreadTask(workspaceId, threadId, taskInput = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanThreadId(threadId, 'threadId');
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

    return this.transaction(async (client) => {
      const current = await this.getThreadTx(
        client,
        safeWorkspaceId,
        safeThreadId,
        { forUpdate: true }
      );
      if (!current) {
        throw stateError(
          'THREAD_NOT_FOUND',
          'Thread was not found.',
          { threadId: safeThreadId },
          404
        );
      }

      let acceptedTaskId = explicitTaskId;
      let alreadyAccepted = false;
      if (current.contextRef) {
        if (
          current.contextRef.kind !== 'task' ||
          !current.contextRef.id
        ) {
          throw stateError(
            'THREAD_CONTEXT_ALREADY_SET',
            'Thread already points at another durable context.',
            { threadId: safeThreadId, contextRef: current.contextRef }
          );
        }
        acceptedTaskId = current.contextRef.id;
        alreadyAccepted = true;
      } else {
        await this.lockRecordKind(client, safeWorkspaceId, 'task');
        if (!acceptedTaskId) {
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [`itera:sequence:${safeWorkspaceId}:task_v2`]
          );
          const sequence = await client.query(
            `SELECT value::text AS value
             FROM ${this.table('sequences')}
             WHERE workspace_id = $1 AND name = 'task_v2'
             FOR UPDATE`,
            [safeWorkspaceId]
          );
          const ids = await client.query(
            `SELECT id FROM ${this.table('records')}
             WHERE workspace_id = $1 AND kind = 'task'`,
            [safeWorkspaceId]
          );
          const existingMaximum = ids.rows.reduce((maximum, row) => {
            const number = taskIdNumber(row.id, safeWorkspaceId);
            return number === null ? maximum : Math.max(maximum, number);
          }, 0);
          const nextNumber = Math.max(
            Number(sequence.rows[0]?.value || 0),
            existingMaximum
          ) + 1;
          await client.query(
            `INSERT INTO ${this.table('sequences')} (
               workspace_id, name, value
             ) VALUES ($1, 'task_v2', $2::bigint)
             ON CONFLICT (workspace_id, name) DO UPDATE SET
               value = EXCLUDED.value`,
            [safeWorkspaceId, nextNumber]
          );
          acceptedTaskId = taskId(safeWorkspaceId, nextNumber);
        }

        const duplicate = await this.getRecordTx(
          client,
          safeWorkspaceId,
          'task',
          acceptedTaskId,
          { forUpdate: true }
        );
        if (duplicate) {
          throw stateError(
            'THREAD_TASK_ID_CONFLICT',
            'Accepted Task id already exists.',
            { threadId: safeThreadId, taskId: acceptedTaskId }
          );
        }

        const maximum = await client.query(
          `SELECT COALESCE(MAX(position), -1)::text AS value
           FROM ${this.table('records')}
           WHERE workspace_id = $1 AND kind = 'task'`,
          [safeWorkspaceId]
        );
        const position = Number(maximum.rows[0]?.value ?? -1) + 1;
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
        await this.writeRecordTx(
          client,
          safeWorkspaceId,
          'task',
          {
            id: acceptedTaskId,
            position,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            record: task
          }
        );

        const linked = await client.query(
          `UPDATE ${this.table('threads')}
           SET context_kind = 'task', context_id = $1, updated_at = $2
           WHERE workspace_id = $3 AND id = $4
             AND context_kind IS NULL AND context_id IS NULL
           RETURNING *`,
          [acceptedTaskId, now, safeWorkspaceId, safeThreadId]
        );
        if (linked.rowCount !== 1) {
          throw stateError(
            'THREAD_CONTEXT_CONFLICT',
            'Thread context changed concurrently.',
            { threadId: safeThreadId }
          );
        }
      }

      const thread = await this.getThreadTx(
        client,
        safeWorkspaceId,
        safeThreadId
      );
      const task = await this.getRecordTx(
        client,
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
    });
  }

  async markThreadMessageDelivered(
    workspaceId,
    messageId,
    deliveredAt = null
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const at = String(deliveredAt || new Date().toISOString());

    return this.transaction(async (client) => {
      const current = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId,
        { forUpdate: true }
      );
      if (!current) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread message was not found.',
          { messageId: safeMessageId },
          404
        );
      }
      if (current.role !== 'user' || current.state !== 'queued') {
        throw stateError(
          'THREAD_MESSAGE_NOT_QUEUED',
          'Only a queued user Thread message can be marked delivered.',
          {
            messageId: safeMessageId,
            role: current.role,
            state: current.state
          }
        );
      }

      await client.query(
        `UPDATE ${this.table('thread_messages')}
         SET state = 'delivered', delivered_at = $1, updated_at = $1
         WHERE workspace_id = $2 AND id = $3`,
        [at, safeWorkspaceId, safeMessageId]
      );
      await client.query(
        `UPDATE ${this.table('threads')}
         SET updated_at = $1
         WHERE workspace_id = $2 AND id = $3`,
        [at, safeWorkspaceId, current.threadId]
      );
      return this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId
      );
    });
  }

  async cancelThreadMessage(workspaceId, messageId, canceledAt = null) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const at = String(canceledAt || new Date().toISOString());

    return this.transaction(async (client) => {
      const before = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId,
        { forUpdate: true }
      );
      if (!before) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread message was not found.',
          { messageId: safeMessageId },
          404
        );
      }
      if (before.role !== 'user' || before.state !== 'queued') {
        throw stateError(
          'THREAD_MESSAGE_NOT_CANCELABLE',
          'Thread delivery can be canceled only while the user message is queued.',
          {
            messageId: safeMessageId,
            role: before.role,
            state: before.state
          }
        );
      }

      await client.query(
        `UPDATE ${this.table('thread_messages')}
         SET state = 'canceled', canceled_at = $1, updated_at = $1
         WHERE workspace_id = $2 AND id = $3`,
        [at, safeWorkspaceId, safeMessageId]
      );
      const active = await client.query(
        `SELECT COUNT(*)::text AS count
         FROM ${this.table('thread_messages')}
         WHERE workspace_id = $1 AND thread_id = $2
           AND NOT (role = 'user' AND state = 'canceled')`,
        [safeWorkspaceId, before.threadId]
      );
      const threadDeleted = Number(active.rows[0]?.count || 0) === 0;
      if (threadDeleted) {
        await client.query(
          `DELETE FROM ${this.table('threads')}
           WHERE workspace_id = $1 AND id = $2`,
          [safeWorkspaceId, before.threadId]
        );
      } else {
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, before.threadId]
        );
      }
      return {
        threadId: before.threadId,
        threadDeleted,
        message: {
          ...before,
          state: 'canceled',
          canceledAt: at,
          updatedAt: at
        }
      };
    });
  }

  async replyToThreadMessage(
    workspaceId,
    threadId,
    targetMessageId,
    reply = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanThreadId(threadId, 'threadId');
    const safeTargetId = cleanThreadId(
      targetMessageId,
      'replyToMessageId'
    );
    const at = String(reply.createdAt || new Date().toISOString());

    try {
      return await this.transaction(async (client) => {
        const target = await this.getThreadMessageTx(
          client,
          safeWorkspaceId,
          safeTargetId,
          { forUpdate: true }
        );
        if (!target || target.threadId !== safeThreadId) {
          throw stateError(
            'THREAD_REPLY_TARGET_NOT_FOUND',
            'Thread reply target was not found.',
            {
              threadId: safeThreadId,
              replyToMessageId: safeTargetId
            },
            404
          );
        }
        if (target.role !== 'user' || target.state !== 'delivered') {
          throw stateError(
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

        const latest = await client.query(
          `SELECT id FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND NOT (role = 'user' AND state = 'canceled')
           ORDER BY created_at DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
          [safeWorkspaceId, safeThreadId]
        );
        if (latest.rows[0]?.id !== safeTargetId) {
          throw stateError(
            'THREAD_REPLY_TARGET_NOT_LATEST',
            'Agent reply must target the latest pending user message in this linear Thread.',
            {
              threadId: safeThreadId,
              replyToMessageId: safeTargetId,
              latestMessageId: latest.rows[0]?.id || null
            }
          );
        }

        await client.query(
          `UPDATE ${this.table('thread_messages')}
           SET state = 'answered', answered_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, safeTargetId]
        );
        await this.insertThreadMessageTx(client, reply);
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, safeThreadId]
        );
        return {
          thread: await this.getThreadTx(
            client,
            safeWorkspaceId,
            safeThreadId
          ),
          target: await this.getThreadMessageTx(
            client,
            safeWorkspaceId,
            safeTargetId
          ),
          reply: await this.getThreadMessageTx(
            client,
            safeWorkspaceId,
            reply.id
          )
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_MESSAGE_ALREADY_ANSWERED',
          'Thread user message already has an agent reply.',
          {
            threadId: safeThreadId,
            replyToMessageId: safeTargetId
          }
        );
      }
      throw error;
    }
  }

  async markThreadMessageRead(
    workspaceId,
    messageId,
    readAt = null
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const at = String(readAt || new Date().toISOString());

    return this.transaction(async (client) => {
      const current = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId,
        { forUpdate: true }
      );
      if (!current) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread message was not found.',
          { messageId: safeMessageId },
          404
        );
      }
      if (current.role !== 'agent') {
        throw stateError(
          'THREAD_MESSAGE_NOT_AGENT',
          'Only an agent Thread message can be marked read.',
          { messageId: safeMessageId, role: current.role },
          400
        );
      }
      if (!current.readAt) {
        await client.query(
          `UPDATE ${this.table('thread_messages')}
           SET read_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND id = $3 AND read_at IS NULL`,
          [at, safeWorkspaceId, safeMessageId]
        );
      }
      return this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId
      );
    });
  }

  async listActivityRecordsForSession(
    workspaceId,
    sessionScopeKey,
    providerId,
    sessionKey
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeProviderId = String(providerId || '').trim();
    const safeSessionKey = String(sessionKey || '').trim();
    if (!safeScope) throw new Error('sessionScopeKey is required.');

    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND (
             data_json::jsonb ->> 'sessionScopeKey' = $2
             OR (
               data_json::jsonb ->> 'providerId' = $3
               AND data_json::jsonb ->> 'sessionKey' = $4
             )
           )
         ORDER BY updated_at ASC, id ASC`,
        [safeWorkspaceId, safeScope, safeProviderId, safeSessionKey]
      );
      return this.hydrateActivityRecordsTx(
        client,
        safeWorkspaceId,
        result.rows.map(recordFromRow)
      );
    });
  }

  async getActivityRecordByCommandId(
    workspaceId,
    sessionScopeKey,
    commandId
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeCommandId = String(commandId || '').trim();
    if (!safeScope || !safeCommandId) return null;

    return this.withClient(async (client) => {
      const direct = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND id = ANY($2::text[])
         ORDER BY CASE id WHEN $3 THEN 0 ELSE 1 END
         LIMIT 1`,
        [
          safeWorkspaceId,
          [safeCommandId, `activity:${safeScope}:v2-command:${safeCommandId}`],
          safeCommandId
        ]
      );
      if (direct.rows[0]) {
        return this.hydrateActivityRecordTx(
          client,
          safeWorkspaceId,
          recordFromRow(direct.rows[0])
        );
      }

      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'commandId' = $3
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, safeScope, safeCommandId]
      );
      return this.hydrateActivityRecordTx(
        client,
        safeWorkspaceId,
        recordFromRow(result.rows[0] || null)
      );
    });
  }

  async getActivityRecordByIdentity(
    workspaceId,
    sessionScopeKey,
    activityId
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeActivityId = String(activityId || '').trim();
    if (!safeScope || !safeActivityId) return null;

    return this.withClient(async (client) => {
      const direct = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND id = ANY($2::text[])
         ORDER BY CASE id WHEN $3 THEN 0 ELSE 1 END
         LIMIT 1`,
        [
          safeWorkspaceId,
          [safeActivityId, `activity:${safeScope}:${safeActivityId}`],
          safeActivityId
        ]
      );
      if (direct.rows[0]) {
        return this.hydrateActivityRecordTx(
          client,
          safeWorkspaceId,
          recordFromRow(direct.rows[0])
        );
      }

      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'activityId' = $3
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, safeScope, safeActivityId]
      );
      return this.hydrateActivityRecordTx(
        client,
        safeWorkspaceId,
        recordFromRow(result.rows[0] || null)
      );
    });
  }

  async getThreadActivityRecord(workspaceId, threadId, messageId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = String(threadId || '').trim();
    const safeMessageId = String(messageId || '').trim();
    if (!safeThreadId || !safeMessageId) return null;

    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'activityType' = 'thread-message'
           AND data_json::jsonb #>> '{source,threadId}' = $2
           AND data_json::jsonb #>> '{source,threadMessageId}' = $3
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, safeThreadId, safeMessageId]
      );
      return this.hydrateActivityRecordTx(
        client,
        safeWorkspaceId,
        recordFromRow(result.rows[0] || null)
      );
    });
  }

  async listQueuedV2CommandRecords(
    workspaceId,
    sessionScopeKey,
    limit = 20
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
    if (!safeScope) throw new Error('sessionScopeKey is required.');

    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'activityType' = 'v2-command'
           AND data_json::jsonb ->> 'executionStatus' = 'queued'
         ORDER BY updated_at ASC, id ASC
         LIMIT $3`,
        [safeWorkspaceId, safeScope, safeLimit]
      );
      return this.hydrateActivityRecordsTx(
        client,
        safeWorkspaceId,
        result.rows.map(recordFromRow)
      );
    });
  }

  async listProjectIdleReminderIds(workspaceId, sessionScopeKey) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    if (!safeScope) throw new Error('sessionScopeKey is required.');

    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT id FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'activityType' = 'project-idle-reminder'`,
        [safeWorkspaceId, safeScope]
      );
      return result.rows.map((row) => String(row.id || '')).filter(Boolean);
    });
  }

  async listUnfinishedV2CommandRecords(workspaceId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    return this.withClient(async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'activityType' = 'v2-command'
           AND data_json::jsonb ->> 'executionStatus' IN ('queued', 'running')
         ORDER BY updated_at ASC, id ASC`,
        [safeWorkspaceId]
      );
      return this.hydrateActivityRecordsTx(
        client,
        safeWorkspaceId,
        result.rows.map(recordFromRow)
      );
    });
  }

  async activityClaimSummary(workspaceId, sessionScopeKey) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScope = String(sessionScopeKey || '').trim();
    if (!safeScope) throw new Error('sessionScopeKey is required.');

    return this.withClient(async (client) => {
      const latestActivity = await client.query(
        `SELECT updated_at FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND COALESCE(data_json::jsonb ->> 'activityType', '') <> 'project-idle-reminder'
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, safeScope]
      );
      const activeExecution = await client.query(
        `SELECT COUNT(*)::text AS count FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'activityType' = 'v2-command'
           AND data_json::jsonb ->> 'executionStatus' IN ('queued', 'running')`,
        [safeWorkspaceId]
      );
      const activeCommands = await client.query(
        `SELECT
           data_json::jsonb ->> 'commandId' AS command_id,
           data_json::jsonb ->> 'executionStatus' AS execution_status
         FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'activityType' = 'v2-command'
           AND data_json::jsonb ->> 'executionStatus' IN ('queued', 'running')
         ORDER BY updated_at ASC, id ASC
         LIMIT 20`,
        [safeWorkspaceId]
      );
      const previousClaims = await client.query(
        `SELECT COUNT(*)::text AS count
         FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'delivery'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'status' IN ('sending', 'sent', 'confirmed', 'failed')`,
        [safeWorkspaceId, safeScope]
      );
      const latestProcessed = await client.query(
        `SELECT
           data_json::jsonb ->> 'commandId' AS command_id,
           data_json::jsonb ->> 'executionStatus' AS execution_status
         FROM ${this.table('records')}
         WHERE workspace_id = $1
           AND kind = 'activity'
           AND data_json::jsonb ->> 'sessionScopeKey' = $2
           AND data_json::jsonb ->> 'activityType' = 'v2-command'
           AND data_json::jsonb ->> 'executionStatus' IN ('done', 'failed')
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [safeWorkspaceId, safeScope]
      );

      const processed = latestProcessed.rows[0] || null;
      const lastProcessedCommandId = String(processed?.command_id || '').trim();
      return {
        latestActivityMs:
          Date.parse(String(latestActivity.rows[0]?.updated_at || '')) || 0,
        activeExecutionCount: Number(activeExecution.rows[0]?.count || 0),
        activeCommands: activeCommands.rows
          .map((record) => ({
            id: String(record?.command_id || '').trim(),
            status: String(record?.execution_status || '').trim() || null
          }))
          .filter((record) => record.id),
        previousClaims: Number(previousClaims.rows[0]?.count || 0),
        lastProcessedCommand: lastProcessedCommandId
          ? {
              id: lastProcessedCommandId,
              status: String(processed?.execution_status || '').trim() || null
            }
          : null
      };
    });
  }

  async activityRecordTx(
    client,
    workspaceId,
    activityId,
    { forUpdate = false } = {}
  ) {
    const result = await client.query(
      `SELECT * FROM ${this.table('records')}
       WHERE workspace_id = $1
         AND kind = 'activity'
         AND id = $2
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [workspaceId, activityId]
    );
    return recordFromRow(result.rows[0] || null);
  }

  async insertActivityTx(client, workspaceId, activity = {}) {
    const id = cleanThreadId(activity.id, 'activityId');
    await this.lockRecordKind(client, workspaceId, 'activity');
    const maximum = await client.query(
      `SELECT COALESCE(MAX(position), 0)::text AS value
       FROM ${this.table('records')}
       WHERE workspace_id = $1 AND kind = 'activity'`,
      [workspaceId]
    );
    const position = Number.isFinite(Number(activity.position))
      ? Number(activity.position)
      : Number(maximum.rows[0]?.value || 0) + 1;
    const now = new Date().toISOString();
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
    assertRecordPayload(record, { workspaceId, kind: 'activity', id });
    await this.writeRecordTx(
      client,
      workspaceId,
      'activity',
      { id, position, createdAt, updatedAt, record }
    );
    return this.hydrateActivityRecordTx(
      client,
      workspaceId,
      await this.getRecordTx(client, workspaceId, 'activity', id)
    );
  }


  async insertActivityWithDeliveryTx(client, workspaceId, rawActivity = {}, rawDelivery = {}, rawBody = {}) {
    const { delivery, body } = this.canonicalDeliveryParts(workspaceId, rawDelivery, rawBody);
    const activityId = String(rawActivity.id || '').trim();
    if (!activityId || delivery.activityId !== activityId) {
      throw stateError(
        'DELIVERY_ACTIVITY_MISMATCH',
        'Delivery must reference the Activity saved in the same transaction.',
        { activityId: activityId || null, deliveryActivityId: delivery.activityId },
        409
      );
    }
    const storedActivity = await this.insertActivityTx(
      client,
      workspaceId,
      { ...rawActivity, deliveryId: delivery.id }
    );
    await this.writeDeliveryBodyTx(client, workspaceId, body);
    const storedDelivery = deliveryRecord({
      ...delivery,
      position: Number(delivery.position || storedActivity.position || 0),
      createdAt: delivery.createdAt || storedActivity.createdAt,
      updatedAt: delivery.updatedAt || storedActivity.updatedAt
    });
    await this.writePlainRecordTx(
      client,
      workspaceId,
      DELIVERY_KIND,
      {
        id: storedDelivery.id,
        position: storedDelivery.position,
        createdAt: storedDelivery.createdAt,
        updatedAt: storedDelivery.updatedAt,
        record: storedDelivery
      },
      'error'
    );
    return { activity: storedActivity, delivery: storedDelivery, body };
  }

  async createThreadWithActivity(thread = {}, message = {}, activity = {}, delivery = {}, body = {}) {
    const workspaceId = this.validateThreadCreate(thread, message);
    try {
      return await this.transaction(async (client) => {
        await this.insertThreadTx(client, thread);
        await this.insertThreadMessageTx(client, message);
        const stored = await this.insertActivityWithDeliveryTx(
          client,
          workspaceId,
          activity,
          delivery,
          body
        );
        return {
          thread: await this.getThreadTx(client, workspaceId, thread.id),
          message: await this.getThreadMessageTx(client, workspaceId, message.id),
          ...stored
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_CREATE_CONFLICT',
          'Thread, message, or Activity already exists.',
          {
            threadId: thread.id || null,
            messageId: message.id || null,
            activityId: activity.id || null
          }
        );
      }
      throw error;
    }
  }

  async appendThreadUserMessageWithActivity(
    thread = {},
    message = {},
    activity = {},
    delivery = {},
    body = {}
  ) {
    const workspaceId = cleanWorkspaceId(thread.workspaceId);
    const threadId = cleanThreadId(thread.id, 'threadId');
    if (message.workspaceId !== workspaceId || message.threadId !== threadId) {
      throw stateError(
        'THREAD_MESSAGE_RELATION_INVALID',
        'Thread message must belong to the target Thread and workspace.',
        { threadId, messageId: message.id || null },
        400
      );
    }
    if (message.role !== 'user' || message.state !== 'queued') {
      throw stateError(
        'THREAD_USER_MESSAGE_INVALID',
        'A user Thread turn must start in queued state.',
        { threadId, messageId: message.id || null },
        400
      );
    }

    try {
      return await this.transaction(async (client) => {
        const storedThread = await this.getThreadTx(
          client,
          workspaceId,
          threadId,
          { forUpdate: true }
        );
        if (!storedThread) {
          throw stateError(
            'THREAD_NOT_FOUND',
            'Thread was not found.',
            { threadId },
            404
          );
        }
        const pending = await client.query(
          `SELECT id, state FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND role = 'user' AND state IN ('queued', 'delivered')
           LIMIT 1 FOR UPDATE`,
          [workspaceId, threadId]
        );
        if (pending.rows[0]) {
          throw stateError(
            'THREAD_PENDING_MESSAGE_EXISTS',
            'Thread already has a user message waiting for an answer.',
            {
              threadId,
              messageId: pending.rows[0].id,
              state: pending.rows[0].state
            }
          );
        }
        const latest = await client.query(
          `SELECT id, role FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND NOT (role = 'user' AND state = 'canceled')
           ORDER BY created_at DESC, id DESC
           LIMIT 1 FOR UPDATE`,
          [workspaceId, threadId]
        );
        if (
          !latest.rows[0] ||
          latest.rows[0].role !== 'agent' ||
          message.parentMessageId !== latest.rows[0].id
        ) {
          throw stateError(
            'THREAD_SEQUENCE_INVALID',
            'New user message must continue from the latest agent reply.',
            {
              threadId,
              expectedParentMessageId: latest.rows[0]?.id || null,
              parentMessageId: message.parentMessageId || null
            }
          );
        }

        await this.insertThreadMessageTx(client, message);
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [message.updatedAt, workspaceId, threadId]
        );
        const stored = await this.insertActivityWithDeliveryTx(
          client,
          workspaceId,
          activity,
          delivery,
          body
        );
        return {
          thread: await this.getThreadTx(client, workspaceId, threadId),
          message: await this.getThreadMessageTx(client, workspaceId, message.id),
          ...stored
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_CREATE_CONFLICT',
          'Thread message or Activity already exists.',
          {
            threadId,
            messageId: message.id || null,
            activityId: activity.id || null
          }
        );
      }
      throw error;
    }
  }


  async confirmCanonicalThreadDelivery(
    workspaceId,
    messageId,
    deliveryId,
    expectedStatus,
    delivery = {},
    deliveredAt = null
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const safeDeliveryId = String(deliveryId || '').trim();
    const safeExpectedStatus = String(expectedStatus || '').trim();
    const at = String(deliveredAt || new Date().toISOString());
    if (!safeDeliveryId) {
      throw stateError(
        'THREAD_DELIVERY_ID_REQUIRED',
        'Canonical thread Delivery id is required.',
        {},
        400
      );
    }

    return this.transaction(async (client) => {
      const message = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId,
        { forUpdate: true }
      );
      if (!message) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread message was not found.',
          { messageId: safeMessageId },
          404
        );
      }
      if (
        message.role !== 'user' ||
        !['queued', 'delivered', 'answered'].includes(message.state)
      ) {
        throw stateError(
          'THREAD_MESSAGE_DELIVERY_CONFLICT',
          'Thread message cannot be confirmed in its current state.',
          {
            messageId: safeMessageId,
            role: message.role,
            state: message.state
          }
        );
      }

      const stored = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        safeDeliveryId,
        { forUpdate: true }
      );
      if (!stored) {
        throw stateError(
          'THREAD_DELIVERY_NOT_FOUND',
          'Canonical thread Delivery was not found.',
          { deliveryId: safeDeliveryId },
          404
        );
      }
      const current = deliveryRecord(stored);
      if (safeExpectedStatus && current.status !== safeExpectedStatus) {
        throw stateError(
          'THREAD_DELIVERY_STATUS_CONFLICT',
          'Canonical thread Delivery status changed before confirmation.',
          {
            deliveryId: safeDeliveryId,
            expectedStatus: safeExpectedStatus,
            actualStatus: current.status
          }
        );
      }

      const next = deliveryRecord({
        ...current,
        ...delivery,
        id: safeDeliveryId,
        workspaceId: safeWorkspaceId,
        position: current.position,
        createdAt: current.createdAt
      });
      await this.writePlainRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        {
          id: next.id,
          position: next.position,
          createdAt: next.createdAt,
          updatedAt: next.updatedAt,
          record: next
        },
        'update'
      );

      if (message.state === 'queued') {
        await client.query(
          `UPDATE ${this.table('thread_messages')}
           SET state = 'delivered', delivered_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, safeMessageId]
        );
      }
      return {
        delivery: next,
        message: await this.getThreadMessageTx(
          client,
          safeWorkspaceId,
          safeMessageId
        )
      };
    });
  }


  async cancelThreadDelivery(workspaceId, messageId, activityId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeMessageId = cleanThreadId(messageId, 'messageId');
    const safeActivityId = cleanThreadId(activityId, 'activityId');

    return this.transaction(async (client) => {
      const message = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeMessageId,
        { forUpdate: true }
      );
      if (!message) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread message was not found.',
          { messageId: safeMessageId },
          404
        );
      }
      if (message.role !== 'user' || message.state !== 'queued') {
        throw stateError(
          'THREAD_MESSAGE_NOT_CANCELABLE',
          'Thread delivery can be canceled only while the user message is queued.',
          {
            messageId: safeMessageId,
            role: message.role,
            state: message.state
          }
        );
      }

      const activity = await this.activityRecordTx(
        client,
        safeWorkspaceId,
        safeActivityId,
        { forUpdate: true }
      );
      if (!activity) {
        throw stateError(
          'THREAD_DELIVERY_ALREADY_STARTED',
          'Thread delivery has already been claimed and can no longer be canceled.',
          { activityId: safeActivityId, deliveryStatus: null }
        );
      }
      const canonicalDeliveryId = deliveryIdForActivity(safeActivityId);
      const storedDelivery = await this.getRecordTx(
        client,
        safeWorkspaceId,
        DELIVERY_KIND,
        canonicalDeliveryId,
        { forUpdate: true }
      );
      if (!storedDelivery || storedDelivery.status !== 'pending') {
        throw stateError(
          'THREAD_DELIVERY_ALREADY_STARTED',
          'Thread delivery has already been claimed and can no longer be canceled.',
          {
            activityId: safeActivityId,
            deliveryId: canonicalDeliveryId,
            deliveryStatus: storedDelivery?.status || null
          }
        );
      }

      await client.query(
        `DELETE FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = $2 AND id = $3`,
        [safeWorkspaceId, DELIVERY_KIND, canonicalDeliveryId]
      );
      await client.query(
        `DELETE FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = $2 AND id = $3`,
        [safeWorkspaceId, ACTIVITY_PAYLOAD_KIND, activity.activityPayloadId]
      );
      await client.query(
        `DELETE FROM ${this.table('records')}
         WHERE workspace_id = $1 AND kind = 'activity' AND id = $2`,
        [safeWorkspaceId, safeActivityId]
      );
      await client.query(
        `DELETE FROM ${this.table('thread_messages')}
         WHERE workspace_id = $1 AND id = $2`,
        [safeWorkspaceId, safeMessageId]
      );
      const remaining = await client.query(
        `SELECT COUNT(*)::text AS count
         FROM ${this.table('thread_messages')}
         WHERE workspace_id = $1 AND thread_id = $2`,
        [safeWorkspaceId, message.threadId]
      );
      const threadDeleted = Number(remaining.rows[0]?.count || 0) === 0;
      if (threadDeleted) {
        await client.query(
          `DELETE FROM ${this.table('threads')}
           WHERE workspace_id = $1 AND id = $2`,
          [safeWorkspaceId, message.threadId]
        );
      } else {
        const latest = await client.query(
          `SELECT updated_at FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [safeWorkspaceId, message.threadId]
        );
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [
            latest.rows[0]?.updated_at || new Date().toISOString(),
            safeWorkspaceId,
            message.threadId
          ]
        );
      }
      return {
        activity,
        message,
        threadId: message.threadId,
        threadDeleted
      };
    });
  }

  async replyToThreadMessageWithActivity(
    workspaceId,
    threadId,
    targetMessageId,
    reply = {},
    activityId,
    activityPatch = {}
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = cleanThreadId(threadId, 'threadId');
    const safeTargetId = cleanThreadId(targetMessageId, 'replyToMessageId');
    const safeActivityId = cleanThreadId(activityId, 'activityId');
    const at = String(reply.createdAt || new Date().toISOString());

    try {
      return await this.transaction(async (client) => {
        const target = await this.getThreadMessageTx(
          client,
          safeWorkspaceId,
          safeTargetId,
          { forUpdate: true }
        );
        if (!target || target.threadId !== safeThreadId) {
          throw stateError(
            'THREAD_REPLY_TARGET_NOT_FOUND',
            'Thread reply target was not found.',
            {
              threadId: safeThreadId,
              replyToMessageId: safeTargetId
            },
            404
          );
        }
        if (target.role !== 'user' || target.state !== 'delivered') {
          throw stateError(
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

        const latest = await client.query(
          `SELECT id FROM ${this.table('thread_messages')}
           WHERE workspace_id = $1 AND thread_id = $2
             AND NOT (role = 'user' AND state = 'canceled')
           ORDER BY created_at DESC, id DESC
           LIMIT 1 FOR UPDATE`,
          [safeWorkspaceId, safeThreadId]
        );
        if (latest.rows[0]?.id !== safeTargetId) {
          throw stateError(
            'THREAD_REPLY_TARGET_NOT_LATEST',
            'Agent reply must target the latest pending user message in this linear Thread.',
            {
              threadId: safeThreadId,
              replyToMessageId: safeTargetId,
              latestMessageId: latest.rows[0]?.id || null
            }
          );
        }

        const currentActivity = await this.activityRecordTx(
          client,
          safeWorkspaceId,
          safeActivityId,
          { forUpdate: true }
        );
        if (!currentActivity) {
          throw stateError(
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
          throw stateError(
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

        await client.query(
          `UPDATE ${this.table('thread_messages')}
           SET state = 'answered', answered_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, safeTargetId]
        );
        await this.insertThreadMessageTx(client, reply);
        await client.query(
          `UPDATE ${this.table('threads')}
           SET updated_at = $1
           WHERE workspace_id = $2 AND id = $3`,
          [at, safeWorkspaceId, safeThreadId]
        );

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
        assertRecordPayload(activity, {
          workspaceId: safeWorkspaceId,
          kind: 'activity',
          id: safeActivityId
        });
        await this.writeActivityRecordTx(
          client,
          safeWorkspaceId,
          {
            id: safeActivityId,
            position: currentActivity.position,
            createdAt: currentActivity.createdAt,
            updatedAt: activity.updatedAt,
            record: activity
          },
          'update'
        );
        const storedActivity = await this.hydrateActivityRecordTx(
          client,
          safeWorkspaceId,
          await this.getRecordTx(client, safeWorkspaceId, 'activity', safeActivityId)
        );
        return {
          thread: await this.getThreadTx(
            client,
            safeWorkspaceId,
            safeThreadId
          ),
          target: await this.getThreadMessageTx(
            client,
            safeWorkspaceId,
            safeTargetId
          ),
          reply: await this.getThreadMessageTx(
            client,
            safeWorkspaceId,
            reply.id
          ),
          activity: storedActivity
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw stateError(
          'THREAD_MESSAGE_ALREADY_ANSWERED',
          'Thread user message already has an agent reply.',
          {
            threadId: safeThreadId,
            replyToMessageId: safeTargetId
          }
        );
      }
      throw error;
    }
  }

  async markThreadMessageReadWithActivity(
    workspaceId,
    replyMessageId,
    activityId,
    activityPatch = {},
    readAt = null
  ) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeReplyId = cleanThreadId(replyMessageId, 'replyMessageId');
    const safeActivityId = cleanThreadId(activityId, 'activityId');
    const at = String(readAt || new Date().toISOString());

    return this.transaction(async (client) => {
      const reply = await this.getThreadMessageTx(
        client,
        safeWorkspaceId,
        safeReplyId,
        { forUpdate: true }
      );
      if (!reply) {
        throw stateError(
          'THREAD_MESSAGE_NOT_FOUND',
          'Thread reply was not found.',
          { replyMessageId: safeReplyId },
          404
        );
      }
      if (reply.role !== 'agent') {
        throw stateError(
          'THREAD_MESSAGE_NOT_AGENT',
          'Only an agent Thread reply can be marked read.',
          { replyMessageId: safeReplyId, role: reply.role },
          400
        );
      }

      const currentActivity = await this.activityRecordTx(
        client,
        safeWorkspaceId,
        safeActivityId,
        { forUpdate: true }
      );
      if (!currentActivity) {
        throw stateError(
          'THREAD_ACTIVITY_NOT_FOUND',
          'Thread Activity was not found.',
          { activityId: safeActivityId },
          404
        );
      }
      if (
        currentActivity.source?.type !== 'thread-message' ||
        currentActivity.source?.threadId !== reply.threadId ||
        currentActivity.source?.threadMessageId !== reply.parentMessageId
      ) {
        throw stateError(
          'THREAD_ACTIVITY_TARGET_MISMATCH',
          'Thread Activity does not belong to the opened reply.',
          {
            activityId: safeActivityId,
            replyMessageId: safeReplyId,
            threadId: reply.threadId,
            parentMessageId: reply.parentMessageId || null
          },
          400
        );
      }

      if (!reply.readAt) {
        await client.query(
          `UPDATE ${this.table('thread_messages')}
           SET read_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND id = $3 AND read_at IS NULL`,
          [at, safeWorkspaceId, safeReplyId]
        );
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
      assertRecordPayload(activity, {
        workspaceId: safeWorkspaceId,
        kind: 'activity',
        id: safeActivityId
      });
      await this.writeActivityRecordTx(
        client,
        safeWorkspaceId,
        {
          id: safeActivityId,
          position: currentActivity.position,
          createdAt: currentActivity.createdAt,
          updatedAt: activity.updatedAt,
          record: activity
        },
        'update'
      );
      const storedActivity = await this.hydrateActivityRecordTx(
        client,
        safeWorkspaceId,
        await this.getRecordTx(client, safeWorkspaceId, 'activity', safeActivityId)
      );
      return {
        reply: await this.getThreadMessageTx(
          client,
          safeWorkspaceId,
          safeReplyId
        ),
        activity: storedActivity
      };
    });
  }

  async setContextRef(workspaceId, threadId, contextRef = {}) {
    return this.setThreadContextRef(workspaceId, threadId, contextRef);
  }

  async listMessages(workspaceId, threadId = null) {
    return this.listThreadMessages(workspaceId, threadId);
  }

  async getMessage(workspaceId, messageId) {
    return this.getThreadMessage(workspaceId, messageId);
  }

  async appendUserMessage(thread = {}, message = {}) {
    return this.appendThreadUserMessage(thread, message);
  }

  async markUserMessageDelivered(
    workspaceId,
    messageId,
    deliveredAt = null
  ) {
    return this.markThreadMessageDelivered(
      workspaceId,
      messageId,
      deliveredAt
    );
  }

  async cancelQueuedMessage(workspaceId, messageId, canceledAt = null) {
    return this.cancelThreadMessage(workspaceId, messageId, canceledAt);
  }

  async replyToUserMessage(
    workspaceId,
    threadId,
    targetMessageId,
    reply = {}
  ) {
    return this.replyToThreadMessage(
      workspaceId,
      threadId,
      targetMessageId,
      reply
    );
  }

  async markAgentMessageRead(workspaceId, messageId, readAt = null) {
    return this.markThreadMessageRead(workspaceId, messageId, readAt);
  }

  async create(thread = {}, message = {}, activity = {}) {
    return this.createThreadWithActivity(thread, message, activity);
  }

  async append(thread = {}, message = {}, activity = {}) {
    return this.appendThreadUserMessageWithActivity(
      thread,
      message,
      activity
    );
  }



  async cancel(workspaceId, messageId, activityId) {
    return this.cancelThreadDelivery(workspaceId, messageId, activityId);
  }

  async reply(
    workspaceId,
    threadId,
    targetMessageId,
    reply = {},
    activityId,
    activity = {}
  ) {
    return this.replyToThreadMessageWithActivity(
      workspaceId,
      threadId,
      targetMessageId,
      reply,
      activityId,
      activity
    );
  }

  async read(
    workspaceId,
    replyMessageId,
    activityId,
    activity = {},
    readAt = null
  ) {
    return this.markThreadMessageReadWithActivity(
      workspaceId,
      replyMessageId,
      activityId,
      activity,
      readAt
    );
  }
}

module.exports = {
  PostgresStateStore,
  cleanIdentifier,
  recordFromRow,
  threadFromRow,
  threadMessageFromRow
};
