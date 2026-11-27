'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  collectWorkspaceObservability,
  normalizeObservabilityChecks,
  observabilityText
} = require('../src/observability');

test('observability checks are explicit and reject unknown ids', () => {
  assert.deepEqual(
    normalizeObservabilityChecks(['gate', 'postgres', 'gate'], 'observability', 'test'),
    ['gate', 'postgres']
  );
  assert.throws(
    () => normalizeObservabilityChecks(['shell'], 'observability', 'test'),
    (error) => error.code === 'WORKSPACE_OBSERVABILITY_INVALID'
  );
});

test('collector reads configured canonical sources once and renders a compact report', async () => {
  let postgresQueries = 0;
  let runnerReads = 0;
  const workspace = {
    id: 'demo',
    observability: ['gate', 'postgres', 'runner', 'preview'],
    runner: {
      mode: 'container',
      app: { enabled: true }
    }
  };
  const report = await collectWorkspaceObservability({
    workspaceRegistry: {
      configPath: 'config/workspaces.json',
      get(id) {
        assert.equal(id, 'demo');
        return workspace;
      }
    },
    store: {
      stateStore: {
        schema: 'public',
        pool: { totalCount: 3, idleCount: 2, waitingCount: 0 },
        async withClient(operation) {
          return operation({
            async query(sql, params) {
              postgresQueries += 1;
              assert.match(sql, /pg_database_size/);
              assert.deepEqual(params, ['public']);
              return {
                rows: [{
                  database: 'itera',
                  database_bytes: '2048',
                  relation_bytes: '1024',
                  live_rows: '42'
                }]
              };
            }
          });
        }
      }
    },
    runnerClient: {
      async describeWorkspaceRunner(value) {
        runnerReads += 1;
        assert.equal(value, workspace);
        return {
          app: { enabled: true },
          appStatus: { ok: true, state: 'running', lastError: null },
          health: {
            ok: true,
            status: 'running',
            runner: {
              lifecycle: {
                activeTerminalJobCount: 2,
                restartPending: false
              }
            }
          }
        };
      }
    },
    workspaceId: 'demo',
    gateRuntimeState() {
      return { restartRequired: false, changedFiles: [] };
    }
  });

  assert.equal(postgresQueries, 1);
  assert.equal(runnerReads, 1);
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.map((check) => check.id), ['gate', 'postgres', 'runner', 'preview']);
  assert.equal(report.checks[1].databaseBytes, 2048);
  assert.equal(report.checks[2].activeTerminalJobs, 2);

  const text = observabilityText(report);
  assert.match(text, /^ITERA_OBSERVABILITY_V1/m);
  assert.match(text, /postgres: ok/);
  assert.match(text, /runner: running/);
  assert.match(text, /preview: running/);
  assert.match(text, /END_ITERA_OBSERVABILITY$/);
});

test('unconfigured workspace produces no periodic observability block', async () => {
  const report = await collectWorkspaceObservability({
    workspaceRegistry: {
      configPath: 'config/workspaces.json',
      get() {
        return { id: 'demo', observability: [] };
      }
    },
    workspaceId: 'demo'
  });
  assert.equal(report, null);
  assert.equal(observabilityText(report), '');
});
