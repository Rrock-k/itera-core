'use strict';

// IT-284 — единовременная миграция Delivery.
//
// Делает ровно две вещи и обе идемпотентны:
//
//   1. Канонизирует id уже существующих delivery-строк. До среза id собирали
//      два писателя по-разному: один от штампованного Activity
//      (`delivery:activity:<scope>:<id>`), другой от нештампованной записи
//      (`delivery:<id>`). Один логический отчёт получал две схемы, confirm от
//      расширения находил не ту строку. Каноническая схема одна:
//      `delivery:` + activityId. При столкновении остаётся строка с более
//      поздним по жизненному циклу статусом.
//
//   2. Переносит АКТИВНЫЕ legacy-доставки, которые жили внутри Activity
//      (deliveryStatus pending/sending/blocked) и своей delivery-строки ещё не
//      имеют. Историю (confirmed/sent/failed) не трогаем — это IT-289.
//
// Запуск:
//   node server/src/migrate-deliveries.js --dry-run
//   node server/src/migrate-deliveries.js --apply

const { Pool } = require('pg');
const {
  DELIVERY_BODY_KIND,
  DELIVERY_KIND,
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryRecord
} = require('./delivery-storage');

const DEFAULT_POSTGRES_URL = 'postgres://itera:itera-local@127.0.0.1:55433/itera';
const ACTIVE_LEGACY_STATUSES = ['pending', 'sending', 'blocked'];

// Чем дальше по жизненному циклу, тем «полнее» строка: при конфликте id
// сохраняем её, а более раннюю удаляем.
const STATUS_RANK = {
  pending: 1,
  blocked: 2,
  failed: 2,
  sending: 3,
  sent: 4,
  confirmed: 5
};

function argument(name) {
  return process.argv.slice(2).includes(`--${name}`);
}

