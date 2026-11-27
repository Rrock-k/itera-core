'use strict';

const { HttpError } = require('./util');

const OBSERVABILITY_CHECK_IDS = Object.freeze(['gate', 'postgres', 'runner', 'preview']);
const OBSERVABILITY_CHECK_ID_SET = new Set(OBSERVABILITY_CHECK_IDS);

function normalizeObservabilityChecks(value, fieldName = 'observability', configPath = 'workspace config') {
  if (value === undefined || value === null || value === false) return [];
  if (!Array.isArray(value)) {
    throw new HttpError(
      500,
      `${fieldName} must be an array in ${configPath}.`,
      { fieldName, supported: OBSERVABILITY_CHECK_IDS },
      'WORKSPACE_OBSERVABILITY_INVALID'
    );
  }

  const checks = [...new Set(value.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean))];
  const unsupported = checks.filter((check) => !OBSERVABILITY_CHECK_ID_SET.has(check));
  if (unsupported.length) {
    throw new HttpError(
      500,
      `${fieldName} contains unsupported checks in ${configPath}: ${unsupported.join(', ')}.`,
      { fieldName, unsupported, supported: OBSERVABILITY_CHECK_IDS },
      'WORKSPACE_OBSERVABILITY_INVALID'
    );
  }
  return checks;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function checkError(id, error, latencyMs = null) {
  return {
    id,
    ok: false,
    status: 'error',
    ...(latencyMs === null ? {} : { latencyMs }),
    error: {
      code: error?.code || null,
      message: String(error?.message || error || 'Unknown error').slice(0, 500)
    }
  };
}

async function postgresObservability(store) {
  const startedAt = Date.now();
  try {
    const stateStore = store?.stateStore;
    if (!stateStore || typeof stateStore.withClient !== 'function' || !stateStore.schema) {
      throw new Error('PostgreSQL state store is unavailable.');
    }
    const result = await stateStore.withClient((client) => client.query(`
      SELECT
        current_database() AS database,
        pg_database_size(current_database())::text AS database_bytes,
        stats.relation_bytes,
        stats.live_rows
      FROM (
        SELECT
          COALESCE(SUM(pg_total_relation_size(relid)), 0)::bigint::text AS relation_bytes,
          COALESCE(SUM(n_live_tup), 0)::bigint::text AS live_rows
        FROM pg_stat_user_tables
        WHERE schemaname = $1
      ) stats
    `, [stateStore.schema]));
    const row = result.rows[0] || {};
    return {
      id: 'postgres',
      ok: true,
      status: 'ok',
      latencyMs: Date.now() - startedAt,
      database: row.database || null,
      databaseBytes: finiteNumber(row.database_bytes),
      relationBytes: finiteNumber(row.relation_bytes),
      liveRows: finiteNumber(row.live_rows),
      pool: {
        total: finiteNumber(stateStore.pool?.totalCount),
        idle: finiteNumber(stateStore.pool?.idleCount),
        waiting: finiteNumber(stateStore.pool?.waitingCount)
      }
    };
  } catch (error) {
    return checkError('postgres', error, Date.now() - startedAt);
  }
}

async function runnerObservability(runnerClient, workspace) {
  const startedAt = Date.now();
  try {
    if (!runnerClient || typeof runnerClient.describeWorkspaceRunner !== 'function') {
      throw new Error('Project runner client is unavailable.');
    }
    const description = await runnerClient.describeWorkspaceRunner(workspace);
    return {
      description,
      latencyMs: Date.now() - startedAt
    };
  } catch (error) {
    return {
      description: null,
      latencyMs: Date.now() - startedAt,
      error
    };
  }
}

function gateObservability(gateRuntimeState) {
  const runtime = typeof gateRuntimeState === 'function' ? gateRuntimeState() : {};
  const memory = process.memoryUsage();
  const restartRequired = runtime?.restartRequired === true;
  return {
    id: 'gate',
    ok: !restartRequired,
    status: restartRequired ? 'restart-required' : 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    rssBytes: finiteNumber(memory.rss),
    heapUsedBytes: finiteNumber(memory.heapUsed),
    restartRequired,
    changedFiles: Array.isArray(runtime?.changedFiles) ? runtime.changedFiles.slice(0, 20) : []
  };
}

