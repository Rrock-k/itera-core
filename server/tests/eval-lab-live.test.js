'use strict';

// Чекер эвал-лаборатории: единственный live-тест в сьюте.
//
// Он не поднимает ничего своего — ходит в настоящий Gate и в Postgres (только
// SELECT) и сверяет с ожиданиями то, что реально произошло в последнем прогоне
// сценария workspaces/eval-lab/AGENTS.md.
//
// Обязательное свойство: полный `node --test server/tests/*.test.js` остаётся
// зелёным на машине без запущенного эвала. Поэтому live-тест самоскипается,
// если Gate недоступен, Postgres недоступен или eval-сессии в базе ещё нет.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Client } = require('pg');

const ROOT_DIR = path.resolve(__dirname, '../..');
const WORKSPACE_ID = 'eval-lab';
const WORKSPACE_DIR = path.join(ROOT_DIR, 'workspaces', WORKSPACE_ID);
const SCENARIO_PATH = path.join(WORKSPACE_DIR, 'eval-scenario.json');
const AGENTS_MD_PATH = path.join(WORKSPACE_DIR, 'AGENTS.md');
const REPORT_PATH = path.join(WORKSPACE_DIR, 'reports', 'last-run.md');
const AUTH_PATH = path.join(ROOT_DIR, 'data', 'auth.json');

const GATE_URL = String(process.env.ITERA_EVAL_GATE_URL || 'http://127.0.0.1:17373').replace(/\/+$/, '');
// Внутри compose Gate ходит в postgres по имени сервиса; чекер живёт на хосте.
const POSTGRES_URL = String(
  process.env.ITERA_EVAL_POSTGRES_URL || 'postgres://itera:itera-local@127.0.0.1:55433/itera'
);
const HTTP_TIMEOUT_MS = 8000;

function readScenario() {
  return JSON.parse(fs.readFileSync(SCENARIO_PATH, 'utf8'));
}

