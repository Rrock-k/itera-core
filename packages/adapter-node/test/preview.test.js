import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createNodePreviewPort } from '../src/index.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function workspaceWithPreview(port) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-preview-'));
  await fs.mkdir(path.join(root, '.itera'), { recursive: true });
  await fs.writeFile(
    path.join(root, '.itera', 'preview.json'),
    JSON.stringify({ enabled: true, script: '.itera/preview.sh', port, readyPath: '/', readyTimeoutMs: 8000 })
  );
  await fs.writeFile(
    path.join(root, '.itera', 'preview.sh'),
    'exec node -e \'require("http").createServer((_,res)=>res.end("ok")).listen(process.env.PORT,"127.0.0.1")\'\n'
  );
  return root;
}

test('PreviewPort реализует все методы контракта', () => {
  const preview = createNodePreviewPort({ root: os.tmpdir() });
  for (const method of PORT_SPECS.preview) {
    assert.equal(typeof preview[method], 'function', `preview.${method}`);
  }
});

test('readConfig: без .itera/preview.json — enabled:false', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-preview-none-'));
  const config = await createNodePreviewPort({ root }).readConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.missingConfig, true);
});

test('start поднимает dev-сервер до ready, status отдаёт url, stop гасит', async () => {
  const port = await freePort();
  const root = await workspaceWithPreview(port);
  const preview = createNodePreviewPort({ root });

  const started = await preview.start();
  assert.equal(started.state, 'ready');
  assert.match(started.url, new RegExp(`127\\.0\\.0\\.1:${port}`));

  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await res.text(), 'ok');

  const stopped = await preview.stop();
  assert.equal(stopped.state, 'stopped');
});

test('start без конфига — громкая ошибка PREVIEW_NOT_CONFIGURED', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-preview-off-'));
  await assert.rejects(() => createNodePreviewPort({ root }).start(), (e) => e.code === 'PREVIEW_NOT_CONFIGURED');
});
