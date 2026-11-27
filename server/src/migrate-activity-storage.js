'use strict';

const { Pool } = require('pg');
const { assertRecordPayload } = require('./payload-limits');
const {
  ACTIVITY_PAYLOAD_KIND,
  MAX_COMPACT_ACTIVITY_BYTES,
  WORKSPACE_SNAPSHOT_KIND,
  activityStorageParts
} = require('./activity-storage');

const DEFAULT_POSTGRES_URL = 'postgres://itera:itera-local@itera-postgres:5432/itera';
const DEFAULT_BATCH_SIZE = 4;

function cleanIdentifier(value = '', fallback = 'public') {
  const text = String(value || fallback).trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(text)) {
    throw new Error(`Invalid PostgreSQL identifier: ${text || '(missing)'}.`);
  }
  return text;
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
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

function argument(name, fallback = null) {
  const prefix = `--${name}=`;
  const item = process.argv.slice(2).find((value) => String(value).startsWith(prefix));
  return item ? String(item).slice(prefix.length) : fallback;
}

function hasArgument(name) {
  return process.argv.slice(2).includes(`--${name}`);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(number), 50));
}

function legacyActivityCondition(alias = 'record') {
  return `(
    NOT (${alias}.data_json::jsonb ? 'activityPayloadId')
    OR ${alias}.data_json::jsonb ?| ARRAY[
      'rawText',
      'report',
      'reportText',
      'deployPlan',
      'workspaceLifecycle',
      'workspaceChange'
    ]
    OR COALESCE((${alias}.data_json::jsonb #> '{source}') ? 'text', FALSE)
    OR COALESCE((${alias}.data_json::jsonb #> '{delivery}') ?| ARRAY[
      'text',
      'files',
      'confirmNeedles',
      'deployPlan'
    ], FALSE)
  )`;
}

async function readPayload(client, recordsTable, workspaceId, payloadId, forUpdate = false) {
  const id = String(payloadId || '').trim();
  if (!id) return null;
  const result = await client.query(
    `SELECT * FROM ${recordsTable}
     WHERE workspace_id = $1 AND kind = $2 AND id = $3
     ${forUpdate ? 'FOR UPDATE' : ''}`,
    [workspaceId, ACTIVITY_PAYLOAD_KIND, id]
  );
  return recordFromRow(result.rows[0] || null);
}

async function upsertRecord(client, recordsTable, workspaceId, kind, record) {
  await client.query(
    `INSERT INTO ${recordsTable} (
       workspace_id, kind, id, position, data_json, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace_id, kind, id) DO UPDATE SET
       position = EXCLUDED.position,
       data_json = EXCLUDED.data_json,
       updated_at = EXCLUDED.updated_at`,
    [
      workspaceId,
      kind,
      record.id,
      Number(record.position || 0),
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt
    ]
  );
}

async function insertSnapshot(client, recordsTable, workspaceId, snapshot) {
  assertRecordPayload(snapshot, {
    workspaceId,
    kind: WORKSPACE_SNAPSHOT_KIND,
    id: snapshot.id
  });
  await client.query(
    `INSERT INTO ${recordsTable} (
       workspace_id, kind, id, position, data_json, created_at, updated_at
     ) VALUES ($1, $2, $3, 0, $4, $5, $6)
     ON CONFLICT (workspace_id, kind, id) DO NOTHING`,
    [
      workspaceId,
      WORKSPACE_SNAPSHOT_KIND,
      snapshot.id,
      JSON.stringify(snapshot),
      snapshot.createdAt,
      snapshot.updatedAt
    ]
  );
}

async function storageSummary(pool, recordsTable) {
  const result = await pool.query(
    `SELECT
       COUNT(*)::int AS activity_count,
       COUNT(*) FILTER (WHERE ${legacyActivityCondition('record')})::int AS legacy_count,
       COALESCE(SUM(octet_length(record.data_json)), 0)::bigint::text AS activity_bytes,
       COALESCE(MAX(octet_length(record.data_json)), 0)::int AS max_activity_bytes,
       (SELECT COUNT(*)::int FROM ${recordsTable} WHERE kind = $1) AS payload_count,
       (SELECT COALESCE(SUM(octet_length(data_json)), 0)::bigint::text FROM ${recordsTable} WHERE kind = $1) AS payload_bytes,
       (SELECT COUNT(*)::int FROM ${recordsTable} WHERE kind = $2) AS snapshot_count,
       (SELECT COALESCE(SUM(octet_length(data_json)), 0)::bigint::text FROM ${recordsTable} WHERE kind = $2) AS snapshot_bytes
     FROM ${recordsTable} record
     WHERE record.kind = 'activity'`,
    [ACTIVITY_PAYLOAD_KIND, WORKSPACE_SNAPSHOT_KIND]
  );
  return result.rows[0];
}

