'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const {
  assertRequestExposure,
  isPublicSurfaceRequest,
  requestExposure
} = require('../src/public-surface');

const PUBLIC_HOSTNAME = 'tasks.example.com';
const TUNNEL_ENV = { ITERA_GATE_PUBLIC_URL: `https://${PUBLIC_HOSTNAME}` };

// Cloudflare publishes the whole Gate origin, so these are the routes that used
// to answer anyone on the internet: the operator UI, the folder browser that
// walks the host filesystem, the prompt trace, and pairing — which hands out the
// master token to any caller that claims the extension's Origin.
const LOCAL_ONLY_REQUESTS = Object.freeze([
  ['GET', '/tasks'],
  ['GET', '/prompt-map'],
  ['GET', '/architecture'],
  ['GET', '/api/operator/folders?path=/'],
  ['GET', '/api/operator/tasks'],
  ['POST', '/api/operator/tasks'],
  ['GET', '/api/operator/threads'],
  ['POST', '/api/operator/threads'],
  ['GET', '/api/operator/workspaces'],
  ['GET', '/api/prompt-map'],
  ['GET', '/api/prompt-deliveries'],
  ['GET', '/api/prompt-bodies?hash=abc'],
  ['GET', '/api/boundary/architecture'],
  ['POST', '/api/pair'],
  ['POST', '/api/pair-auto'],
  ['POST', '/api/terminal/exec']
]);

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

function tunnelRequest(url, method = 'GET') {
  return {
    method,
    url,
    headers: {
      host: PUBLIC_HOSTNAME,
      'cf-ray': '8f2b1c0d9e7a4321-FRA',
      'cf-connecting-ip': '203.0.113.7',
      'x-forwarded-proto': 'https'
    },
    [Symbol.asyncIterator]: async function* emptyBody() {}
  };
}

function localRequest(url, method = 'GET') {
  return {
    method,
    url,
    headers: { host: '127.0.0.1:17373' },
    [Symbol.asyncIterator]: async function* emptyBody() {}
  };
}

async function response(runtime, request) {
  const result = new MockResponse();
  try {
    await handleRequest(runtime, request, result);
  } catch (error) {
    result.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
    result.end(JSON.stringify({ ok: false, error: { code: error.code || 'INTERNAL_ERROR', message: error.message } }));
  }
  if (!result.writableFinished) await new Promise((resolve) => result.once('finish', resolve));
  return result;
}

test('exposure is decided by how the request was addressed, not by the socket peer', () => {
  assert.equal(requestExposure({ headers: { host: '127.0.0.1:17373' } }, TUNNEL_ENV), 'local');
  assert.equal(requestExposure({ headers: { host: 'localhost:17373' } }, TUNNEL_ENV), 'local');
  assert.equal(requestExposure({ headers: { host: '[::1]:17373' } }, TUNNEL_ENV), 'local');
  assert.equal(requestExposure({ headers: {} }, TUNNEL_ENV), 'local');

  // The published hostname is public even when the edge strips its own headers.
  assert.equal(requestExposure({ headers: { host: PUBLIC_HOSTNAME } }, TUNNEL_ENV), 'public');
  // A forwarding header is public even when the Host claims loopback, so a
  // spoofed Host alone cannot buy operator access through the tunnel.
  assert.equal(
    requestExposure({ headers: { host: '127.0.0.1:17373', 'cf-ray': '8f2b-FRA' } }, TUNNEL_ENV),
    'public'
  );
  assert.equal(
    requestExposure({ headers: { host: 'localhost', 'x-forwarded-for': '203.0.113.7' } }, TUNNEL_ENV),
    'public'
  );
  // Anything not addressed to loopback is public even without the env var.
  assert.equal(requestExposure({ headers: { host: 'itera:17373' } }, {}), 'public');
});

