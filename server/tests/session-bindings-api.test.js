'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const { handleRequest } = require('../src/server');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = new Map();
    this.statusCode = null;
    this.body = '';
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, encoding, callback) {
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
  const bindings = new Map();
  const events = [];
  const keyFor = ({ provider, providerId, sessionKey }) => `${provider || providerId}:${sessionKey}`;

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: { listPublic: () => [{ id: 'itera-core' }, { id: 'demo' }] },
    sessionBindings: {
      list: () => Array.from(bindings.values()),
      resolve: (input) => bindings.get(keyFor(input)) || null,
      async bind({ provider, providerId, sessionKey, workspaceId }) {
        const binding = { providerId: provider || providerId, sessionKey, workspaceId, primary: false, auto: true };
        bindings.set(`${provider || providerId}:${sessionKey}`, binding);
        return binding;
      },
      async rebind({ provider, providerId, sessionKey, workspaceId }) {
        const existing = bindings.get(`${provider || providerId}:${sessionKey}`) || {};
        const binding = { ...existing, providerId: provider || providerId, sessionKey, workspaceId, primary: false, auto: existing.auto !== false };
        bindings.set(`${provider || providerId}:${sessionKey}`, binding);
        return binding;
      },
      async setPrimary(input) {
        const key = keyFor(input);
        const binding = { ...bindings.get(key), primary: true };
        bindings.set(key, binding);
        return binding;
      },
      async setAuto(input) {
        const key = keyFor(input);
        const binding = {
          ...bindings.get(key),
          auto: input.auto === true
        };
        bindings.set(key, binding);
        return binding;
      },
      async unbind({ provider, providerId, sessionKey }) {
        const key = `${provider || providerId}:${sessionKey}`;
        const removed = bindings.delete(key);
        return { providerId: provider || providerId, sessionKey, removed };
      }
    },
    store: {
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null, at: new Date().toISOString() };
        events.push(event);
        return event;
      }
    },
    engine: {},
    events
  };
}


async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

test('session binding API binds, resolves, lists, unbinds, and stores write audit events', async () => {
  const runtime = makeRuntime();

  let result = await json(runtime, makeRequest('POST', '/api/session-bindings/bind', {
    provider: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'itera-core'
  }));
  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.binding.workspaceId, 'itera-core');

  result = await json(runtime, makeRequest('POST', '/api/session-bindings/resolve', {
    provider: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(result.payload.binding.workspaceId, 'itera-core');

  result = await json(runtime, makeRequest('POST', '/api/session-bindings/rebind', {
    provider: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'demo'
  }));
  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.binding.workspaceId, 'demo');

  result = await json(runtime, makeRequest('POST', '/api/session-bindings/set-primary', {
    provider: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.binding.primary, true);

  result = await json(runtime, makeRequest('GET', '/api/session-bindings'));
  assert.equal(result.payload.bindings.length, 1);

  result = await json(runtime, makeRequest('POST', '/api/session-bindings/unbind', {
    provider: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'demo'
  }));
  assert.equal(result.payload.removed, true);

  assert.deepEqual(runtime.events.map((event) => event.type), [
    'session.binding.bound',
    'session.binding.rebound',
    'session.binding.primary_set',
    'session.binding.unbound'
  ]);
  assert.deepEqual(runtime.events.map((event) => event.workspaceId), ['itera-core', 'demo', 'demo', 'demo']);
  assert.equal(runtime.events[0].payload.binding.sessionKey, 'chat-1');
  assert.equal(runtime.events[1].payload.request.workspaceId, 'demo');
  assert.equal(runtime.events[2].payload.binding.primary, true);
  assert.equal(runtime.events[3].payload.result.removed, true);
});

test('session Auto setting is isolated between bindings', async () => {
  const runtime = makeRuntime();

  for (const sessionKey of ['chat-1', 'chat-2']) {
    const bound = await json(runtime, makeRequest('POST', '/api/session-bindings/bind', {
      provider: 'chatgpt',
      sessionKey,
      workspaceId: 'itera-core'
    }));
    assert.equal(bound.response.statusCode, 200);
    assert.equal(bound.payload.binding.auto, true);
  }

  const disabled = await json(runtime, makeRequest('POST', '/api/session-bindings/set-auto', {
    provider: 'chatgpt',
    sessionKey: 'chat-1',
    auto: false
  }));
  assert.equal(disabled.response.statusCode, 200);
  assert.equal(disabled.payload.binding.auto, false);
  const first = await json(runtime, makeRequest('POST', '/api/session-bindings/resolve', {
    provider: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  const second = await json(runtime, makeRequest('POST', '/api/session-bindings/resolve', {
    provider: 'chatgpt',
    sessionKey: 'chat-2'
  }));

  assert.equal(first.payload.binding.auto, false);
  assert.equal(second.payload.binding.auto, true);

  const resumed = await json(runtime, makeRequest('POST', '/api/session-bindings/set-auto', {
    provider: 'chatgpt',
    sessionKey: 'chat-1',
    auto: true
  }));
  assert.equal(resumed.payload.binding.auto, true);
  assert.equal(
    runtime.events.filter((event) => event.type === 'session.binding.auto_set').length,
    2
  );
});