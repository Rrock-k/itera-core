'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const { HttpError } = require('../src/util');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = new Map();
    this.statusCode = null;
    this.chunks = [];
  }
  setHeader(name, value) { this.headers.set(String(name).toLowerCase(), value); }
  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    callback();
  }
  get body() { return Buffer.concat(this.chunks).toString('utf8'); }
}

function makeRequest(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const payload = body === null ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url: pathname,
    headers: { host: '127.0.0.1:17373', authorization: 'Bearer test', 'content-type': 'application/json', ...headers },
    [Symbol.asyncIterator]: async function* iterate() { for (const chunk of payload) yield chunk; }
  };
}

function makePreviewRuntime() {
  let isPublic = true;
  let runnerMode = 'container';
  let appEnabled = false;
  const previewCalls = [];
  const events = [];
  const workspace = () => ({
    id: 'demo',
    preview: { public: isPublic },
    runner: {
      mode: runnerMode,
      http: { url: 'http://itera-project-demo:17374' },
      container: { name: 'itera-project-demo', workdir: '/project' },
      app: { enabled: appEnabled }
    }
  });
  const runtime = {
    auth: { assertAuthorized() {}, isAuthorized: () => true },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      get(id) {
        if (id !== 'demo') throw new HttpError(404, `Unknown workspace: ${id}.`, undefined, 'UNKNOWN_WORKSPACE');
        return workspace();
      },
      listPublic: () => []
    },
    sessionBindings: {
      resolve(session = {}) {
        return session.providerId === 'chatgpt' && session.sessionKey === 'chatgpt.com/c/preview-test'
          ? { workspaceId: 'demo', providerId: 'chatgpt', sessionKey: 'chatgpt.com/c/preview-test' }
          : null;
      },
      list: () => []
    },
    store: {
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null };
        events.push(event);
        return event;
      }
    },
    engine: {},
    runnerClient: {
      async fetchPreview(resolvedWorkspace, previewPath, options = {}) {
        previewCalls.push({ workspace: resolvedWorkspace, previewPath, options });
        if (previewPath.includes('..')) throw new HttpError(403, 'Path escapes workspace.', undefined, 'RUNNER_PREVIEW_BAD_PATH');
        if (previewPath === 'leak.txt') throw new HttpError(404, 'Not found.', undefined, 'RUNNER_PREVIEW_FILE_NOT_FOUND');
        if (previewPath === 'src/game.js') return { buffer: Buffer.from('console.log("runner");'), contentType: 'text/javascript; charset=utf-8', route: 'runner-static', workspaceId: 'demo' };
        if (previewPath === 'root-relative.html') return { buffer: Buffer.from('<link href="/src/app.css"><script src="/src/main.js"></script><a href="https://example.com/keep">keep</a>'), contentType: 'text/html; charset=utf-8', route: 'runner-static', workspaceId: 'demo' };
        if (previewPath === 'root-relative.css') return { buffer: Buffer.from('body{background:url(/assets/bg.png)}'), contentType: 'text/css; charset=utf-8', route: 'runner-static', workspaceId: 'demo' };
        if (previewPath === '/api/items?mode=1') return {
          buffer: Buffer.from('{"created":true}'),
          contentType: 'application/json; charset=utf-8',
          route: 'runner-app', workspaceId: 'demo', httpStatus: 201,
          headers: { location: '/login', vary: 'Accept' },
          setCookies: ['session=abc; Path=/; Domain=127.0.0.1; HttpOnly']
        };
        return { buffer: Buffer.from('<h1>preview from runner</h1>'), contentType: 'text/html; charset=utf-8', route: 'runner-static', workspaceId: 'demo' };
      }
    },
    runtimeOrchestrator: {
      async ensure() {
        if (runnerMode !== 'container') throw new HttpError(409, 'Unsupported runtime.', undefined, 'RUNTIME_TARGET_UNSUPPORTED');
        return { target: 'container', state: 'ready', preview: { kind: appEnabled ? 'app' : 'static', ready: true } };
      }
    }
  };
  return {
    runtime, previewCalls, events,
    setPublic(value) { isPublic = value; },
    setRunnerMode(value) { runnerMode = value; },
    enableApp() { appEnabled = true; }
  };
}

