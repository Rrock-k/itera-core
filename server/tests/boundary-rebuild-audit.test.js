'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { handleRequest } = require('../src/server');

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
  let rebuildInput = null;

  return {
    auth: {
      assertAuthorized(value) { assert.equal(value, 'Bearer test'); },
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: { listPublic: () => [] },
    sessionBindings: {},
    store: {
      async emit(type, payload) {
        const event = {
          id: events.length + 1,
          type,
          payload,
          workspaceId: payload?.workspaceId || null,
          at: new Date().toISOString()
        };
        events.push(event);
        return event;
      }
    },
    async regenerateBoundaryArchitectureNow(input) {
      rebuildInput = input;
      return {
        ok: true,
        skipped: false,
        reason: input.reason,
        command: 'node packages/boundary/scripts/lint-boundaries.js && node packages/boundary/scripts/generate-architecture.js',
        generatedFiles: [
          { path: '.itera/architecture.json', exists: true, size: 123 }
        ],
        generatedAt: '2026-01-01T00:00:00.000Z'
      };
    },
    events,
    get rebuildInput() { return rebuildInput; }
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

test('boundary architecture rebuild stores requested and responded audit events', async () => {
  const runtime = makeRuntime();
  const result = await json(runtime, makeRequest('POST', '/api/boundary/architecture/rebuild', {
    reason: 'manual-test',
    extra: 'kept-for-audit'
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.reason, 'manual-test');
  assert.deepEqual(runtime.rebuildInput, { reason: 'manual-test' });

  assert.deepEqual(runtime.events.map((event) => event.type), [
    'boundary.architecture.rebuild.requested',
    'boundary.architecture.rebuild.responded'
  ]);

  const [requested, responded] = runtime.events;
  assert.equal(requested.workspaceId, 'itera-core');
  assert.equal(requested.payload.reason, 'manual-test');
  assert.deepEqual(requested.payload.request, {
    reason: 'manual-test',
    extra: 'kept-for-audit'
  });

  assert.equal(responded.workspaceId, 'itera-core');
  assert.equal(responded.payload.requestedEventId, requested.id);
  assert.equal(responded.payload.reason, 'manual-test');
  assert.equal(responded.payload.success, true);
  assert.equal(responded.payload.response.ok, true);
  assert.deepEqual(responded.payload.response.generatedFiles, [
    { path: '.itera/architecture.json', exists: true, size: 123 }
  ]);
});
