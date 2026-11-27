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
  const records = new Map();
  const events = [];
  const binding = { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' };

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    sessionBindings: {
      resolve: ({ provider, providerId, sessionKey }) => {
        const key = `${provider || providerId}:${sessionKey}`;
        return key === 'chatgpt:chat-1' ? binding : null;
      }
    },
    store: {
      async listRecords(workspaceId, kind) {
        return records.get(`${workspaceId}:${kind}`) || [];
      },
      async setRecords(workspaceId, kind, items = []) {
        const list = (Array.isArray(items) ? items : []).map((item, index) => ({
          ...item,
          id: item.id || `record-${index}`,
          workspaceId,
          kind,
          position: index + 1
        }));
        records.set(`${workspaceId}:${kind}`, list);
        return list;
      },
      async patchRecords(workspaceId, kind, patch = {}) {
        const key = `${workspaceId}:${kind}`;
        const existing = records.get(key) || [];
        const removeIds = new Set(Array.isArray(patch.removeIds) ? patch.removeIds : []);
        const next = existing.filter((item) => !removeIds.has(item.id));
        for (const item of Array.isArray(patch.upsert) ? patch.upsert : []) {
          const record = { ...item, workspaceId, kind };
          const index = next.findIndex((candidate) => candidate.id === record.id);
          if (index >= 0) next[index] = { ...next[index], ...record };
          else next.push(record);
        }
        records.set(key, next);
        return next;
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

test('non-activity records set and patch store request and resulting item snapshots in audit events', async () => {
  const runtime = makeRuntime();

  let result = await json(runtime, makeRequest('POST', '/api/records', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'itera-core',
    kind: 'ideas',
    items: [{ id: 'idea-1', title: 'First idea' }]
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.total, 1);
  assert.equal(result.payload.items[0].title, 'First idea');

  result = await json(runtime, makeRequest('POST', '/api/records/patch', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'itera-core',
    kind: 'ideas',
    removeIds: ['idea-1'],
    upsert: [{ id: 'idea-2', title: 'Second idea' }]
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.total, 1);
  assert.equal(result.payload.items[0].id, 'idea-2');

  assert.deepEqual(runtime.events.map((event) => event.type), ['records.ideas.set', 'records.ideas.patch']);

  const [setEvent, patchEvent] = runtime.events;
  assert.equal(setEvent.payload.kind, 'ideas');
  assert.equal(setEvent.payload.total, 1);
  assert.equal(setEvent.payload.request.items[0].title, 'First idea');
  assert.equal(setEvent.payload.items[0].id, 'idea-1');

  assert.equal(patchEvent.payload.kind, 'ideas');
  assert.equal(patchEvent.payload.upserted, 1);
  assert.equal(patchEvent.payload.removed, 1);
  assert.deepEqual(patchEvent.payload.patch.removeIds, ['idea-1']);
  assert.equal(patchEvent.payload.patch.upsert[0].id, 'idea-2');
  assert.equal(patchEvent.payload.items[0].title, 'Second idea');
});