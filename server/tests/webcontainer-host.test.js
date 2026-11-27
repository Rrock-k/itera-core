'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = new Map();
    this.statusCode = null;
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

function makeRequest(pathname, { method = 'GET' } = {}) {
  return {
    method,
    url: pathname,
    headers: { host: '127.0.0.1:17373' },
    [Symbol.asyncIterator]: async function* requestBody() {}
  };
}

function runtime() {
  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: { listPublic: () => [] },
    sessionBindings: { list: () => [] },
    store: {},
    engine: {},
    runnerClient: {}
  };
}

test('GET /webcontainer-host serves the Gate-origin WebContainer host with isolation headers', async () => {
  const response = new MockResponse();
  await handleRequest(runtime(), makeRequest('/webcontainer-host'), response);

  assert.equal(response.statusCode, 200);
  assert.match(response.body, /webcontainer-boundary-transport\.js/);
  assert.match(response.body, /webcontainer-host\.js/);
  assert.doesNotMatch(response.body, /webcontainer-runtime\.js/);
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(response.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors chrome-extension:/);
});

test('GET /vendor/webcontainer-api.bundle.mjs serves the local WebContainer bundle', async () => {
  const response = new MockResponse();
  await handleRequest(runtime(), makeRequest('/vendor/webcontainer-api.bundle.mjs'), response);

  assert.equal(response.statusCode, 200);
  assert.match(response.body.slice(0, 200), /@webcontainer\/api@1\.6\.4/);
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(response.headers.get('cross-origin-embedder-policy'), 'require-corp');
});