function parseJson(value = '{}') {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function rank(status = '') {
  return STATUS_RANK[String(status || '').trim()] || 0;
}

async function counters(pool) {
  const { rows } = await pool.query(
    `SELECT
       count(*)::int AS delivery_rows,
       count(*) FILTER (
         WHERE id <> 'delivery:' || (data_json::jsonb->>'activityId')
       )::int AS legacy_scheme_rows,
       count(*) FILTER (WHERE data_json::jsonb->>'status' = 'pending')::int AS pending,
       count(*) FILTER (WHERE data_json::jsonb->>'status' = 'sending')::int AS sending,
       count(*) FILTER (WHERE data_json::jsonb->>'status' = 'blocked')::int AS blocked,
       count(*) FILTER (WHERE data_json::jsonb->>'status' = 'sent')::int AS sent,
       count(*) FILTER (WHERE data_json::jsonb->>'status' = 'confirmed')::int AS confirmed
     FROM records WHERE kind = $1`,
    [DELIVERY_KIND]
  );
  const activeLegacy = await pool.query(
    `SELECT count(*)::int AS value
       FROM records activity
      WHERE activity.kind = 'activity'
        AND activity.data_json::jsonb->>'deliveryStatus' = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM records delivery
           WHERE delivery.kind = $2
             AND delivery.workspace_id = activity.workspace_id
             AND delivery.data_json::jsonb->>'activityId' = activity.id
        )`,
    [ACTIVE_LEGACY_STATUSES, DELIVERY_KIND]
  );
  const duplicates = await pool.query(
    `SELECT coalesce(sum(extra), 0)::int AS value FROM (
       SELECT count(*) - 1 AS extra
         FROM records
        WHERE kind = $1
        GROUP BY workspace_id, data_json::jsonb->>'activityId'
       HAVING count(*) > 1
     ) AS d`,
    [DELIVERY_KIND]
  );
  return {
    ...rows[0],
    duplicate_rows: Number(duplicates.rows[0]?.value || 0),
    active_legacy_activities: Number(activeLegacy.rows[0]?.value || 0)
  };
}

// Шаг 1: одна схема id для всех уже существующих строк.
async function canonicalizeIds(pool, apply) {
  const { rows } = await pool.query(
    `SELECT workspace_id, id, position, data_json, created_at, updated_at
       FROM records
      WHERE kind = $1
        AND id <> 'delivery:' || (data_json::jsonb->>'activityId')
      ORDER BY workspace_id, id`,
    [DELIVERY_KIND]
  );

  const result = { scanned: rows.length, renamed: 0, dropped: 0, skipped: 0 };
  for (const row of rows) {
    const record = parseJson(row.data_json);
    const activityId = String(record.activityId || '').trim();
    if (!activityId) {
      result.skipped += 1;
      continue;
    }
    const canonicalId = deliveryIdForActivity(activityId);

    const existing = await pool.query(
      `SELECT data_json FROM records
        WHERE workspace_id = $1 AND kind = $2 AND id = $3`,
      [row.workspace_id, DELIVERY_KIND, canonicalId]
    );
    if (existing.rows.length) {
      // Обе схемы описывают один логический отчёт: оставляем более полную.
      const keepExisting = rank(parseJson(existing.rows[0].data_json).status) >= rank(record.status);
      if (!keepExisting && apply) {
        await pool.query(
          `DELETE FROM records WHERE workspace_id = $1 AND kind = $2 AND id = $3`,
          [row.workspace_id, DELIVERY_KIND, canonicalId]
        );
        await pool.query(
          `UPDATE records SET id = $1, data_json = $2
            WHERE workspace_id = $3 AND kind = $4 AND id = $5`,
          [
            canonicalId,
            JSON.stringify({ ...record, id: canonicalId }),
            row.workspace_id,
            DELIVERY_KIND,
            row.id
          ]
        );
      } else if (apply) {
        await pool.query(
          `DELETE FROM records WHERE workspace_id = $1 AND kind = $2 AND id = $3`,
          [row.workspace_id, DELIVERY_KIND, row.id]
        );
      }
      result.dropped += 1;
      continue;
    }

    if (apply) {
      await pool.query(
        `UPDATE records SET id = $1, data_json = $2
          WHERE workspace_id = $3 AND kind = $4 AND id = $5`,
        [
          canonicalId,
          JSON.stringify({ ...record, id: canonicalId }),
          row.workspace_id,
          DELIVERY_KIND,
          row.id
        ]
      );
      await pool.query(
        `UPDATE records
            SET data_json = jsonb_set(data_json::jsonb, '{deliveryId}', to_jsonb($1::text))::text
          WHERE workspace_id = $2 AND kind = 'activity' AND id = $3`,
        [canonicalId, row.workspace_id, activityId]
      );
    }
    result.renamed += 1;
  }
  return result;
}

// Тело legacy-доставки лежало либо в payload.delivery.text, либо в
// payload.body.report.text — в зависимости от того, кто её писал.
function legacyBodyText(payload = {}) {
  const delivery = payload.delivery && typeof payload.delivery === 'object' ? payload.delivery : {};
  const body = payload.body && typeof payload.body === 'object' ? payload.body : {};
  const report = body.report && typeof body.report === 'object' ? body.report : {};
  return String(delivery.text || report.text || body.reportText || '').trim();
}

function legacyFiles(payload = {}) {
  const delivery = payload.delivery && typeof payload.delivery === 'object' ? payload.delivery : {};
  const body = payload.body && typeof payload.body === 'object' ? payload.body : {};
  const report = body.report && typeof body.report === 'object' ? body.report : {};
  const files = Array.isArray(delivery.files) ? delivery.files : Array.isArray(report.files) ? report.files : [];
  // Инлайн-файлы в канонической Delivery запрещены: оставляем только
  // server-owned ссылки, остальное доставится как текст отчёта.
  return files.filter((file) => file && file.encoding && file.encoding !== 'text' && file.encoding !== 'base64');
}

// Шаг 2: активные legacy-доставки получают свою запись Delivery + тело.
async function migrateActiveLegacy(pool, apply) {
  const { rows } = await pool.query(
    `SELECT activity.workspace_id, activity.id, activity.position,
            activity.data_json AS activity_json,
            payload.data_json AS payload_json
       FROM records activity
       LEFT JOIN records payload
         ON payload.kind = 'activity_payload'
        AND payload.workspace_id = activity.workspace_id
        AND payload.id = activity.data_json::jsonb->>'activityPayloadId'
      WHERE activity.kind = 'activity'
        AND activity.data_json::jsonb->>'deliveryStatus' = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM records delivery
           WHERE delivery.kind = $2
             AND delivery.workspace_id = activity.workspace_id
             AND delivery.data_json::jsonb->>'activityId' = activity.id
        )
      ORDER BY activity.workspace_id, activity.id`,
    [ACTIVE_LEGACY_STATUSES, DELIVERY_KIND]
  );

  const result = { scanned: rows.length, migrated: 0, skippedNoBody: 0, skippedInvalid: 0, byWorkspace: {} };
  for (const row of rows) {
    const activity = parseJson(row.activity_json);
    const payload = parseJson(row.payload_json);
    const text = legacyBodyText(payload);
    if (!text) {
      // Без тела доставлять нечего — такая Activity просто остаётся историей.
      result.skippedNoBody += 1;
      continue;
    }

    const legacyDelivery = payload.delivery && typeof payload.delivery === 'object' ? payload.delivery : {};
    const status = String(activity.deliveryStatus || 'pending').trim();
    const timestamp = activity.updatedAt || activity.createdAt || new Date().toISOString();

    let body;
    let delivery;
    try {
      body = deliveryBodyRecord(text, {
        workspaceId: row.workspace_id,
        position: Number(row.position || 0),
        createdAt: activity.createdAt || timestamp,
        updatedAt: timestamp
      });
      delivery = deliveryRecord({
        id: deliveryIdForActivity(activity.id),
        activityId: activity.id,
        workspaceId: row.workspace_id,
        sessionScopeKey: activity.sessionScopeKey,
        // sending без живого клейма после рестарта — это pending.
        status: status === 'sending' ? 'pending' : status,
        bodyId: body.id,
        files: legacyFiles(payload),
        confirmNeedles: Array.isArray(legacyDelivery.confirmNeedles) ? legacyDelivery.confirmNeedles : [],
        deployPlan: Array.isArray(legacyDelivery.deployPlan) ? legacyDelivery.deployPlan : [],
        priority: activity.activityType === 'thread-message' ? 0 : 100,
        activityType: activity.activityType || null,
        attempt: Number(legacyDelivery.attempt || 0) || 0,
        code: legacyDelivery.code || null,
        error: legacyDelivery.error || null,
        retryRequested: legacyDelivery.retryRequested === true,
        position: Number(row.position || 0),
        createdAt: activity.createdAt || timestamp,
        updatedAt: timestamp
      });
    } catch (error) {
      result.skippedInvalid += 1;
      console.warn(`[migrate-deliveries] ${row.workspace_id}/${activity.id}: ${error.code || ''} ${error.message}`);
      continue;
    }

    if (apply) {
      await pool.query(
        `INSERT INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (workspace_id, kind, id) DO NOTHING`,
        [
          row.workspace_id,
          DELIVERY_BODY_KIND,
          body.id,
          Number(body.position || 0),
          JSON.stringify(body),
          body.createdAt,
          body.updatedAt
        ]
      );
      await pool.query(
        `INSERT INTO records (workspace_id, kind, id, position, data_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (workspace_id, kind, id) DO NOTHING`,
        [
          row.workspace_id,
          DELIVERY_KIND,
          delivery.id,
          Number(delivery.position || 0),
          JSON.stringify(delivery),
          delivery.createdAt,
          delivery.updatedAt
        ]
      );
      await pool.query(
        `UPDATE records
            SET data_json = jsonb_set(data_json::jsonb, '{deliveryId}', to_jsonb($1::text))::text
          WHERE workspace_id = $2 AND kind = 'activity' AND id = $3`,
        [delivery.id, row.workspace_id, activity.id]
      );
    }
    result.migrated += 1;
    result.byWorkspace[row.workspace_id] = (result.byWorkspace[row.workspace_id] || 0) + 1;
  }
  return result;
}

async function main() {
  const apply = argument('apply');
  if (!apply && !argument('dry-run')) {
    console.error('Использование: node server/src/migrate-deliveries.js --dry-run | --apply');
    process.exit(2);
  }

  const pool = new Pool({
    connectionString: process.env.ITERA_POSTGRES_URL || DEFAULT_POSTGRES_URL
  });
  try {
    const before = await counters(pool);
    console.log(`[migrate-deliveries] режим: ${apply ? 'APPLY' : 'DRY-RUN'}`);
    console.log('[migrate-deliveries] до:', JSON.stringify(before));

    const ids = await canonicalizeIds(pool, apply);
    console.log('[migrate-deliveries] схема id:', JSON.stringify(ids));

    const legacy = await migrateActiveLegacy(pool, apply);
    console.log('[migrate-deliveries] активные legacy:', JSON.stringify(legacy));

    const after = await counters(pool);
    console.log('[migrate-deliveries] после:', JSON.stringify(after));
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[migrate-deliveries] сбой:', error);
    process.exit(1);
  });
}

module.exports = { canonicalizeIds, counters, migrateActiveLegacy };