async function issuePreviewPath(runtime) {
  const response = new MockResponse();
  await handleRequest(runtime, makeRequest('/api/v2/runtime/preview', {
    method: 'POST', body: { providerId: 'chatgpt', sessionKey: 'chatgpt.com/c/preview-test' }
  }), response);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.preview.path, '/preview/demo/');
  assert.equal(parsed.preview.expiresAt, undefined);
  return parsed.preview.path;
}

test('Runtime preview issuance returns and audits one stable public path', async () => {
  const { runtime, events } = makePreviewRuntime();
  assert.equal(await issuePreviewPath(runtime), '/preview/demo/');
  const issued = events.find((event) => event.type === 'runtime.preview.issued');
  assert.equal(issued.payload.previewPublic, true);
  assert.equal(issued.payload.expiresAt, undefined);
  assert.equal(issued.payload.ttlMs, undefined);
});

test('stable preview serves only the known workspace runner', async () => {
  const { runtime, previewCalls } = makePreviewRuntime();
  const index = new MockResponse();
  await handleRequest(runtime, makeRequest('/preview/demo/'), index);
  assert.equal(index.statusCode, 200);
  assert.match(index.body, /preview from runner/);
  const asset = new MockResponse();
  await handleRequest(runtime, makeRequest('/preview/demo/src/game.js'), asset);
  assert.match(asset.body, /runner/);
  assert.deepEqual(previewCalls.map((call) => call.previewPath), ['index.html', 'src/game.js']);
  await assert.rejects(() => handleRequest(runtime, makeRequest('/preview/unknown/'), new MockResponse()), (error) => error.code === 'UNKNOWN_WORKSPACE');
});

test('stable preview rewrites root-relative HTML and CSS', async () => {
  const { runtime } = makePreviewRuntime();
  const html = new MockResponse();
  await handleRequest(runtime, makeRequest('/preview/demo/root-relative.html'), html);
  assert.match(html.body, /href="\/preview\/demo\/src\/app\.css"/);
  assert.match(html.body, /src="\/preview\/demo\/src\/main\.js"/);
  assert.match(html.body, /https:\/\/example\.com\/keep/);
  const css = new MockResponse();
  await handleRequest(runtime, makeRequest('/preview/demo/root-relative.css'), css);
  assert.match(css.body, /url\(\/preview\/demo\/assets\/bg\.png\)/);
});

test('app preview preserves method, body, Location, and scoped cookies', async () => {
  const fixture = makePreviewRuntime();
  fixture.enableApp();
  const response = new MockResponse();
  await handleRequest(fixture.runtime, makeRequest('/preview/demo/api/items?mode=1', {
    method: 'POST', body: { title: 'one' }, headers: { cookie: 'old=1' }
  }), response);
  assert.equal(response.statusCode, 201);
  assert.equal(response.headers.get('location'), '/preview/demo/login');
  assert.deepEqual(response.headers.get('set-cookie'), ['session=abc; Path=/preview/demo/; HttpOnly']);
  const call = fixture.previewCalls.at(-1);
  assert.equal(call.previewPath, '/api/items?mode=1');
  assert.equal(call.options.method, 'POST');
  assert.deepEqual(JSON.parse(call.options.body.toString('utf8')), { title: 'one' });
  assert.equal(call.options.headers.cookie, 'old=1');
});

test('private preview has no path or secret-link fallback', async () => {
  const fixture = makePreviewRuntime();
  fixture.setPublic(false);
  await assert.rejects(() => handleRequest(fixture.runtime, makeRequest('/preview/demo/'), new MockResponse()), (error) => error.code === 'PREVIEW_NOT_PUBLIC');
  await assert.rejects(() => issuePreviewPath(fixture.runtime), (error) => error.code === 'PREVIEW_NOT_PUBLIC');
});

test('preview blocks traversal and runner file escape', async () => {
  const { runtime } = makePreviewRuntime();
  await assert.rejects(() => handleRequest(runtime, makeRequest('/preview/demo/%2e%2e/%2e%2e/secret.txt'), new MockResponse()), (error) => error.status === 403 || error.status === 404);
  await assert.rejects(() => handleRequest(runtime, makeRequest('/preview/demo/leak.txt'), new MockResponse()), (error) => error.status === 404);
});

test('Runtime preview fails closed without a supported runner target', async () => {
  const fixture = makePreviewRuntime();
  fixture.setRunnerMode('shared');
  await assert.rejects(() => issuePreviewPath(fixture.runtime), (error) => error.code === 'RUNTIME_TARGET_UNSUPPORTED');
});
