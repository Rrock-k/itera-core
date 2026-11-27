'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForUrl(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError || new Error(`URL did not become ready: ${url}`);
}

async function post(url) {
  const response = await fetch(url, { method: 'POST' });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

test('preview restart terminates the script process group before starting the next app', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-preview-restart-'));
  const dataDir = path.join(root, 'data');
  const projectRoot = path.join(root, 'project');
  const runnerPort = await freePort();
  const appPort = await freePort();
  await fs.mkdir(path.join(projectRoot, '.itera'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  await fs.writeFile(path.join(projectRoot, '.itera', 'preview.json'), JSON.stringify({
    enabled: true,
    script: '.itera/preview.sh',
    port: appPort,
    readyPath: '/health',
    readyTimeoutMs: 5_000
  }, null, 2));
  await fs.writeFile(path.join(projectRoot, '.itera', 'preview.sh'), [
    '#!/bin/sh',
    'node "$ITERA_PROJECT_ROOT/app.js"',
    ''
  ].join('\n'), { mode: 0o755 });
  await fs.writeFile(path.join(projectRoot, 'app.js'), [
    "const http = require('node:http');",
    "const server = http.createServer((request, response) => {",
    "  response.statusCode = 200;",
    "  response.end(request.url === '/health' ? 'ok' : 'preview');",
    "});",
    "server.listen(Number(process.env.PORT), '0.0.0.0');",
    ''
  ].join('\n'));

  const runner = spawn(process.execPath, [path.join(__dirname, '../src/project-runner.js')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      ITERA_RUNNER_PORT: String(runnerPort),
      ITERA_PROJECT_ROOT: projectRoot,
      ITERA_DATA_DIR: dataDir,
      ITERA_WORKSPACE_ID: 'preview-restart-test',
      ITERA_AUTO_START_APP: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  runner.stdout.on('data', (chunk) => { logs += chunk; });
  runner.stderr.on('data', (chunk) => { logs += chunk; });

  t.after(async () => {
    await fetch(`http://127.0.0.1:${runnerPort}/api/runner/app/stop`, { method: 'POST' }).catch(() => null);
    runner.kill('SIGTERM');
    await new Promise((resolve) => {
      if (runner.exitCode !== null || runner.signalCode !== null) return resolve();
      runner.once('exit', resolve);
      setTimeout(resolve, 2_000).unref();
    });
    await fs.rm(root, { recursive: true, force: true });
  });

  await waitForUrl(`http://127.0.0.1:${runnerPort}/api/runner/health`);
  await waitForUrl(`http://127.0.0.1:${appPort}/health`);
  assert.equal(await (await fetch(`http://127.0.0.1:${appPort}/health`)).text(), 'ok');

  const started = await post(`http://127.0.0.1:${runnerPort}/api/runner/app/start`);
  assert.equal(started.state, 'running', logs);
  assert.equal(await (await fetch(`http://127.0.0.1:${appPort}/health`)).text(), 'ok');

  const restarted = await post(`http://127.0.0.1:${runnerPort}/api/runner/app/restart`);
  assert.equal(restarted.state, 'running', logs);
  assert.notEqual(restarted.pid, started.pid);
  assert.equal(await (await fetch(`http://127.0.0.1:${appPort}/health`)).text(), 'ok');
  assert.doesNotMatch(logs, /EADDRINUSE/);
});
