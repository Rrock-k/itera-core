import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PORT_SPECS } from '@itera/core';
import { createNodeFilesPort } from '../src/index.js';

async function tempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-adapter-node-'));
  await fs.writeFile(path.join(root, 'game.js'), 'let x = 1;\n');
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'docs', 'notes.md'), '# notes\n');
  await fs.mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(root, 'cover.png'), 'PNG');
  await fs.writeFile(path.join(root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
  return { root, files: createNodeFilesPort({ root }) };
}

test('FilesPort реализует все методы контракта', () => {
  const files = createNodeFilesPort({ root: '/tmp/x' });
  for (const method of PORT_SPECS.files) {
    assert.equal(typeof files[method], 'function', `files.${method}`);
  }
});

test('stat различает file / dir / missing', async () => {
  const { files } = await tempWorkspace();
  assert.deepEqual((await files.stat('game.js')).type, 'file');
  assert.deepEqual((await files.stat('docs')).type, 'dir');
  const missing = await files.stat('nope.txt');
  assert.equal(missing.exists, false);
  assert.equal(missing.type, 'missing');
});

test('read отдаёт контент+хэш, отсутствие — graceful, бинарь — громко', async () => {
  const { files } = await tempWorkspace();
  const got = await files.read('game.js');
  assert.equal(got.exists, true);
  assert.equal(got.content, 'let x = 1;\n');
  assert.match(got.hash, /^[0-9a-f]{64}$/);

  const absent = await files.read('nope.txt');
  assert.equal(absent.exists, false);
  assert.equal(absent.content, '');
  assert.equal(absent.hash, null);

  await assert.rejects(() => files.read('bin.dat'), (e) => e.code === 'BINARY_FILE');
  await assert.rejects(() => files.read('docs'), (e) => e.code === 'NOT_A_FILE');
});

test('write создаёт вложенные папки и пишет атомарно; read видит результат', async () => {
  const { files } = await tempWorkspace();
  await files.write('src/deep/app.js', 'export const y = 2;\n');
  const got = await files.read('src/deep/app.js');
  assert.equal(got.content, 'export const y = 2;\n');
});

test('delete убирает файл (idempotent)', async () => {
  const { files } = await tempWorkspace();
  await files.delete('game.js');
  assert.equal((await files.stat('game.js')).exists, false);
  await files.delete('game.js'); // повторно — без ошибки (force)
});

test('list строит дерево, скрывает node_modules/.git, чтит denied-маску', async () => {
  const { files } = await tempWorkspace();
  const tree = await files.list({ denied: ['*.png'] });
  assert.match(tree.text, /game\.js/);
  assert.match(tree.text, /docs\//);
  assert.doesNotMatch(tree.text, /node_modules/);
  assert.doesNotMatch(tree.text, /cover\.png/);
  assert.equal(tree.unavailable, false);
  assert.ok(tree.entries.some((e) => e.path === 'docs' && e.type === 'dir'));
});

test('unavailable ≠ empty: нечитаемый корень помечается unavailable', async () => {
  const files = createNodeFilesPort({ root: path.join(os.tmpdir(), 'itera-does-not-exist-xyz') });
  const tree = await files.list();
  assert.equal(tree.unavailable, true);
  assert.equal(tree.empty, false);
});

test('пустой воркспейс — empty, не unavailable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-empty-'));
  const tree = await createNodeFilesPort({ root }).list();
  assert.equal(tree.empty, true);
  assert.equal(tree.unavailable, false);
});

test('escape за пределы корня блокируется', async () => {
  const { files } = await tempWorkspace();
  await assert.rejects(() => files.read('../secret'), (e) => e.code === 'UNSAFE_PATH' || e.code === 'PATH_ESCAPES_ROOT');
});

test('симлинк: read блокирует, stat отражает', async () => {
  const { root, files } = await tempWorkspace();
  await fs.symlink(path.join(root, 'game.js'), path.join(root, 'link.js'));
  assert.equal((await files.stat('link.js')).type, 'symlink');
  await assert.rejects(() => files.read('link.js'), (e) => e.code === 'SYMLINK_BLOCKED');
});
