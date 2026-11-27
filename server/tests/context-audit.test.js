'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { attachGateAutoRestart, gateSourceState, handleRequest } = require('../src/server');

test('Gate runtime fingerprint includes both boot configuration files', () => {
  const files = new Map(gateSourceState().files.map((file) => [file.path, file.sha256]));
  assert.match(files.get('config/projects.json') || '', /^[a-f0-9]{64}$/);
  assert.match(files.get('config/workspaces.json') || '', /^[a-f0-9]{64}$/);
});

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, _encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeRequest(method, pathname, body) {
  const request = new Readable({
    read() {
      if (body === undefined) this.push(null);
      else {
        this.push(JSON.stringify(body));
        this.push(null);
      }
    }
  });
  request.method = method;
  request.url = pathname;
  request.headers = {
    host: '127.0.0.1:17373',
    authorization: 'Bearer test',
    'content-type': 'application/json'
  };
  return request;
}

function makeRuntime() {
  const events = [];
  const binding = { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' };
  const tasks = [
    {
      id: 'task-context-audit',
      title: 'Context audit task',
      status: 'doing',
      origin: 'agent',
      notes: 'Verify task_queue context.',
      createdAt: '2026-07-11T20:00:00.000Z',
      updatedAt: '2026-07-11T21:00:00.000Z'
    },
    {
      id: 'task-background-audit',
      title: 'Background audit task',
      status: 'todo',
      origin: 'user',
      notes: '',
      createdAt: '2026-07-11T20:30:00.000Z',
      updatedAt: '2026-07-11T20:30:00.000Z'
    }
  ];
  const ideas = [{
    id: 'idea-context-audit',
    title: 'Context direction',
    messages: [{
      id: 'message-context-audit',
      role: 'user',
      text: 'Which path should we take?',
      createdAt: '2026-07-11T20:45:00.000Z',
      updatedAt: '2026-07-11T20:45:00.000Z'
    }]
  }];
  const projectContext = [{
    id: 'project-context',
    instruction: 'Keep the project architecture minimal.',
    updatedAt: '2026-07-11T20:50:00.000Z'
  }];
  const workspace = {
    id: 'itera-core',
    name: 'Itera Core',
    runner: { mode: 'container', http: { url: 'http://runner.test' } },
    allowed: ['src/**'],
    denied: ['secret/**'],
    maxFileBytes: 1234
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    workspaceId: 'itera-core',
    workspaceLabel: 'Itera Core',
    workspaceRootRelative: '.',
    allowed: workspace.allowed,
    denied: workspace.denied,
    maxFileBytes: workspace.maxFileBytes
  };

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      get: (workspaceId) => {
        assert.equal(workspaceId, 'itera-core');
        return workspace;
      },
      registryForWorkspace: (workspaceId) => {
        assert.equal(workspaceId, 'itera-core');
        return {
          get(projectId) {
            assert.equal(projectId, 'itera');
            return project;
          }
        };
      }
    },
    runnerClient: {
      async fileRead(runnerWorkspace, relativePath) {
        assert.equal(runnerWorkspace.id, workspace.id);
        assert.equal(runnerWorkspace.workspaceId, workspace.id);
        assert.equal(relativePath, 'src/a.js');
        const content = 'console.log("a");\n';
        return {
          path: relativePath,
          exists: true,
          content,
          bytes: Buffer.byteLength(content),
          hash: null
        };
      },
      async fetchSnapshot() {
        throw new Error('snapshot should not be called in this test');
      }
    },
    sessionBindings: {
      resolve: ({ provider, providerId, sessionKey }) => {
        const key = `${provider || providerId}:${sessionKey}`;
        return key === 'chatgpt:chat-1' ? binding : null;
      }
    },
    store: {
      async listRecords(workspaceId, kind) {
        assert.equal(workspaceId, 'itera-core');
        if (kind === 'task') return tasks;
        if (kind === 'idea') return ideas;
        if (kind === 'project_context') return projectContext;
        return [];
      },
      async getRuntimeState(workspaceId) {
        return { schema: 'itera.runtime-state.v1', workspaceId, lastAppliedUpdate: null };
      },
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null, at: new Date().toISOString() };
        events.push(event);
        return event;
      }
    },
    events
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

