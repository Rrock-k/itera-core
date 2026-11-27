'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  assertRecordBatch,
  assertRecordPayload,
} = require('../src/payload-limits');

function cleanKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(kind)) throw new Error(`Invalid record kind: ${kind || '(missing)'}.`);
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

class SqliteTestDb {
  constructor(dataDir, filename = 'itera.sqlite') {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, filename);
    this.db = null;
  }

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    // Not WAL: the database lives on a macOS Docker bind mount (VirtioFS),
    // where WAL's shared-memory mmap coherency is not guaranteed — that
    // combination corrupted this database twice (2026-07-18, 2026-07-19).
    // TRUNCATE journaling needs no shm/mmap and survives this filesystem.
    this.db.exec('PRAGMA journal_mode = TRUNCATE');
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, kind, id)
      );

      CREATE INDEX IF NOT EXISTS idx_records_workspace_kind_position
      ON records(workspace_id, kind, position);

      CREATE INDEX IF NOT EXISTS idx_records_workspace_kind_scope_updated
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        updated_at DESC,
        id DESC
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_delivery_updated
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.deliveryStatus'),
        updated_at ASC,
        id ASC
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_execution
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.executionStatus')
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_execution_updated
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.activityType'),
        json_extract(data_json, '$.executionStatus'),
        updated_at ASC,
        id ASC
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_delivery_claim
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.deliveryStatus'),
        COALESCE(json_extract(data_json, '$.delivery.claimUntilMs'), 0),
        updated_at ASC,
        id ASC
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_claimed_delivery
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.deliveryStatus')
      )
      WHERE kind = 'activity'
        AND json_extract(data_json, '$.deliveryStatus') IN ('sending', 'sent', 'confirmed', 'failed')
        AND COALESCE(
          json_extract(data_json, '$.delivery.text'),
          json_extract(data_json, '$.report.text'),
          json_extract(data_json, '$.reportText'),
          ''
        ) <> '';

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_type
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.activityType'),
        updated_at ASC,
        id ASC
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_command
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.commandId')
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_delivery_id
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.delivery.id')
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_scope_resend
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.sessionScopeKey'),
        json_extract(data_json, '$.activityType'),
        json_extract(data_json, '$.resendOfDeliveryId'),
        json_extract(data_json, '$.deliveryStatus')
      );

      CREATE INDEX IF NOT EXISTS idx_records_activity_thread_message
      ON records(
        workspace_id,
        kind,
        json_extract(data_json, '$.source.threadId'),
        json_extract(data_json, '$.source.threadMessageId')
      )
      WHERE kind = 'activity'
        AND json_extract(data_json, '$.activityType') = 'thread-message';

      CREATE TABLE IF NOT EXISTS sequences (
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, name)
      );

    `);
    return this;
  }

  close() {
    if (!this.db) return;
    this.db.close();
    this.db = null;
  }

  requireDb() {
    if (!this.db) throw new Error('Itera DB is not initialized.');
    return this.db;
  }

  recordFromRow(row = {}) {
    let data = {};
    try {
      data = JSON.parse(row.data_json || '{}');
    } catch {
      data = {};
    }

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

  sequenceValue(workspaceId, name) {
    const row = this.requireDb()
      .prepare('SELECT value FROM sequences WHERE workspace_id = ? AND name = ?')
      .get(cleanWorkspaceId(workspaceId), cleanKind(name));
    return row ? Number(row.value || 0) : null;
  }

  reserveSequence(workspaceId, name, count = 1, minimum = 0) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeName = cleanKind(name);
    const safeCount = Math.max(0, Math.floor(Number(count) || 0));
    const safeMinimum = Math.max(0, Math.floor(Number(minimum) || 0));
    const db = this.requireDb();

    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT value FROM sequences WHERE workspace_id = ? AND name = ?')
        .get(safeWorkspaceId, safeName);
      const current = Math.max(Number(row?.value || 0), safeMinimum);
      const next = current + safeCount;
      db.prepare(`
        INSERT INTO sequences (workspace_id, name, value)
        VALUES (?, ?, ?)
        ON CONFLICT(workspace_id, name) DO UPDATE SET value = excluded.value
      `).run(safeWorkspaceId, safeName, next);
      db.exec('COMMIT');
      return Array.from({ length: safeCount }, (_item, index) => current + index + 1);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  listRecords(workspaceId, kind) {
    const rows = this.requireDb()
      .prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? ORDER BY position ASC, updated_at ASC, id ASC')
      .all(cleanWorkspaceId(workspaceId), cleanKind(kind));
    return rows.map((row) => this.recordFromRow(row));
  }

  getRecord(workspaceId, kind, id) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeId = String(id || '').trim();
    if (!safeId) return null;

    const row = this.requireDb()
      .prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?')
      .get(safeWorkspaceId, safeKind, safeId);
    return row ? this.recordFromRow(row) : null;
  }

  // Session-scoped replacement for listRecords(_, 'activity'): the full table
  // is hundreds of MB of JSON, and node:sqlite is synchronous — one unscoped
  // read on a request path blocks the whole Gate event loop for seconds and
  // once pegged it at 100% CPU (inspect endpoint). Matches the
  // activityRecordsForRoute semantics: scope key OR provider+session pair.
  listActivityRecordsForSession(workspaceId, sessionScopeKey, providerId, sessionKey) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeScopeKey = String(sessionScopeKey || '').trim();
    const safeProviderId = String(providerId || '').trim();
    const safeSessionKey = String(sessionKey || '').trim();
    if (!safeScopeKey) throw new Error('sessionScopeKey is required.');

    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND (
          json_extract(data_json, '$.sessionScopeKey') = ?
          OR (
            json_extract(data_json, '$.providerId') = ?
            AND json_extract(data_json, '$.sessionKey') = ?
          )
        )
      ORDER BY updated_at ASC, id ASC
    `).all(safeWorkspaceId, safeScopeKey, safeProviderId, safeSessionKey);

    return rows.map((row) => this.recordFromRow(row));
  }

  listActivityRecordsByDeliveryStatus(workspaceId, sessionScopeKey, deliveryStatus) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeDeliveryStatus = String(deliveryStatus || '').trim();
    if (!safeSessionScopeKey) throw new Error('sessionScopeKey is required.');
    if (!safeDeliveryStatus) throw new Error('deliveryStatus is required.');

    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.deliveryStatus') = ?
      ORDER BY updated_at ASC, id ASC
    `).all(safeWorkspaceId, safeSessionScopeKey, safeDeliveryStatus);

    return rows.map((row) => this.recordFromRow(row));
  }

  getActivityRecordByCommandId(workspaceId, sessionScopeKey, commandId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeCommandId = String(commandId || '').trim();
    if (!safeSessionScopeKey || !safeCommandId) return null;

    const directIds = [
      safeCommandId,
      `activity:${safeSessionScopeKey}:v2-command:${safeCommandId}`
    ];
    for (const id of directIds) {
      const row = this.requireDb().prepare(`
        SELECT * FROM records
        WHERE workspace_id = ? AND kind = 'activity' AND id = ?
      `).get(safeWorkspaceId, id);
      if (row) return this.recordFromRow(row);
    }

    const row = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.commandId') = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeSessionScopeKey, safeCommandId);
    return row ? this.recordFromRow(row) : null;
  }

  getActivityRecordByDeliveryId(workspaceId, sessionScopeKey, deliveryId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeDeliveryId = String(deliveryId || '').trim();
    if (!safeSessionScopeKey || !safeDeliveryId) return null;

    const direct = this.requireDb().prepare(`
      SELECT * FROM records
      WHERE workspace_id = ? AND kind = 'activity' AND id = ?
    `).get(safeWorkspaceId, safeDeliveryId);
    if (direct) return this.recordFromRow(direct);

    const row = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.delivery.id') = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeSessionScopeKey, safeDeliveryId);
    return row ? this.recordFromRow(row) : null;
  }

  getActivityRecordByIdentity(workspaceId, sessionScopeKey, activityId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeActivityId = String(activityId || '').trim();
    if (!safeSessionScopeKey || !safeActivityId) return null;

    const directIds = [safeActivityId, `activity:${safeSessionScopeKey}:${safeActivityId}`];
    for (const id of directIds) {
      const row = this.requireDb().prepare(`
        SELECT * FROM records
        WHERE workspace_id = ? AND kind = 'activity' AND id = ?
      `).get(safeWorkspaceId, id);
      if (row) return this.recordFromRow(row);
    }

    const row = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.activityId') = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeSessionScopeKey, safeActivityId);
    return row ? this.recordFromRow(row) : null;
  }

  getThreadActivityRecord(workspaceId, threadId, messageId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeThreadId = String(threadId || '').trim();
    const safeMessageId = String(messageId || '').trim();
    if (!safeThreadId || !safeMessageId) return null;

    const row = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.activityType') = 'thread-message'
        AND json_extract(data_json, '$.source.threadId') = ?
        AND json_extract(data_json, '$.source.threadMessageId') = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeThreadId, safeMessageId);
    return row ? this.recordFromRow(row) : null;
  }

  listQueuedV2CommandRecords(workspaceId, sessionScopeKey, limit = 20) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
    if (!safeSessionScopeKey) throw new Error('sessionScopeKey is required.');

    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.activityType') = 'v2-command'
        AND json_extract(data_json, '$.executionStatus') = 'queued'
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(safeWorkspaceId, safeSessionScopeKey, safeLimit);
    return rows.map((row) => this.recordFromRow(row));
  }

  listProjectIdleReminderIds(workspaceId, sessionScopeKey) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    if (!safeSessionScopeKey) throw new Error('sessionScopeKey is required.');

    return this.requireDb().prepare(`
      SELECT id
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.activityType') = 'project-idle-reminder'
    `).all(safeWorkspaceId, safeSessionScopeKey).map((row) => String(row.id || '')).filter(Boolean);
  }

  listActiveV2ResendRecords(workspaceId, sessionScopeKey, sourceDeliveryId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    const safeSourceDeliveryId = String(sourceDeliveryId || '').trim();
    if (!safeSessionScopeKey || !safeSourceDeliveryId) return [];

    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.activityType') = 'v2-delivery-resend'
        AND COALESCE(
          json_extract(data_json, '$.resendOfDeliveryId'),
          json_extract(data_json, '$.delivery.resendOfDeliveryId'),
          ''
        ) = ?
        AND json_extract(data_json, '$.deliveryStatus') IN ('pending', 'sending')
      ORDER BY updated_at ASC, id ASC
    `).all(safeWorkspaceId, safeSessionScopeKey, safeSourceDeliveryId);
    return rows.map((row) => this.recordFromRow(row));
  }

  // Workspace-wide on purpose: a delivery stuck in `sending` after its lease
  // expired can only be repaired inside a claim, and the claim for its own
  // session never comes when that chat tab is closed. Any live session's claim
  // must therefore be able to see (and recover) every scope's expired leases.
  // Boot recovery only wants commands that were mid-flight when the Gate died.
  // Reading the whole activity table to filter for them in JS cost hundreds of
  // MB per workspace — times every workspace, on every restart — which is what
  // pushed boot into OOM and then into a RangeError crash loop. The predicate
  // is the same one activityClaimSummary already counts with.
  listUnfinishedV2CommandRecords(workspaceId) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.activityType') = 'v2-command'
        AND json_extract(data_json, '$.executionStatus') IN ('queued', 'running')
      ORDER BY updated_at ASC, id ASC
    `).all(safeWorkspaceId);

    return rows.map((row) => this.recordFromRow(row));
  }

  listActivityRecordsWithExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeNowMs = Number(nowMs) || Date.now();

    const rows = this.requireDb().prepare(`
      SELECT *
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.deliveryStatus') = 'sending'
        AND COALESCE(json_extract(data_json, '$.delivery.claimUntilMs'), 0) <= ?
      ORDER BY updated_at ASC, id ASC
    `).all(safeWorkspaceId, safeNowMs);

    return rows.map((row) => this.recordFromRow(row));
  }

  activityClaimSummary(workspaceId, sessionScopeKey) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeSessionScopeKey = String(sessionScopeKey || '').trim();
    if (!safeSessionScopeKey) throw new Error('sessionScopeKey is required.');

    const db = this.requireDb();
    const latestActivity = db.prepare(`
      SELECT updated_at
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND COALESCE(json_extract(data_json, '$.activityType'), '') <> 'project-idle-reminder'
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeSessionScopeKey);
    const activeExecution = db.prepare(`
      SELECT COUNT(*) AS count
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.activityType') = 'v2-command'
        AND json_extract(data_json, '$.executionStatus') IN ('queued', 'running')
    `).get(safeWorkspaceId);
    const activeCommands = db.prepare(`
      SELECT
        json_extract(data_json, '$.commandId') AS command_id,
        json_extract(data_json, '$.executionStatus') AS execution_status
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.activityType') = 'v2-command'
        AND json_extract(data_json, '$.executionStatus') IN ('queued', 'running')
      ORDER BY updated_at ASC, id ASC
      LIMIT 20
    `).all(safeWorkspaceId);
    const previousClaims = db.prepare(`
      SELECT COUNT(*) AS count
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.deliveryStatus') IN ('sending', 'sent', 'confirmed', 'failed')
        AND COALESCE(
          json_extract(data_json, '$.delivery.text'),
          json_extract(data_json, '$.report.text'),
          json_extract(data_json, '$.reportText'),
          ''
        ) <> ''
    `).get(safeWorkspaceId, safeSessionScopeKey);
    const latestProcessedCommand = db.prepare(`
      SELECT
        json_extract(data_json, '$.commandId') AS command_id,
        json_extract(data_json, '$.executionStatus') AS execution_status
      FROM records
      WHERE workspace_id = ?
        AND kind = 'activity'
        AND json_extract(data_json, '$.sessionScopeKey') = ?
        AND json_extract(data_json, '$.activityType') = 'v2-command'
        AND json_extract(data_json, '$.executionStatus') IN ('done', 'failed')
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(safeWorkspaceId, safeSessionScopeKey);
    const lastProcessedCommandId = String(latestProcessedCommand?.command_id || '').trim();

    return {
      latestActivityMs: Date.parse(String(latestActivity?.updated_at || '')) || 0,
      activeExecutionCount: Number(activeExecution?.count || 0),
      activeCommands: activeCommands
        .map((record) => ({
          id: String(record?.command_id || '').trim(),
          status: String(record?.execution_status || '').trim() || null
        }))
        .filter((record) => record.id),
      previousClaims: Number(previousClaims?.count || 0),
      lastProcessedCommand: lastProcessedCommandId
        ? {
            id: lastProcessedCommandId,
            status: String(latestProcessedCommand?.execution_status || '').trim() || null
          }
        : null
    };
  }

  listRecordsPage(workspaceId, kind, options = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeLimit = cleanRecordPageLimit(options.limit);
    const pageLimit = safeLimit + 1;
    const sessionScopeKey = String(options.sessionScopeKey || '').trim();
    const before = cleanRecordPageCursor(options.before);
    const db = this.requireDb();

    const baseConditions = ['workspace_id = ?', 'kind = ?'];
    const baseParams = [safeWorkspaceId, safeKind];
    if (sessionScopeKey) {
      baseConditions.push("json_extract(data_json, '$.sessionScopeKey') = ?");
      baseParams.push(sessionScopeKey);
    }

    const pageConditions = [...baseConditions];
    const pageParams = [...baseParams];
    if (before) {
      pageConditions.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
      pageParams.push(before.updatedAt, before.updatedAt, before.id);
    }

    const rows = db.prepare(`
      SELECT *
      FROM records
      WHERE ${pageConditions.join(' AND ')}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `).all(...pageParams, pageLimit);

    const totalRow = db.prepare(`
      SELECT COUNT(*) AS total
      FROM records
      WHERE ${baseConditions.join(' AND ')}
    `).get(...baseParams) || {};

    const hasMore = rows.length > safeLimit;
    const pageRows = rows.slice(0, safeLimit);
    const lastRow = pageRows[pageRows.length - 1] || null;

    return {
      items: pageRows.map((row) => this.recordFromRow(row)),
      total: Number(totalRow.total || 0),
      count: pageRows.length,
      limit: safeLimit,
      hasMore,
      nextBefore: hasMore && lastRow
        ? { updatedAt: lastRow.updated_at, id: lastRow.id }
        : null
    };
  }

  setRecords(workspaceId, kind, items = []) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const list = Array.isArray(items) ? items : [];
    const db = this.requireDb();
    const now = new Date().toISOString();
    const records = list.map((raw, index) => {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const id = recordIdFromData(source, index);
      const createdAt = source.createdAt || now;
      const updatedAt = source.updatedAt || now;
      return {
        id,
        position: index,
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

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM records WHERE workspace_id = ? AND kind = ?').run(safeWorkspaceId, safeKind);
      const insert = db.prepare(`
        INSERT INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      records.forEach(({ id, position, record, createdAt, updatedAt }) => {
        insert.run(safeWorkspaceId, safeKind, id, position, JSON.stringify(record), createdAt, updatedAt);
      });

      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return this.listRecords(safeWorkspaceId, safeKind);
  }

  patchRecords(workspaceId, kind, patch = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const upsert = Array.isArray(patch.upsert) ? patch.upsert : [];
    const removeIds = (Array.isArray(patch.removeIds) ? patch.removeIds : Array.isArray(patch.deleteIds) ? patch.deleteIds : [])
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .slice(0, 500);
    const db = this.requireDb();
    const now = new Date().toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      if (removeIds.length) {
        const remove = db.prepare('DELETE FROM records WHERE workspace_id = ? AND kind = ? AND id = ?');
        removeIds.forEach((id) => remove.run(safeWorkspaceId, safeKind, id));
      }

      if (upsert.length) {
        const readExisting = db.prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?');
        const maxPositionRow = db.prepare('SELECT MAX(position) AS max_position FROM records WHERE workspace_id = ? AND kind = ?').get(safeWorkspaceId, safeKind) || {};
        let nextPosition = Number(maxPositionRow.max_position || 0) + 1;
        const write = db.prepare(`
          INSERT INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, kind, id) DO UPDATE SET
            position = excluded.position,
            data_json = excluded.data_json,
            updated_at = excluded.updated_at
        `);

        const records = upsert.map((raw, index) => {
          const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
          const id = recordIdFromData(source, index);
          const existing = readExisting.get(safeWorkspaceId, safeKind, id);
          const existingRecord = existing ? this.recordFromRow(existing) : null;
          const createdAt = source.createdAt || existingRecord?.createdAt || now;
          const updatedAt = source.updatedAt || now;
          const explicitPosition = Number(source.position);
          const position = Number.isFinite(explicitPosition)
            ? explicitPosition
            : existingRecord?.position ?? nextPosition++;
          return {
            id,
            position,
            createdAt,
            updatedAt,
            record: {
              ...(existingRecord || {}),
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
        records.forEach(({ id, position, record, createdAt, updatedAt }) => {
          write.run(safeWorkspaceId, safeKind, id, position, JSON.stringify(record), createdAt, updatedAt);
        });
      }

      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return this.listRecords(safeWorkspaceId, safeKind);
  }
  upsertRecord(workspaceId, kind, raw = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const id = recordIdFromData(source, 0);
    const db = this.requireDb();
    const now = new Date().toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = db.prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?')
        .get(safeWorkspaceId, safeKind, id);
      const existingRecord = existingRow ? this.recordFromRow(existingRow) : null;
      const maxPositionRow = existingRecord
        ? null
        : db.prepare('SELECT MAX(position) AS max_position FROM records WHERE workspace_id = ? AND kind = ?')
          .get(safeWorkspaceId, safeKind);
      const explicitPosition = Number(source.position);
      const position = Number.isFinite(explicitPosition)
        ? explicitPosition
        : existingRecord?.position ?? Number(maxPositionRow?.max_position || 0) + 1;
      const createdAt = source.createdAt || existingRecord?.createdAt || now;
      const updatedAt = source.updatedAt || now;
      const record = {
        ...(existingRecord || {}),
        ...source,
        id,
        workspaceId: safeWorkspaceId,
        kind: safeKind,
        position,
        createdAt,
        updatedAt
      };
      assertRecordPayload(record, { workspaceId: safeWorkspaceId, kind: safeKind, id });

      db.prepare(`
        INSERT INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, kind, id) DO UPDATE SET
          position = excluded.position,
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `).run(
        safeWorkspaceId,
        safeKind,
        id,
        position,
        JSON.stringify(record),
        createdAt,
        updatedAt
      );
      db.exec('COMMIT');
      return record;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  insertRecordIfAbsent(workspaceId, kind, raw = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const id = recordIdFromData(source, 0);
    const db = this.requireDb();
    const existingRow = db.prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?')
      .get(safeWorkspaceId, safeKind, id);
    if (existingRow) return { inserted: false, record: this.recordFromRow(existingRow) };

    const now = new Date().toISOString();
    const maxPositionRow = db.prepare('SELECT MAX(position) AS max_position FROM records WHERE workspace_id = ? AND kind = ?')
      .get(safeWorkspaceId, safeKind) || {};
    const explicitPosition = Number(source.position);
    const position = Number.isFinite(explicitPosition)
      ? explicitPosition
      : Number(maxPositionRow.max_position || 0) + 1;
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
    assertRecordPayload(record, { workspaceId: safeWorkspaceId, kind: safeKind, id });

    const result = db.prepare(`
      INSERT OR IGNORE INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      safeWorkspaceId,
      safeKind,
      id,
      position,
      JSON.stringify(record),
      createdAt,
      updatedAt
    );

    if (Number(result.changes || 0) === 1) return { inserted: true, record };
    const winner = db.prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?')
      .get(safeWorkspaceId, safeKind, id);
    return { inserted: false, record: winner ? this.recordFromRow(winner) : null };
  }

  claimRecord(workspaceId, kind, id, options = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeKind = cleanKind(kind);
    const safeId = String(id || '').trim();
    const expectedField = String(options.expectedField || '').trim();
    const expectedValue = options.expectedValue;
    const source = options.record && typeof options.record === 'object' && !Array.isArray(options.record)
      ? options.record
      : null;
    if (!safeId) throw new Error('record id is required.');
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(expectedField)) throw new Error('expectedField is invalid.');
    if (!source) throw new Error('claimed record is required.');

    const db = this.requireDb();
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM records WHERE workspace_id = ? AND kind = ? AND id = ?')
        .get(safeWorkspaceId, safeKind, safeId);
      if (!row) {
        db.exec('COMMIT');
        return null;
      }

      const existing = this.recordFromRow(row);
      if (existing[expectedField] !== expectedValue) {
        db.exec('COMMIT');
        return null;
      }

      const createdAt = source.createdAt || existing.createdAt || row.created_at || now;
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
      const result = db.prepare(`
        UPDATE records
        SET data_json = ?, updated_at = ?
        WHERE workspace_id = ? AND kind = ? AND id = ?
          AND json_extract(data_json, ?) = ?
      `).run(
        JSON.stringify(record),
        updatedAt,
        safeWorkspaceId,
        safeKind,
        safeId,
        `$.${expectedField}`,
        expectedValue
      );
      db.exec('COMMIT');
      return Number(result.changes || 0) === 1 ? record : null;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

}

module.exports = { SqliteTestDb };
