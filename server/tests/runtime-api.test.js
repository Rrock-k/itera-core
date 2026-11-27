'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = null;
    this.headers = new Map();
    this.chunks = [];
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    callback();
  }

  get body() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function makeRequest(pathname, { method = 'GET', body = null } = {}) {
  const payload = body === null ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url: pathname,
    headers: {
      host: '127.0.0.1:17373',
      authorization: 'Bearer test',
      'content-type': 'application/json'
    },
    [Symbol.asyncIterator]: async function* iterate() {
      for (const chunk of payload) yield chunk;
    }
  };
}

function runtimeFixture() {
  const calls = [];
  const events = [];
  const binding = {
    workspaceId: 'demo',
    providerId: 'chatgpt',
    sessionKey: 'chatgpt.com/c/runtime-test'
  };
  const runtimeState = (action) => ({
    ok: true,
    schema: 'itera.runtime.v1',
    workspaceId: 'demo',
    target: 'container',
    action,
    state: 'ready',
    managed: true,
    actions: ['ensure', 'start', 'stop', 'restart', 'status'],
    preview: { kind: 'app', ready: true, url: null },
    runner: { reachable: true, status: 'running', containerName: 'itera-project-demo' },
    logs: [],
    error: null
  });

  return {
    calls,
    events,
    runtime: {
      auth: {
        assertAuthorized() {}
      },
      registry: { listPublic: () => [] },
      workspaceRegistry: {
        get(id) {
          assert.equal(id, 'demo');
          return { id: 'demo', preview: { public: false }, runner: { mode: 'container' } };
        },
        listPublic: () => []
      },
      sessionBindings: {
        resolve(session) {
          calls.push(['resolve', session.providerId, session.sessionKey]);
          return session.providerId === binding.providerId && session.sessionKey === binding.sessionKey
            ? binding
            : null;
        },
        list: () => []
      },
      store: {
        async emit(type, payload) {
          const event = { id: events.length + 1, type, payload };
          events.push(event);
          return event;
        }
      },
      engine: {},
      runnerClient: {},
      runtimeOrchestrator: {
        async status(workspaceId) {
          calls.push(['status', workspaceId]);
          return runtimeState('status');
        },
        async ensure(workspaceId) {
          calls.push(['ensure', workspaceId]);
          return runtimeState('ensure');
        },
        async execute(workspaceId, action) {
          calls.push(['execute', workspaceId, action]);
          return runtimeState(action);
        },
        async claim(workspaceId, clientId) {
          calls.push(['claim', workspaceId, clientId]);
          return {
            ok: true,
            workspaceId,
            target: 'webcontainer',
            clientId,
            runtime: {
              ...runtimeState('status'),
              target: 'webcontainer',
              state: 'waiting_for_client',
              generation: 3,
              desired: 'ready',
              preview: { kind: 'browser', ready: false, url: null }
            },
            command: {
              id: 'runtime-command:demo:3',
              action: 'start',
              generation: 3,
              createdAt: '2026-07-13T21:00:00.000Z'
            }
          };
        },
        async report(workspaceId, report) {
          calls.push(['report', workspaceId, report]);
          return {
            ...runtimeState('report'),
            target: 'webcontainer',
            state: 'ready',
            generation: 3,
            desired: 'ready',
            preview: {
              kind: 'browser',
              ready: true,
              url: 'https://preview.example.test/'
            },
            client: {
              id: report.clientId,
              observedAt: '2026-07-13T21:00:01.000Z'
            }
          };
        }
      }
    }
  };
}

const identityQuery = 'providerId=chatgpt&sessionKey=chatgpt.com%2Fc%2Fruntime-test';
const identityBody = {
  providerId: 'chatgpt',
  sessionKey: 'chatgpt.com/c/runtime-test'
};

test('GET runtime resolves the bound workspace and returns normalized orchestrator state', async () => {
  const { runtime, calls } = runtimeFixture();
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest(`/api/v2/runtime?${identityQuery}`), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(body.workspaceId, 'demo');
  assert.equal(body.runtime.target, 'container');
  assert.equal(body.runtime.state, 'ready');
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['status', 'demo']
  ]);
});