test('context route stores requested and responded audit events with request and response payloads', async () => {
  const runtime = makeRuntime();
  const result = await json(runtime, makeRequest('POST', '/api/context', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    projectId: 'itera',
    paths: ['src/a.js'],
    requestId: 'ctx-audit-1'
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.workspaceId, 'itera-core');
  assert.deepEqual(result.payload.requestedPaths, ['src/a.js']);
  assert.equal(result.payload.files[0].content, 'console.log("a");\n');
  assert.equal(result.payload.taskQueue.total, 2);
  assert.equal(result.payload.taskQueue.activeCount, 2);
  assert.equal(result.payload.taskQueue.nextPriorityTasks[0].id, 'task-context-audit');
  assert.equal(result.payload.taskQueue.nextPriorityTasks[0].title, 'Context audit task');
  assert.equal(result.payload.projectState.schema, 'itera.project-state.v2');
  assert.equal(result.payload.projectState.instruction, 'Keep the project architecture minimal.');
  assert.equal(result.payload.projectState.pendingIdeaMessages[0].ideaId, 'idea-context-audit');
  assert.equal(result.payload.projectState.pendingIdeaMessages[0].messageId, 'message-context-audit');
  assert.equal(result.payload.projectState.pendingIdeaMessages[0].message, 'Which path should we take?');
  assert.equal(result.payload.projectState.backgroundTasks[0].id, 'task-background-audit');
  assert.deepEqual(result.payload.sections, ['task_queue', 'project_state']);

  assert.deepEqual(runtime.events.map((event) => event.type), ['context.requested', 'context.responded']);
  const [requested, responded] = runtime.events;
  assert.equal(requested.payload.workspaceId, 'itera-core');
  assert.equal(requested.payload.kind, 'context');
  assert.equal(requested.payload.requestId, 'ctx-audit-1');
  assert.deepEqual(requested.payload.request.paths, ['src/a.js']);
  assert.equal(requested.payload.session.providerId, 'chatgpt');
  assert.equal(responded.payload.requestedEventId, requested.id);
  assert.equal(responded.payload.kind, 'context');
  assert.equal(responded.payload.success, true);
  assert.equal(responded.payload.response.files[0].content, 'console.log("a");\n');
  assert.deepEqual(responded.payload.response.requestedPaths, ['src/a.js']);
  assert.equal(responded.payload.response.taskQueue.total, 2);
  assert.equal(responded.payload.response.taskQueue.nextPriorityTasks[0].id, 'task-context-audit');
  assert.equal(responded.payload.response.projectState.instruction, 'Keep the project architecture minimal.');
  assert.equal(responded.payload.response.projectState.pendingIdeaMessages[0].ideaId, 'idea-context-audit');
  assert.equal(responded.payload.response.projectState.pendingIdeaMessages[0].messageId, 'message-context-audit');
  assert.equal(responded.payload.response.projectState.pendingIdeaMessages[0].message, 'Which path should we take?');
  assert.equal(responded.payload.response.projectState.backgroundTasks[0].id, 'task-background-audit');
  assert.deepEqual(responded.payload.response.sections, ['task_queue', 'project_state']);
});

test('runtime restart route acknowledges and schedules the Gate process restart', async () => {
  const runtime = makeRuntime();
  let restartCount = 0;
  runtime.restartGateProcess = () => {
    restartCount += 1;
  };

  const result = await json(runtime, makeRequest('POST', '/api/runtime/restart', {
    source: 'test-suite',
    reason: 'server-source-changed'
  }));

  assert.equal(result.response.statusCode, 202);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.restarting, true);
  assert.equal(result.payload.gateRuntime.schema, 'itera.gate-runtime.v1');
  assert.equal(runtime.events.at(-1).type, 'gate.restart.requested');
  assert.equal(runtime.events.at(-1).payload.reason, 'server-source-changed');
  assert.equal(restartCount, 0);

  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(restartCount, 1);
});

test('automatic Gate restart runs only after source mutations, waits for response completion, and dedupes finish and close', async () => {
  const runtime = makeRuntime();
  let restartCount = 0;
  runtime.restartGateProcess = () => {
    restartCount += 1;
  };
  runtime.validator = { validateTextFile() {} };
  runtime.gateRuntimeState = () => ({
    schema: 'itera.gate-runtime.v1',
    restartRequired: true,
    changedFiles: ['server/src/server.js']
  });

  const ignoredResponse = new MockResponse();
  assert.equal(attachGateAutoRestart(runtime, makeRequest('GET', '/api/health'), ignoredResponse, { delayMs: 10 }), false);
  ignoredResponse.emit('finish');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(restartCount, 0);

  const ingestRuntime = makeRuntime();
  ingestRuntime.gateRuntimeState = () => ({
    schema: 'itera.gate-runtime.v1',
    restartRequired: false,
    changedFiles: []
  });
  const ingestResponse = new MockResponse();
  assert.equal(
    attachGateAutoRestart(
      ingestRuntime,
      makeRequest('POST', '/api/v2/commands/ingest'),
      ingestResponse,
      { delayMs: 5 }
    ),
    true
  );
  assert.equal(
    attachGateAutoRestart(
      ingestRuntime,
      makeRequest('POST', '/api/v2/commands'),
      new MockResponse(),
      { delayMs: 5 }
    ),
    false
  );
  ingestResponse.emit('finish');

  const request = makeRequest('POST', '/api/edit');
  const response = new MockResponse();
  assert.equal(attachGateAutoRestart(runtime, request, response, { delayMs: 10 }), true);

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(restartCount, 0);
  assert.equal(runtime.events.some((event) => event.type === 'gate.restart.scheduled'), false);

  response.emit('finish');
  response.emit('close');

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(restartCount, 1);

  const scheduled = runtime.events.filter((event) => event.type === 'gate.restart.scheduled');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].payload.reason, 'server-source-changed');
  assert.equal(scheduled[0].payload.source, 'automatic-after-response');
  assert.equal(scheduled[0].payload.request.method, 'POST');
  assert.equal(scheduled[0].payload.request.pathname, '/api/edit');
  assert.deepEqual(scheduled[0].payload.gateRuntime.changedFiles, ['server/src/server.js']);

  const matchingRuntime = makeRuntime();
  let matchingRestartCount = 0;
  matchingRuntime.restartGateProcess = () => {
    matchingRestartCount += 1;
  };
  matchingRuntime.gateRuntimeState = () => ({
    schema: 'itera.gate-runtime.v1',
    restartRequired: false,
    changedFiles: []
  });

  const matchingResponse = new MockResponse();
  attachGateAutoRestart(
    matchingRuntime,
    makeRequest('POST', '/api/edit'),
    matchingResponse,
    { delayMs: 5 }
  );
  matchingResponse.emit('finish');

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(matchingRestartCount, 0);
  assert.equal(matchingRuntime.events.some((event) => event.type === 'gate.restart.scheduled'), false);
});