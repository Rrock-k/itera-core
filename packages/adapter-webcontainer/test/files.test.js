import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createWebContainerFilesPort } from '../src/index.js';
import { nodeBackedWebFs } from './helpers.js';

async function tempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-webcontainer-files-'));
  await fs.writeFile(path.join(root, 'game.js'), 'let x = 1;\n');
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'docs', 'notes.md'), '# notes\n');
  await fs.mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(root, 'cover.png'), 'PNG');
  await fs.writeFile(path.join(root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
  return { root, files: createWebContainerFilesPort({ fs: nodeBackedWebFs(root) }) };
}

test('FilesPort реализует все методы контракта', () => {
  const files = createWebContainerFilesPort({ fs: nodeBackedWebFs('/tmp') });
  for (const method of PORT_SPECS.files) {
    assert.equal(typeof files[method], 'function', `files.${method}`);
  }
});

test('stat/read/write/delete/list работают на WebContainer-like fs', async () => {
  const { files } = await tempWorkspace();
  assert.equal((await files.stat('game.js')).type, 'file');
  assert.equal((await files.stat('docs')).type, 'dir');
  assert.equal((await files.stat('missing.txt')).exists, false);

  const read = await files.read('game.js');
  assert.equal(read.content, 'let x = 1;\n');
  assert.match(read.hash, /^[0-9a-f]{64}$/);
  assert.equal((await files.read('missing.txt')).exists, false);

  await files.write('src/deep/app.js', 'export const y = 2;\n');
  assert.equal((await files.read('src/deep/app.js')).content, 'export const y = 2;\n');

  await files.delete('game.js');
  assert.equal((await files.stat('game.js')).exists, false);
});

test('list скрывает служебные директории и различает empty/unavailable', async () => {
  const { files } = await tempWorkspace();
  const tree = await files.list({ denied: ['*.png'] });
  assert.match(tree.text, /game\.js/);
  assert.match(tree.text, /docs\//);
  assert.doesNotMatch(tree.text, /node_modules/);
  assert.doesNotMatch(tree.text, /cover\.png/);
  assert.equal(tree.unavailable, false);
  assert.equal(tree.empty, false);

  const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-webcontainer-empty-'));
  const emptyTree = await createWebContainerFilesPort({ fs: nodeBackedWebFs(emptyRoot) }).list();
  assert.equal(emptyTree.empty, true);
  assert.equal(emptyTree.unavailable, false);

  const unavailableTree = await createWebContainerFilesPort({ fs: nodeBackedWebFs(path.join(os.tmpdir(), 'missing-web-fs')) }).list();
  assert.equal(unavailableTree.unavailable, true);
  assert.equal(unavailableTree.empty, false);
});

test('unsafe paths, binary files, dirs, symlinks fail loudly', async () => {
  const { root, files } = await tempWorkspace();
  await assert.rejects(() => files.read('../secret'), (error) => error.code === 'UNSAFE_PATH');
  await assert.rejects(() => files.read('bin.dat'), (error) => error.code === 'BINARY_FILE');
  await assert.rejects(() => files.read('docs'), (error) => error.code === 'NOT_A_FILE');

  await fs.symlink(path.join(root, 'docs', 'notes.md'), path.join(root, 'link.md'));
  assert.equal((await files.stat('link.md')).type, 'symlink');
  await assert.rejects(() => files.read('link.md'), (error) => error.code === 'SYMLINK_BLOCKED');
});