test('POST runtime routes lifecycle actions through one orchestrator entry point', async () => {
  const { runtime, calls, events } = runtimeFixture();
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/v2/runtime', {
    method: 'POST',
    body: { ...identityBody, action: 'restart' }
  }), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.runtime.action, 'restart');
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['execute', 'demo', 'restart']
  ]);
  const event = events.find((item) => item.type === 'runtime.action.completed');
  assert.equal(event.payload.workspaceId, 'demo');
  assert.equal(event.payload.action, 'restart');
  assert.equal(event.payload.target, 'container');
  assert.equal(event.payload.state, 'ready');
});

test('POST runtime bridge claim returns the current Gate-owned generation command', async () => {
  const { runtime, calls } = runtimeFixture();
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/v2/runtime/bridge/claim', {
    method: 'POST',
    body: {
      ...identityBody,
      clientId: 'extension-next:controller-test'
    }
  }), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.target, 'webcontainer');
  assert.equal(body.runtime.generation, 3);
  assert.equal(body.command.id, 'runtime-command:demo:3');
  assert.equal(body.command.action, 'start');
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['claim', 'demo', 'extension-next:controller-test']
  ]);
});

test('POST runtime bridge report updates observed state and audits metadata only', async () => {
  const { runtime, calls, events } = runtimeFixture();
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/v2/runtime/bridge/report', {
    method: 'POST',
    body: {
      ...identityBody,
      clientId: 'extension-next:controller-test',
      generation: 3,
      commandId: 'runtime-command:demo:3',
      state: 'ready',
      previewUrl: 'https://preview.example.test/',
      logs: [{ stream: 'stdout', text: 'ready' }]
    }
  }), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.workspaceId, 'demo');
  assert.equal(body.runtime.target, 'webcontainer');
  assert.equal(body.runtime.state, 'ready');
  assert.equal(body.runtime.preview.ready, true);
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['report', 'demo', {
      clientId: 'extension-next:controller-test',
      generation: 3,
      commandId: 'runtime-command:demo:3',
      state: 'ready',
      previewUrl: 'https://preview.example.test/',
      logs: [{ stream: 'stdout', text: 'ready' }],
      error: undefined
    }]
  ]);

  const event = events.find((item) => item.type === 'runtime.browser.reported');
  assert.equal(event.payload.workspaceId, 'demo');
  assert.equal(event.payload.generation, 3);
  assert.equal(event.payload.state, 'ready');
  assert.equal(event.payload.previewReady, true);
  assert.equal(event.payload.clientId, 'extension-next:controller-test');
  assert.equal(event.payload.previewUrl, undefined);
  assert.equal(event.payload.logs, undefined);
});

test('POST runtime preview returns the reported browser URL without a container path', async () => {
  const { runtime, calls, events } = runtimeFixture();
  runtime.runtimeOrchestrator.ensure = async (workspaceId) => {
    calls.push(['ensure', workspaceId]);
    return {
      ok: true,
      schema: 'itera.runtime.v1',
      workspaceId,
      target: 'webcontainer',
      action: 'ensure',
      state: 'ready',
      desired: 'ready',
      generation: 4,
      managed: true,
      actions: ['ensure', 'start', 'stop', 'restart', 'status'],
      preview: {
        kind: 'browser',
        ready: true,
        url: 'https://preview.example.test/'
      },
      logs: [],
      error: null
    };
  };
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/v2/runtime/preview', {
    method: 'POST',
    body: identityBody
  }), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.runtime.target, 'webcontainer');
  assert.deepEqual(body.preview, {
    kind: 'browser',
    ready: true,
    pending: false,
    url: 'https://preview.example.test/'
  });
  assert.equal(body.preview.path, undefined);
  assert.equal(body.preview.expiresAt, undefined);
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['ensure', 'demo']
  ]);

  const event = events.find((item) => item.type === 'runtime.preview.issued');
  assert.equal(event.payload.workspaceId, 'demo');
  assert.equal(event.payload.target, 'webcontainer');
  assert.equal(event.payload.previewKind, 'browser');
  assert.equal(event.payload.previewReady, true);
  assert.equal(event.payload.expiresAt, undefined);
  assert.equal(event.payload.ttlMs, undefined);
  assert.equal(event.payload.url, undefined);
});

