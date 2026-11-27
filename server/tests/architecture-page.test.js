'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Writable } = require('node:stream');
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

function makeRequest(url) {
  return {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:17373' },
    [Symbol.asyncIterator]: async function* emptyBody() {}
  };
}

async function response(url) {
  const result = new MockResponse();
  await handleRequest({}, makeRequest(url), result);
  if (!result.writableFinished) await new Promise((resolve) => result.once('finish', resolve));
  return result;
}

test('Architecture page loads transport and layout engine before its UI script', async () => {
  const result = await response('/architecture');

  assert.equal(result.statusCode, 200);
  assert.match(result.headers.get('content-type'), /text\/html/);
  assert.equal(result.headers.get('cache-control'), 'no-store');

  const transportIndex = result.body.indexOf('src="/boundary-transport.js"');
  const layoutIndex = result.body.indexOf('src="/architecture-layout.js"');
  const architectureIndex = result.body.indexOf('src="/architecture.js"');
  assert.ok(transportIndex >= 0, 'Architecture page must load boundary transport.');
  assert.ok(layoutIndex > transportIndex, 'Layout engine must load after boundary transport.');
  assert.ok(architectureIndex > layoutIndex, 'Architecture UI must load after the layout engine.');
  assert.match(result.body, /id="zoomOutButton"/);
  assert.match(result.body, /id="zoomInButton"/);
  assert.match(result.body, /id="fitButton"/);
  assert.match(result.body, /id="zoomLabel"/);
});

test('Gate serves every Architecture bootstrap asset and generated model', async () => {
  const [transport, layout, architecture, modelResponse] = await Promise.all([
    response('/boundary-transport.js'),
    response('/architecture-layout.js'),
    response('/architecture.js'),
    response('/api/boundary/architecture')
  ]);

  assert.equal(transport.statusCode, 200);
  assert.match(transport.headers.get('content-type'), /javascript/);
  assert.match(transport.body, /globalThis\.IteraBoundaryTransport/);

  assert.equal(layout.statusCode, 200);
  assert.match(layout.headers.get('content-type'), /javascript/);
  assert.match(layout.body, /IteraArchitectureLayout/);
  assert.match(layout.body, /layoutGraph/);
  assert.match(layout.body, /auditLayout/);

  assert.equal(architecture.statusCode, 200);
  assert.match(architecture.headers.get('content-type'), /javascript/);
  assert.match(architecture.body, /transport\.http\('\/api\/boundary\/architecture'/);
  assert.match(architecture.body, /layoutEngine\.layoutGraph/);
  assert.match(architecture.body, /addEventListener\('pointerdown'/);
  assert.match(architecture.body, /addEventListener\('wheel'/);
  assert.match(architecture.body, /fitViewport/);
  assert.match(architecture.body, /loadArchitecture\(\);/);

  assert.equal(modelResponse.statusCode, 200);
  assert.match(modelResponse.headers.get('content-type'), /application\/json/);
  const payload = JSON.parse(modelResponse.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.model.completeness.summary.violations, 0);
  assert.equal(
    payload.model.completeness.summary.completeBoundaries,
    payload.model.completeness.summary.totalBoundaries
  );
});