function gateToken() {
  try {
    return String(JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')).token || '').trim();
  } catch {
    return '';
  }
}

async function gate(pathname, { method = 'GET', token = '', body } = {}) {
  const response = await fetch(`${GATE_URL}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, ok: response.ok, data, text };
}

async function gateReachable(token) {
  try {
    const health = await gate('/api/health', { token });
    return health.ok === true && health.data?.ok === true;
  } catch {
    return false;
  }
}

async function connectPostgres() {
  const client = new Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: HTTP_TIMEOUT_MS });
  try {
    await client.connect();
    return client;
  } catch {
    await client.end().catch(() => {});
    return null;
  }
}

// Последняя eval-сессия — та, в которой позже всего появилась команда вида
// NNN-eval-… (числовой префикс требует сам протокол, см. BAD_PAYLOAD_ID).
// Событие ingest несёт и identity сессии, и activityId, из которого читается
// sessionScopeKey.
async function latestEvalSession(client) {
  const { rows } = await client.query(
    `SELECT payload_json::jsonb#>>'{session,providerId}' AS provider_id,
            payload_json::jsonb#>>'{session,sessionKey}' AS session_key,
            split_part(payload_json::jsonb->>'activityId', ':', 2) AS session_scope_key,
            max(id) AS last_event_id,
            count(*) AS ingested_count
       FROM events
      WHERE workspace_id = $1
        AND type = 'activity.v2.command.ingested'
        AND payload_json::jsonb->>'commandId' ~ '^[0-9]{3,}-eval-'
      GROUP BY 1, 2, 3
      ORDER BY last_event_id DESC
      LIMIT 1`,
    [WORKSPACE_ID]
  );
  const row = rows[0];
  if (!row?.provider_id || !row?.session_key) return null;
  return {
    providerId: row.provider_id,
    sessionKey: row.session_key,
    sessionScopeKey: row.session_scope_key || '',
    ingestedCount: Number(row.ingested_count || 0)
  };
}

async function domSnapshotStats(client, sessionScopeKey) {
  const { rows } = await client.query(
    `SELECT count(*)::int AS snapshots,
            coalesce(sum((payload_json::jsonb->>'chars')::int), 0)::int AS chars,
            count(*) FILTER (WHERE payload_json::jsonb->>'stage' = 'confirm')::int AS confirm_stage
       FROM events
      WHERE workspace_id = $1
        AND type = 'eval.dom.snapshot'
        AND payload_json::jsonb->>'sessionScopeKey' = $2`,
    [WORKSPACE_ID, sessionScopeKey]
  );
  return rows[0] || { snapshots: 0, chars: 0, confirm_stage: 0 };
}

// IT-284: у Delivery одна схема id — `delivery:<activityId>`. Когда писателей
// было двое, один логический отчёт получал две строки, и confirm попадал не в
// ту. Любая строка вне канонической схемы или второй Delivery на один Activity
// — регрессия того среза, поэтому счётчик идёт прямо в отчёт прогона.
async function duplicateDeliveryStats(client) {
  const { rows } = await client.query(
    `SELECT
       count(*) FILTER (
         WHERE id <> 'delivery:' || (data_json::jsonb->>'activityId')
       )::int AS legacy_scheme,
       (
         SELECT coalesce(sum(extra), 0)::int FROM (
           SELECT count(*) - 1 AS extra
             FROM records
            WHERE workspace_id = $1 AND kind = 'delivery'
            GROUP BY data_json::jsonb->>'activityId'
           HAVING count(*) > 1
         ) AS duplicates
       ) AS duplicate_rows,
       count(*)::int AS total
     FROM records
    WHERE workspace_id = $1 AND kind = 'delivery'`,
    [WORKSPACE_ID]
  );
  const row = rows[0] || {};
  return {
    legacyScheme: Number(row.legacy_scheme || 0),
    duplicateRows: Number(row.duplicate_rows || 0),
    total: Number(row.total || 0)
  };
}

function timelineMs(activity = {}, stage = '') {
  const entry = (Array.isArray(activity.timeline) ? activity.timeline : [])
    .filter((item) => String(item?.stage || '') === stage)
    .at(-1);
  return Number(entry?.atMs || 0) || 0;
}

function eventMs(events = [], type = '') {
  const entry = (Array.isArray(events) ? events : [])
    .filter((item) => String(item?.type || '') === type)
    .at(-1);
  const at = entry?.at || entry?.payload?.at || null;
  const ms = at ? Date.parse(at) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function deliveryConfirmed(inspect = {}) {
  return String(inspect.delivery?.status || '') === 'confirmed';
}

function stepOutcome(step = {}, inspect = null) {
  if (!inspect) {
    return {
      id: step.id,
      found: false,
      pass: step.optional === true,
      note: step.optional === true ? 'необязательный шаг не выполнялся' : 'команда не найдена в Gate',
      executionStatus: null,
      deliveryStatus: null,
      executionMs: null,
      deliveryMs: null
    };
  }

  const activity = inspect.activity || {};
  const events = inspect.events || [];
  const executionStatus = String(activity.executionStatus || '');
  const confirmed = deliveryConfirmed(inspect);
  const reportText = String(inspect.delivery?.text || '');
  const files = Array.isArray(inspect.delivery?.files) ? inspect.delivery.files : [];

  const problems = [];
  if (executionStatus !== step.expect) problems.push(`executionStatus=${executionStatus || '(нет)'}, ожидался ${step.expect}`);
  if (!confirmed) problems.push(`отчёт не подтверждён (delivery=${inspect.delivery?.status || '(нет)'})`);
  if (step.expectHint === true && !reportText.includes('Правильный шаблон')) {
    problems.push('в failure-отчёте нет подсказки с шаблоном команды');
  }
  if (step.expectFiles === true && !files.length) problems.push('в отчёте нет вложения');

  const ingestedMs = timelineMs(activity, 'ingested');
  const settledMs = timelineMs(activity, `execution.${executionStatus}`);
  const confirmedMs = eventMs(events, 'activity.v2.delivery.confirmed');

  return {
    id: step.id,
    found: true,
    pass: problems.length === 0,
    note: problems.join('; '),
    executionStatus,
    deliveryStatus: inspect.delivery?.status || null,
    reportChars: reportText.length,
    fileCount: files.length,
    executionMs: ingestedMs && settledMs ? settledMs - ingestedMs : null,
    deliveryMs: settledMs && confirmedMs ? confirmedMs - settledMs : null
  };
}

async function inspectStep(step, { token, query }) {
  const inspect = await gate(
    `/api/v2/inspect?commandId=${encodeURIComponent(step.id)}&${query.toString()}`,
    { token }
  );
  return stepOutcome(step, inspect.ok ? inspect.data : null);
}

function renderReport({ session, scenario, outcomes, snapshots, deliveries, generatedAt }) {
  const passed = outcomes.filter((item) => item.pass).length;
  const lines = [
    '# Отчёт прогона eval-лаборатории',
    '',
    `- сгенерирован: ${generatedAt}`,
    `- воркспейс: ${WORKSPACE_ID}`,
    `- сессия: ${session.providerId} · ${session.sessionKey}`,
    `- sessionScopeKey: ${session.sessionScopeKey}`,
    `- шагов пройдено: ${passed}/${outcomes.length}`,
    `- DOM-снапшотов: ${snapshots.snapshots} (${snapshots.chars} символов, из них после confirm: ${snapshots.confirm_stage})`,
    `- delivery-строк: ${deliveries.total}, дублей: ${deliveries.duplicateRows}, вне канонической схемы id: ${deliveries.legacyScheme} (0 и 0 — здоровое состояние)`,
    '',
    '| шаг | ожидание | статус | отчёт | исполнение, мс | доставка, мс | замечание |',
    '| --- | --- | --- | --- | --- | --- | --- |'
  ];
  for (const step of scenario.steps) {
    const outcome = outcomes.find((item) => item.id === step.id) || {};
    lines.push([
      '',
      `\`${step.id}\``,
      step.expect + (step.optional ? ' (необязательный)' : ''),
      outcome.pass ? 'pass' : 'FAIL',
      outcome.found ? `${outcome.deliveryStatus || '—'} · ${outcome.reportChars || 0} симв.${outcome.fileCount ? ` · вложений: ${outcome.fileCount}` : ''}` : '—',
      outcome.executionMs == null ? '—' : String(outcome.executionMs),
      outcome.deliveryMs == null ? '—' : String(outcome.deliveryMs),
      outcome.note || '',
      ''
    ].join(' | ').trim());
  }
  lines.push('', 'Снапшоты транскрипта лежат во вложениях Gate; ссылки — в событиях `eval.dom.snapshot`.', '');
  return lines.join('\n');
}