async function dryRun(pool, recordsTable, batchSize) {
  let cursorWorkspaceId = '';
  let cursorId = '';
  let count = 0;
  let inputBytes = 0;
  let compactBytes = 0;
  let payloadBytes = 0;
  let maxCompactBytes = 0;
  let maxPayloadBytes = 0;
  const snapshotIds = new Set();
  let snapshotBytes = 0;

  while (true) {
    const result = await pool.query(
      `SELECT *
       FROM ${recordsTable} record
       WHERE record.kind = 'activity'
         AND ${legacyActivityCondition('record')}
         AND (record.workspace_id, record.id) > ($1, $2)
       ORDER BY record.workspace_id, record.id
       LIMIT $3`,
      [cursorWorkspaceId, cursorId, batchSize]
    );
    if (!result.rows.length) break;

    for (const row of result.rows) {
      const activity = recordFromRow(row);
      const payload = await readPayload(
        pool,
        recordsTable,
        row.workspace_id,
        activity.activityPayloadId || activity.id,
        false
      );
      const parts = activityStorageParts(activity, payload);
      const activityBytes = Buffer.byteLength(JSON.stringify(parts.activity), 'utf8');
      const bodyBytes = Buffer.byteLength(JSON.stringify(parts.payload), 'utf8');
      assertRecordPayload(parts.activity, {
        workspaceId: row.workspace_id,
        kind: 'activity',
        id: row.id
      });
      assertRecordPayload(parts.payload, {
        workspaceId: row.workspace_id,
        kind: ACTIVITY_PAYLOAD_KIND,
        id: parts.payload.id
      });
      inputBytes += Buffer.byteLength(String(row.data_json || ''), 'utf8');
      compactBytes += activityBytes;
      payloadBytes += bodyBytes;
      maxCompactBytes = Math.max(maxCompactBytes, activityBytes);
      maxPayloadBytes = Math.max(maxPayloadBytes, bodyBytes);
      for (const snapshot of parts.snapshots) {
        if (snapshotIds.has(`${row.workspace_id}\u0000${snapshot.id}`)) continue;
        snapshotIds.add(`${row.workspace_id}\u0000${snapshot.id}`);
        assertRecordPayload(snapshot, {
          workspaceId: row.workspace_id,
          kind: WORKSPACE_SNAPSHOT_KIND,
          id: snapshot.id
        });
        snapshotBytes += Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
      }
      count += 1;
      cursorWorkspaceId = row.workspace_id;
      cursorId = row.id;
    }

    if (count % 100 === 0 || result.rows.length < batchSize) {
      console.log(JSON.stringify({
        phase: 'dry-run-progress',
        checked: count,
        inputBytes,
        projectedCompactActivityBytes: compactBytes,
        projectedPayloadBytes: payloadBytes,
        projectedUniqueSnapshots: snapshotIds.size,
        projectedSnapshotBytes: snapshotBytes
      }));
    }
  }

  return {
    checked: count,
    inputBytes,
    projectedCompactActivityBytes: compactBytes,
    projectedPayloadBytes: payloadBytes,
    projectedUniqueSnapshots: snapshotIds.size,
    projectedSnapshotBytes: snapshotBytes,
    maxCompactBytes,
    maxPayloadBytes,
    compactLimitBytes: MAX_COMPACT_ACTIVITY_BYTES
  };
}

