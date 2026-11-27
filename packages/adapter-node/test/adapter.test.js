import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createNodeAdapter } from '../src/index.js';

async function tempAdapter() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-adapter-root-'));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-adapter-data-'));
  return { root, dataDir, adapter: createNodeAdapter({ root, dataDir, commitPrefix: 'demo' }) };
}

test('createNodeAdapter собирает полный адаптер (проходит assertAdapter)', async () => {
  const { adapter } = await tempAdapter();
  for (const port of Object.keys(PORT_SPECS)) {
    assert.equal(typeof adapter[port], 'object', `port ${port}`);
    for (const method of PORT_SPECS[port]) {
      assert.equal(typeof adapter[port][method], 'function', `${port}.${method}`);
    }
  }
});

test('capabilities заполнены и осмысленны', async () => {
  const { adapter } = await tempAdapter();
  assert.equal(adapter.capabilities.runtime, 'container');
  assert.equal(adapter.capabilities.git, 'host');
  assert.equal(adapter.capabilities.persistence, 'disk');
  assert.equal(adapter.capabilities.commitPrefix, 'demo');
  assert.equal(adapter.capabilities.preview.enabled, true);
});

test('порты живые: files.write→read и store.getChange через собранный адаптер', async () => {
  const { adapter } = await tempAdapter();
  await adapter.files.write('a.txt', 'hi\n');
  assert.equal((await adapter.files.read('a.txt')).content, 'hi\n');
  assert.equal(await adapter.store.getChange('nope'), null);
});

test('неполные параметры — громкая ошибка', () => {
  assert.throws(() => createNodeAdapter({ root: '/tmp/x' }), (e) => e.code === 'ADAPTER_DATADIR_REQUIRED');
  assert.throws(() => createNodeAdapter({ dataDir: '/tmp/x' }), (e) => e.code === 'ADAPTER_ROOT_REQUIRED');
});