function runnerCheck(observation) {
  if (observation.error) return checkError('runner', observation.error, observation.latencyMs);
  const health = observation.description?.health || {};
  return {
    id: 'runner',
    ok: health.ok === true,
    status: String(health.status || 'unknown'),
    latencyMs: observation.latencyMs,
    activeTerminalJobs: finiteNumber(health.runner?.lifecycle?.activeTerminalJobCount),
    restartPending: health.runner?.lifecycle?.restartPending === true,
    error: health.error ? { code: null, message: String(health.error).slice(0, 500) } : null
  };
}

function previewCheck(observation) {
  if (observation.error) return checkError('preview', observation.error, observation.latencyMs);
  const description = observation.description || {};
  if (description.app?.enabled !== true) {
    return {
      id: 'preview',
      ok: true,
      status: 'disabled'
    };
  }
  const app = description.appStatus || {};
  const status = String(app.state || 'unknown');
  return {
    id: 'preview',
    ok: app.ok === true && status === 'running',
    status,
    lastError: app.lastError || app.error || null
  };
}

async function collectWorkspaceObservability({
  workspaceRegistry,
  runnerClient,
  store,
  workspaceId,
  gateRuntimeState
} = {}) {
  const workspace = workspaceRegistry.get(workspaceId);
  const configured = normalizeObservabilityChecks(
    workspace.observability,
    `workspace ${workspace.id} observability`,
    workspaceRegistry.configPath || 'workspace config'
  );
  if (!configured.length) return null;

  const needsRunner = configured.includes('runner') || configured.includes('preview');
  const [postgres, runner] = await Promise.all([
    configured.includes('postgres') ? postgresObservability(store) : Promise.resolve(null),
    needsRunner ? runnerObservability(runnerClient, workspace) : Promise.resolve(null)
  ]);

  const checks = configured.map((id) => {
    if (id === 'gate') return gateObservability(gateRuntimeState);
    if (id === 'postgres') return postgres;
    if (id === 'runner') return runnerCheck(runner);
    return previewCheck(runner);
  });

  return {
    schema: 'itera.observability.v1',
    workspaceId: workspace.id,
    generatedAt: new Date().toISOString(),
    ok: checks.every((check) => check?.ok === true),
    checks
  };
}

function formatBytes(value) {
  const bytes = finiteNumber(value);
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 'B';
  for (const next of units) {
    size /= 1024;
    unit = next;
    if (size < 1024) break;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${unit}`;
}

function observabilityLine(check = {}) {
  if (check.id === 'gate') {
    return `gate: ${check.status} · uptime ${check.uptimeSeconds}s · rss ${formatBytes(check.rssBytes)}`;
  }
  if (check.id === 'postgres') {
    if (!check.ok) return `postgres: error · ${check.error?.message || 'unavailable'}`;
    return `postgres: ok · ${check.latencyMs}ms · db ${formatBytes(check.databaseBytes)} · relations ${formatBytes(check.relationBytes)} · rows ~${check.liveRows}`;
  }
  if (check.id === 'runner') {
    const jobs = Number(check.activeTerminalJobs || 0);
    return `runner: ${check.status}${check.latencyMs === undefined ? '' : ` · ${check.latencyMs}ms`} · active jobs ${jobs}`;
  }
  return `preview: ${check.status}${check.lastError ? ` · ${String(check.lastError).slice(0, 240)}` : ''}`;
}

function observabilityText(report = null) {
  if (!report || !Array.isArray(report.checks) || !report.checks.length) return '';
  return [
    'ITERA_OBSERVABILITY_V1',
    `workspace: ${report.workspaceId}`,
    ...report.checks.map(observabilityLine),
    `generatedAt: ${report.generatedAt}`,
    'END_ITERA_OBSERVABILITY'
  ].join('\n');
}

module.exports = {
  OBSERVABILITY_CHECK_IDS,
  collectWorkspaceObservability,
  normalizeObservabilityChecks,
  observabilityText
};