async function migrateBatch(pool, recordsTable, batchSize) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['itera:activity-storage-cutover']
    );
    const selected = await client.query(
      `SELECT *
       FROM ${recordsTable} record
       WHERE record.kind = 'activity'
         AND ${legacyActivityCondition('record')}
       ORDER BY record.workspace_id, record.id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize]
    );
    if (!selected.rows.length) {
      await client.query('COMMIT');
      return { count: 0, inputBytes: 0, compactBytes: 0, snapshotWrites: 0 };
    }

    let inputBytes = 0;
    let compactBytes = 0;
    let snapshotWrites = 0;

    for (const row of selected.rows) {
      const activity = recordFromRow(row);
      const payload = await readPayload(
        client,
        recordsTable,
        row.workspace_id,
        activity.activityPayloadId || activity.id,
        true
      );
      const parts = activityStorageParts(activity, payload);
      assertRecordPayload(parts.activity, {
        workspaceId: row.workspace_id,
        kind: 'activity',
        id: row.id
      });
      assertRecordPayload(parts.payload, {
        workspaceId: row.workspace_id,
        kind: ACTIVITY_PAYLOAD_KIND,
        id: parts.payload.id
      });

      for (const snapshot of parts.snapshots) {
        await insertSnapshot(client, recordsTable, row.workspace_id, snapshot);
        snapshotWrites += 1;
      }
      await upsertRecord(
        client,
        recordsTable,
        row.workspace_id,
        ACTIVITY_PAYLOAD_KIND,
        parts.payload
      );
      await client.query(
        `UPDATE ${recordsTable}
         SET data_json = $1, updated_at = $2
         WHERE workspace_id = $3 AND kind = 'activity' AND id = $4`,
        [
          JSON.stringify(parts.activity),
          parts.activity.updatedAt || row.updated_at,
          row.workspace_id,
          row.id
        ]
      );
      inputBytes += Buffer.byteLength(String(row.data_json || ''), 'utf8');
      compactBytes += Buffer.byteLength(JSON.stringify(parts.activity), 'utf8');
    }

    await client.query('COMMIT');
    return {
      count: selected.rows.length,
      inputBytes,
      compactBytes,
      snapshotWrites
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function verify(pool, recordsTable) {
  const invalid = await pool.query(
    `SELECT activity.workspace_id, activity.id,
        activity.data_json::jsonb ->> 'activityPayloadId' AS payload_id
     FROM ${recordsTable} activity
     LEFT JOIN ${recordsTable} payload
       ON payload.workspace_id = activity.workspace_id
      AND payload.kind = $1
      AND payload.id = activity.data_json::jsonb ->> 'activityPayloadId'
     WHERE activity.kind = 'activity'
       AND (
         ${legacyActivityCondition('activity')}
         OR octet_length(activity.data_json) > $3
         OR payload.id IS NULL
         OR payload.data_json::jsonb ->> 'activityId' <> activity.id
         OR EXISTS (
           SELECT 1
           FROM (VALUES
             (payload.data_json::jsonb #>> '{lifecycle,beforeSnapshotId}'),
             (payload.data_json::jsonb #>> '{change,beforeSnapshotId}'),
             (payload.data_json::jsonb #>> '{change,afterSnapshotId}')
           ) AS ref(snapshot_id)
           WHERE COALESCE(ref.snapshot_id, '') <> ''
             AND NOT EXISTS (
               SELECT 1
               FROM ${recordsTable} snapshot
               WHERE snapshot.workspace_id = activity.workspace_id
                 AND snapshot.kind = $2
                 AND snapshot.id = ref.snapshot_id
             )
         )
       )
     LIMIT 20`,
    [ACTIVITY_PAYLOAD_KIND, WORKSPACE_SNAPSHOT_KIND, MAX_COMPACT_ACTIVITY_BYTES]
  );
  if (!invalid.rows.length) return;
  const error = new Error('Activity storage verification failed.');
  error.code = 'ACTIVITY_STORAGE_CUTOVER_INCOMPLETE';
  error.details = invalid.rows;
  throw error;
}

async function main() {
  const schema = cleanIdentifier(argument('schema', process.env.ITERA_POSTGRES_SCHEMA || 'public'));
  const recordsTable = `${quoteIdentifier(schema)}.${quoteIdentifier('records')}`;
  const connectionString = argument(
    'url',
    process.env.ITERA_POSTGRES_URL || process.env.DATABASE_URL || DEFAULT_POSTGRES_URL
  );
  const batchSize = positiveInteger(argument('batch-size', DEFAULT_BATCH_SIZE), DEFAULT_BATCH_SIZE);
  const dryRunMode = hasArgument('dry-run');
  const verifyOnly = hasArgument('verify-only');
  const pool = new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000
  });

  try {
    const before = await storageSummary(pool, recordsTable);
    console.log(JSON.stringify({ phase: 'before', batchSize, summary: before }, null, 2));

    if (dryRunMode) {
      const projection = await dryRun(pool, recordsTable, batchSize);
      console.log(JSON.stringify({ phase: 'dry-run-complete', projection }, null, 2));
      return;
    }

    if (!verifyOnly) {
      let migrated = 0;
      let inputBytes = 0;
      let compactBytes = 0;
      let snapshotWrites = 0;
      while (true) {
        const batch = await migrateBatch(pool, recordsTable, batchSize);
        if (!batch.count) break;
        migrated += batch.count;
        inputBytes += batch.inputBytes;
        compactBytes += batch.compactBytes;
        snapshotWrites += batch.snapshotWrites;
        console.log(JSON.stringify({
          phase: 'batch',
          migrated,
          batch: batch.count,
          inputBytes,
          compactActivityBytes: compactBytes,
          snapshotWrites
        }));
      }
    }

    await verify(pool, recordsTable);
    const after = await storageSummary(pool, recordsTable);
    console.log(JSON.stringify({ phase: 'verified', summary: after }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    status: 'failed',
    code: error.code || null,
    message: error.message,
    details: error.details || null,
    stack: error.stack
  }, null, 2));
  process.exitCode = 1;
});
