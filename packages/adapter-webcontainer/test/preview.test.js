import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWebContainerFilesPort, createWebContainerPreviewPort, createWebContainerProcessPort } from '../src/index.js';
import { mockContainer, nodeBackedWebFs, streamFromChunks, writableSink } from './helpers.js';

async function previewRuntime() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-webcontainer-preview-'));
  await fs.mkdir(path.join(root, '.itera'), { recursive: true });
  const container = mockContainer({
    fs: nodeBackedWebFs(root),
    spawn() {
      return {
        output: streamFromChunks(['dev server booting\n']),
        input: writableSink(),
        exit: new Promise(() => {}),
        kill() {}
      };
    }
  });
  const files = createWebContainerFilesPort({ fs: container.fs });
  const process = createWebContainerProcessPort({ container });
  const preview = createWebContainerPreviewPort({ container, files, process });
  return { root, container, preview };
}

test('readConfig без .itera/preview.json возвращает disabled contract', async () => {
  const { preview } = await previewRuntime();
  const config = await preview.readConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.missingConfig, true);
});

test('start запускает sandboxed command и ждёт server-ready', async () => {
  const { root, container, preview } = await previewRuntime();
  await fs.writeFile(path.join(root, '.itera', 'preview.json'), JSON.stringify({
    enabled: true,
    command: 'npm',
    args: ['run', 'dev'],
    port: 5173,
    readyPath: '/health',
    readyTimeoutMs: 2000
  }));

  const started = preview.start();
  setTimeout(() => container.emit('server-ready', 5173, 'https://preview.local'), 10);
  const status = await started;
  assert.equal(status.state, 'ready');
  assert.equal(status.url, 'https://preview.local/health');
  assert.match(status.logsTail, /dev server booting/);
  assert.equal(await preview.waitReady({ timeoutMs: 50 }), true);
});
