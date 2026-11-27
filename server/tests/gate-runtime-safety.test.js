'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { ChangeValidator } = require('../src/validator');
const {
  gateRuntimeCriticalFiles,
  validateGateRuntimeChange,
  validateGateRuntimeTree
} = require('../src/gate-runtime-safety');
const { finalizeWorkspaceCommandLifecycle, handleRequest, scheduleGateRestart } = require('../src/server');

function runtimeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-gate-runtime-safety-'));
  fs.mkdirSync(path.join(root, 'server/src/nested'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/core/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server/src/server.js'), "'use strict';\nconst ready = true;\n");
  fs.writeFileSync(path.join(root, 'server/src/nested/worker.js'), 'export const worker = true;\n');
  fs.writeFileSync(path.join(root, 'packages/core/src/index.js'), 'export const core = true;\n');
  return root;
}

function runtimeFor(root, overrides = {}) {
  return { validator: new ChangeValidator(), gateRuntimeRoot: root, ...overrides };
}

test('Gate runtime guard reuses ChangeValidator across nested critical JavaScript', () => {
  const root = runtimeRoot();
  assert.deepEqual(gateRuntimeCriticalFiles(root), [
    'packages/core/src/index.js',
    'server/src/nested/worker.js',
    'server/src/server.js'
  ]);
  assert.equal(validateGateRuntimeTree(runtimeFor(root)).ok, true);

  fs.writeFileSync(path.join(root, 'packages/core/src/index.js'), 'export const broken = ;\n');
  assert.throws(
    () => validateGateRuntimeTree(runtimeFor(root)),
    (error) => error.code === 'GATE_RUNTIME_SYNTAX_INVALID' &&
      /packages\/core\/src\/index\.js/.test(error.message) &&
      /\(1:\d+\)/.test(error.message)
  );
});

test('Gate runtime guard ignores other workspaces and non-critical files', () => {
  const root = runtimeRoot();
  fs.writeFileSync(path.join(root, 'server/src/server.js'), 'const broken = ;\n');
  const runtime = runtimeFor(root);

  assert.equal(validateGateRuntimeChange(runtime, 'ritmimi', ['server/src/server.js']).skipped, true);
  assert.equal(validateGateRuntimeChange(runtime, 'itera-core', ['README.md']).skipped, true);
  assert.throws(
    () => validateGateRuntimeChange(runtime, 'itera-core', ['server/src/server.js']),
    (error) => error.code === 'GATE_RUNTIME_SYNTAX_INVALID'
  );
});

test('workspace lifecycle blocks invalid Gate source before afterApply and accepts corrected source', async () => {
  const root = runtimeRoot();
  const before = { ok: true, head: 'head', fingerprint: 'before', entries: {} };
  const after = {
    ok: true,
    head: 'head',
    fingerprint: 'after',
    entries: { 'server/src/server.js': 'changed' }
  };
  let afterApplyCalls = 0;
  const runtime = runtimeFor(root, {
    workspaceRegistry: {
      get() { return { id: 'itera-core', runner: { mode: 'container' } }; }
    },
    runtimeOrchestrator: {
      async afterApply() {
        afterApplyCalls += 1;
        return { restarted: true };
      }
    }
  });
  const lifecycle = {
    skipped: false,
    before,
    adapter: { git: { async snapshot() { return after; } } }
  };

  fs.writeFileSync(path.join(root, 'server/src/server.js'), 'const broken = ;\n');
  await assert.rejects(
    () => finalizeWorkspaceCommandLifecycle(runtime, { workspaceId: 'itera-core' }, lifecycle),
    (error) => error.code === 'GATE_RUNTIME_SYNTAX_INVALID'
  );
  assert.equal(afterApplyCalls, 0);

  fs.writeFileSync(path.join(root, 'server/src/server.js'), "'use strict';\nconst corrected = true;\n");
  const result = await finalizeWorkspaceCommandLifecycle(runtime, { workspaceId: 'itera-core' }, lifecycle);
  assert.equal(result.changed, true);
  assert.deepEqual(result.paths, ['server/src/server.js']);
  assert.equal(afterApplyCalls, 1);
});

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
  }
  setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; }
  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }
  _write(chunk, _encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function healthRequest() {
  const request = new Readable({ read() { this.push(null); } });
  request.method = 'GET';
  request.url = '/api/health';
  request.headers = { host: '127.0.0.1:17373' };
  return request;
}

test('invalid Gate source blocks restart while the old Gate health route remains available', async () => {
  const root = runtimeRoot();
  fs.writeFileSync(path.join(root, 'server/src/server.js'), 'const broken = ;\n');
  let restartCalls = 0;
  const events = [];
  const runtime = runtimeFor(root, {
    restartGateProcess() { restartCalls += 1; },
    auth: { isPaired: true },
    workspaceRegistry: { listPublic() { return []; } },
    sessionBindings: { list() { return []; } },
    store: {
      async getRuntimeState(workspaceId) {
        return { schema: 'itera.runtime-state.v1', workspaceId, lastAppliedUpdate: null };
      },
      async emit(type, payload) {
        events.push({ type, payload });
        return { id: events.length, type, payload };
      }
    }
  });

  assert.equal(scheduleGateRestart(runtime, 0), false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(restartCalls, 0);
  assert.equal(events.some((event) => event.type === 'gate.restart.blocked'), true);

  const response = new MockResponse();
  await handleRequest(runtime, healthRequest(), response);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).ok, true);

  fs.writeFileSync(path.join(root, 'server/src/server.js'), "'use strict';\nconst corrected = true;\n");
  assert.equal(scheduleGateRestart(runtime, 0), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(restartCalls, 1);
});

test('automatic restart validates once before runner restarts and schedules the old Gate exit', async () => {
  const root = runtimeRoot();
  let validationCalls = 0;
  const validator = new ChangeValidator();
  const runtime = runtimeFor(root, {
    validator: {
      validateTextFile(filePath, content) {
        validationCalls += 1;
        return validator.validateTextFile(filePath, content);
      }
    },
    restartGateProcess() {},
    workspaceRegistry: { listPublic() { return []; } },
    store: { async emit() { return { id: 1 }; } }
  });

  assert.equal(scheduleGateRestart(runtime, 1000), true);
  assert.equal(validationCalls, 3);
  clearTimeout(runtime.gateRestartTimer);
  runtime.gateRestartTimer = null;
});