// Сценарий живёт в двух видах: прозой для агента (AGENTS.md) и машинно для
// чекера (eval-scenario.json). Этот тест не даёт им разойтись и работает без
// какой-либо живой системы.
test('сценарий эвал-полигона совпадает в AGENTS.md и eval-scenario.json', () => {
  const scenario = readScenario();
  const agentsMd = fs.readFileSync(AGENTS_MD_PATH, 'utf8');

  assert.equal(scenario.workspaceId, WORKSPACE_ID);
  assert.ok(scenario.steps.length >= 10, 'сценарий должен покрывать весь протокол');
  assert.equal(scenario.steps.at(-1).id, scenario.markerCommandId);

  for (const step of scenario.steps) {
    assert.ok(agentsMd.includes(step.id), `AGENTS.md не описывает шаг ${step.id}`);
  }
  const declaredIds = new Set(scenario.steps.map((step) => step.id));
  for (const id of agentsMd.match(/\d{3,}-eval-[a-z0-9-]+/g) || []) {
    assert.ok(declaredIds.has(id), `AGENTS.md упоминает шаг ${id}, которого нет в eval-scenario.json`);
  }

  // Boot-пакет обрезает AGENTS.md на 3000 символах — сценарий обязан влезать
  // целиком, иначе агент не увидит последние шаги.
  assert.ok(agentsMd.length < 3000, `AGENTS.md должен быть короче 3000 символов, сейчас ${agentsMd.length}`);
});

