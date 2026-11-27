'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const { proxyWebSocketUpgrade } = require('../src/websocket-proxy');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function connect(url, protocols, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function receive(ws) {
  return new Promise((resolve, reject) => {
    ws.once('message', (value) => resolve(value.toString()));
    ws.once('error', reject);
  });
}

test('WebSocket proxy preserves path, query, cookies, protocol, and frames across two hops', async (t) => {
  const seen = {};
  const appServer = http.createServer();
  const appWss = new WebSocketServer({ noServer: true });
  appServer.on('upgrade', (request, socket, head) => {
    seen.url = request.url;
    seen.cookie = request.headers.cookie;
    appWss.handleUpgrade(request, socket, head, (ws) => appWss.emit('connection', ws, request));
  });
  appWss.on('connection', (ws) => ws.on('message', (value) => ws.send(`echo:${value}`)));
  const appPort = await listen(appServer);

  const runnerServer = http.createServer();
  runnerServer.on('upgrade', (request, socket, head) => {
    proxyWebSocketUpgrade({
      request,
      socket,
      head,
      targetUrl: `http://127.0.0.1:${appPort}${request.url}`
    }).catch((error) => socket.destroy(error));
  });
  const runnerPort = await listen(runnerServer);

  const gateServer = http.createServer();
  gateServer.on('upgrade', (request, socket, head) => {
    proxyWebSocketUpgrade({
      request,
      socket,
      head,
      targetUrl: `http://127.0.0.1:${runnerPort}${request.url}`
    }).catch((error) => socket.destroy(error));
  });
  const gatePort = await listen(gateServer);

  t.after(async () => {
    appWss.close();
    await Promise.all([close(gateServer), close(runnerServer), close(appServer)]);
  });

  const ws = await connect(
    `ws://127.0.0.1:${gatePort}/socket/live?token=one`,
    ['itera.preview'],
    { headers: { Cookie: 'session=abc' } }
  );
  assert.equal(ws.protocol, 'itera.preview');
  ws.send('ping');
  assert.equal(await receive(ws), 'echo:ping');
  assert.equal(seen.url, '/socket/live?token=one');
  assert.equal(seen.cookie, 'session=abc');
  ws.close();
});

const { handlePreviewUpgrade } = require('../src/server');
const { HttpError } = require('../src/util');

function connectExpectingStatus(url, expectedStatus) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => reject(new Error(`WebSocket unexpectedly opened for HTTP ${expectedStatus} case.`)));
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      if (response.statusCode === expectedStatus) resolve();
      else reject(new Error(`Expected HTTP ${expectedStatus}, got ${response.statusCode}.`));
    });
    ws.once('error', () => {});
  });
}

test('Gate preview upgrade maps stable workspace path to the known runner and rejects private workspaces', async (t) => {
  const seen = {};
  const runnerServer = http.createServer();
  const runnerWss = new WebSocketServer({ noServer: true });
  runnerServer.on('upgrade', (request, socket, head) => {
    seen.url = request.url;
    runnerWss.handleUpgrade(request, socket, head, (ws) => runnerWss.emit('connection', ws, request));
  });
  runnerWss.on('connection', (ws) => ws.on('message', (value) => ws.send(`runner:${value}`)));
  const runnerPort = await listen(runnerServer);

  let isPublic = true;
  const runtime = {
    workspaceRegistry: {
      get(workspaceId) {
        assert.equal(workspaceId, 'demo');
        return {
          id: 'demo',
          preview: { public: isPublic },
          runner: {
            mode: 'container',
            http: { url: `http://127.0.0.1:${runnerPort}` },
            container: { name: 'itera-project-demo' },
            app: { enabled: true }
          }
        };
      }
    }
  };

  const gateServer = http.createServer();
  gateServer.on('upgrade', (request, socket, head) => {
    handlePreviewUpgrade(runtime, request, socket, head).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      socket.write(`HTTP/1.1 ${status} Error\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });
  });
  const gatePort = await listen(gateServer);

  t.after(async () => {
    runnerWss.close();
    await Promise.all([close(gateServer), close(runnerServer)]);
  });

  const ws = await connect(`ws://127.0.0.1:${gatePort}/preview/demo/socket/live?mode=1`);
  ws.send('ping');
  assert.equal(await receive(ws), 'runner:ping');
  assert.equal(seen.url, '/api/runner/app/proxy/socket/live?mode=1');
  ws.close();

  isPublic = false;
  await connectExpectingStatus(`ws://127.0.0.1:${gatePort}/preview/demo/socket/private`, 404);
});
