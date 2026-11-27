import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createWebContainerAdapter, createMemoryStoreBackend } from '../src/index.js';
import { mockContainer, nodeBackedWebFs } from './helpers.js';

async function tempAdapter() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-webcontainer-adapter-'));
  const container = mockContainer({ fs: nodeBackedWebFs(root) });
  const adapter = createWebContainerAdapter({
    container,
    storeBackend: createMemoryStoreBackend(),
    commitPrefix: 'demo'
  });
  return { root, container, adapter };
}

test('createWebContainerAdapter собирает полный RuntimeAdapter', async () => {
  const { adapter } = await tempAdapter();
  for (const port of Object.keys(PORT_SPECS)) {
    assert.equal(typeof adapter[port], 'object', `port ${port}`);
    for (const method of PORT_SPECS[port]) {
      assert.equal(typeof adapter[port][method], 'function', `${port}.${method}`);
    }
  }
});

test('capabilities честно описывают браузерный рантайм', async () => {
  const { adapter } = await tempAdapter();
  assert.equal(adapter.capabilities.runtime, 'webcontainer');
  assert.equal(adapter.capabilities.git, 'none');
  assert.equal(adapter.capabilities.process, 'sandboxed');
  assert.equal(adapter.capabilities.persistence, 'browser');
  assert.equal(adapter.capabilities.preview.kind, 'webcontainer');
  assert.equal(adapter.capabilities.commitPrefix, 'demo');
});

test('порты живые: files.write/read и store.getChange через адаптер', async () => {
  const { adapter } = await tempAdapter();
  await adapter.files.write('src/app.js', 'export const ok = true;\n');
  assert.equal((await adapter.files.read('src/app.js')).content, 'export const ok = true;\n');
  assert.equal(await adapter.store.getChange('missing'), null);
  assert.equal((await adapter.git.info()).reason, 'isomorphic-git-unavailable');
});

test('без container/fs/store backend падает громко', () => {
  assert.throws(() => createWebContainerAdapter(), (error) => error.code === 'WEBCONTAINER_REQUIRED');
  assert.throws(() => createWebContainerAdapter({ container: {} }), (error) => error.code === 'WEBCONTAINER_FS_REQUIRED');
  assert.throws(() => createWebContainerAdapter({ container: { fs: nodeBackedWebFs('/tmp') } }), (error) => error.code === 'WEBCONTAINER_SPAWN_REQUIRED');
  assert.throws(() => createWebContainerAdapter({ container: mockContainer({ fs: nodeBackedWebFs('/tmp') }) }), (error) => error.code === 'WEBCONTAINER_INDEXEDDB_UNAVAILABLE');
});