test('POST runtime preview keeps delegated requested state pending without URL or Gate path', async () => {
  const { runtime, calls, events } = runtimeFixture();
  runtime.runtimeOrchestrator.ensure = async (workspaceId) => {
    calls.push(['ensure', workspaceId]);
    return {
      ok: true,
      schema: 'itera.runtime.v1',
      workspaceId,
      target: 'delegated',
      action: 'ensure',
      state: 'requested',
      managed: true,
      actions: ['ensure', 'restart', 'status'],
      preview: {
        kind: 'external',
        ready: false,
        url: 'https://must-not-leak.example.test/'
      },
      runner: { provider: 'arena', projectId: 'arena-demo' },
      logs: [],
      error: 'Preview refresh was requested, but a new serving generation was not confirmed before timeout.'
    };
  };
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/v2/runtime/preview', {
    method: 'POST',
    body: identityBody
  }), response);
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.runtime.target, 'delegated');
  assert.equal(body.runtime.state, 'requested');
  assert.deepEqual(body.preview, {
    kind: 'external',
    ready: false,
    pending: true,
    url: null
  });
  assert.equal(body.preview.path, undefined);
  assert.equal(body.preview.expiresAt, undefined);
  assert.deepEqual(calls, [
    ['resolve', 'chatgpt', 'chatgpt.com/c/runtime-test'],
    ['ensure', 'demo']
  ]);

  const event = events.find((item) => item.type === 'runtime.preview.issued');
  assert.equal(event.payload.target, 'delegated');
  assert.equal(event.payload.state, 'requested');
  assert.equal(event.payload.previewKind, 'external');
  assert.equal(event.payload.previewReady, false);
  assert.equal(event.payload.expiresAt, undefined);
  assert.equal(event.payload.ttlMs, undefined);
});

test('POST runtime preview rejects a private container workspace', async () => {
  const { runtime } = runtimeFixture();
  await assert.rejects(
    () => handleRequest(runtime, makeRequest('/api/v2/runtime/preview', {
      method: 'POST',
      body: identityBody
    }), new MockResponse()),
    (error) => error.code === 'PREVIEW_NOT_PUBLIC' && error.status === 404
  );
});
test('POST runtime preview returns one stable URL for an opted-in container workspace', async () => {
  const { runtime, events } = runtimeFixture();
  runtime.workspaceRegistry.get = (id) => {
    assert.equal(id, 'demo');
    return { id: 'demo', preview: { public: true }, runner: { mode: 'container' } };
  };
  const response = new MockResponse();
  const previousPublicUrl = process.env.ITERA_GATE_PUBLIC_URL;
  process.env.ITERA_GATE_PUBLIC_URL = 'https://tasks.ralph-arena.com';
  try {
    await handleRequest(runtime, makeRequest('/api/v2/runtime/preview', {
      method: 'POST',
      body: identityBody
    }), response);
  } finally {
    if (previousPublicUrl === undefined) delete process.env.ITERA_GATE_PUBLIC_URL;
    else process.env.ITERA_GATE_PUBLIC_URL = previousPublicUrl;
  }

  const body = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(body.preview.public, true);
  assert.equal(body.preview.path, '/preview/demo/');
  assert.equal(body.preview.shareUrl, 'https://tasks.ralph-arena.com/preview/demo/');
  assert.equal(body.preview.expiresAt, undefined);
  const event = events.find((item) => item.type === 'runtime.preview.issued');
  assert.equal(event.payload.expiresAt, undefined);
  assert.equal(event.payload.ttlMs, undefined);
});