test('живой прогон эвал-полигона проходит весь конвейер', async (t) => {
  const token = gateToken();
  if (!token) {
    t.skip('data/auth.json без токена: Gate локально не настроен');
    return;
  }
  if (!(await gateReachable(token))) {
    t.skip(`Gate недоступен на ${GATE_URL}`);
    return;
  }

  const client = await connectPostgres();
  if (!client) {
    t.skip('Postgres недоступен для чекера');
    return;
  }

  try {
    const session = await latestEvalSession(client);
    if (!session) {
      t.skip('в базе нет ни одной eval-сессии: прогон ещё не выполнялся');
      return;
    }

    const scenario = readScenario();
    const identity = { providerId: session.providerId, sessionKey: session.sessionKey };
    const query = new URLSearchParams(identity);
    const outcomes = [];
    for (const step of scenario.steps) {
      const outcome = await inspectStep(step, { token, query });
      // AGENTS.md разрешает повтор упавшего шага с id <id>-retry — засчитываем
      // его так же, как первую попытку, иначе чекер противоречит сценарию.
      if (!outcome.pass) {
        const retry = await inspectStep({ ...step, id: `${step.id}-retry` }, { token, query });
        if (retry.pass) {
          outcomes.push({ ...retry, id: step.id, note: `прошёл со второй попытки (${retry.id})` });
          continue;
        }
      }
      outcomes.push(outcome);
    }

    const snapshots = await domSnapshotStats(client, session.sessionScopeKey);
    const deliveries = await duplicateDeliveryStats(client);
    const generatedAt = new Date().toISOString();
    const passed = outcomes.filter((item) => item.pass).length;

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(
      REPORT_PATH,
      renderReport({ session, scenario, outcomes, snapshots, deliveries, generatedAt }),
      'utf8'
    );

    const emitted = await gate('/api/events', {
      method: 'POST',
      token,
      body: {
        ...identity,
        type: 'eval.run.result',
        payload: {
          sessionScopeKey: session.sessionScopeKey,
          steps: outcomes.length,
          passed,
          failed: outcomes.length - passed,
          markerCommandId: scenario.markerCommandId,
          domSnapshots: snapshots.snapshots,
          deliveryRows: deliveries.total,
          duplicateDeliveries: deliveries.duplicateRows,
          legacySchemeDeliveries: deliveries.legacyScheme,
          reportPath: path.relative(ROOT_DIR, REPORT_PATH),
          outcomes,
          generatedAt
        }
      }
    });
    assert.equal(emitted.status, 201, `Gate не принял событие eval.run.result: ${emitted.text}`);

    const failures = outcomes.filter((item) => !item.pass);
    assert.deepEqual(
      failures.map((item) => `${item.id}: ${item.note}`),
      [],
      `отчёт прогона: ${path.relative(ROOT_DIR, REPORT_PATH)}`
    );

    assert.equal(
      `дублей: ${deliveries.duplicateRows}, вне схемы: ${deliveries.legacyScheme}`,
      'дублей: 0, вне схемы: 0',
      'Delivery обязана быть одна на Activity и жить в канонической схеме id'
    );

    const marker = outcomes.find((item) => item.id === scenario.markerCommandId);
    assert.ok(marker?.found, 'прогон не дошёл до команды-маркера конца');
  } finally {
    await client.end().catch(() => {});
  }
});