test('the public surface is the Telegram Mini App, its assets, previews and liveness only', () => {
  for (const [method, pathname] of [
    ['GET', '/telegram/tasks'],
    ['GET', '/tasks.js'],
    ['GET', '/tasks.css'],
    ['GET', '/tasks-ui.js'],
    ['GET', '/boundary-transport.js'],
    ['GET', '/extension-sidepanel.css'],
    ['GET', '/api/health'],
    ['GET', '/api/telegram/tasks'],
    ['POST', '/api/telegram/tasks'],
    ['GET', '/preview/demo/'],
    ['POST', '/preview/demo/api/echo']
  ]) {
    assert.equal(isPublicSurfaceRequest(method, pathname), true, `${method} ${pathname} must stay public.`);
  }

  for (const [method, pathname] of LOCAL_ONLY_REQUESTS) {
    const route = pathname.split('?')[0];
    assert.equal(isPublicSurfaceRequest(method, route), false, `${method} ${route} must not be public.`);
  }

  // The Mini App page is read-only from outside; its write path is the API.
  assert.equal(isPublicSurfaceRequest('POST', '/telegram/tasks'), false);
});

test('the master token still reaches every route from a public origin', () => {
  const auth = { isAuthorized: (header) => header === 'Bearer master-token' };
  const request = { headers: { host: PUBLIC_HOSTNAME, authorization: 'Bearer master-token' } };

  assert.equal(
    assertRequestExposure({ auth, request, method: 'POST', pathname: '/api/terminal/exec', env: TUNNEL_ENV }),
    'master'
  );
  assert.throws(
    () => assertRequestExposure({
      auth,
      request: { headers: { host: PUBLIC_HOSTNAME, authorization: 'Bearer wrong-token' } },
      method: 'POST',
      pathname: '/api/terminal/exec',
      env: TUNNEL_ENV
    }),
    (error) => error.status === 403 && error.code === 'PUBLIC_SURFACE_FORBIDDEN'
  );
});

test('Gate refuses the operator surface for tunnel requests before any handler runs', async () => {
  process.env.ITERA_GATE_PUBLIC_URL = TUNNEL_ENV.ITERA_GATE_PUBLIC_URL;
  try {
    for (const [method, url] of LOCAL_ONLY_REQUESTS) {
      // Runtime is empty on purpose: the guard must reject before a handler can
      // touch the registry, the store or the filesystem.
      const result = await response({}, tunnelRequest(url, method));
      assert.equal(result.statusCode, 403, `${method} ${url} answered ${result.statusCode} through the tunnel.`);
      assert.equal(JSON.parse(result.body).error.code, 'PUBLIC_SURFACE_FORBIDDEN');
    }
  } finally {
    delete process.env.ITERA_GATE_PUBLIC_URL;
  }
});

test('Gate keeps serving the operator surface and trims health on the public origin', async () => {
  process.env.ITERA_GATE_PUBLIC_URL = TUNNEL_ENV.ITERA_GATE_PUBLIC_URL;
  try {
    for (const page of ['/tasks', '/prompt-map', '/architecture']) {
      const result = await response({}, localRequest(page));
      assert.equal(result.statusCode, 200, `${page} must stay available locally.`);
      assert.match(result.headers.get('content-type'), /text\/html/);
    }

    // Telegram loads the same page bundle through the tunnel.
    const telegramPage = await response({}, tunnelRequest('/telegram/tasks'));
    assert.equal(telegramPage.statusCode, 200);
    const tasksScript = await response({}, tunnelRequest('/tasks.js'));
    assert.equal(tasksScript.statusCode, 200);

    const auth = { isPaired: true, isAuthorized: () => false };
    const publicHealth = await response({ auth }, tunnelRequest('/api/health'));
    assert.equal(publicHealth.statusCode, 200);
    const publicBody = JSON.parse(publicHealth.body);
    assert.deepEqual(Object.keys(publicBody).sort(), ['name', 'ok', 'time', 'version']);
    assert.equal(publicBody.paired, undefined);
    assert.equal(publicBody.runtimeState, undefined);
    assert.equal(publicBody.gateRuntime, undefined);
  } finally {
    delete process.env.ITERA_GATE_PUBLIC_URL;
  }
});
