import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addWebContainerMountFile,
  createWebContainerMountFromFiles,
  webContainerMountFile
} from '../src/index.js';

test('creates a WebContainer mount tree from source files', () => {
  const mount = createWebContainerMountFromFiles([
    { path: 'package.json', content: '{"type":"module"}\n' },
    { path: 'src/main.js', content: 'export const answer = 42;\n' },
    { path: '.itera/runtime.json', content: '{"runtime":"webcontainer"}\n' },
    { path: 'skipped.txt', ok: false, content: 'blocked' },
  ]);

  assert.deepEqual(mount['package.json'], webContainerMountFile('{"type":"module"}\n'));
  assert.equal(mount.src.directory['main.js'].file.contents, 'export const answer = 42;\n');
  assert.equal(
    mount['.itera'].directory['runtime.json'].file.contents,
    '{"runtime":"webcontainer"}\n',
  );
  assert.equal(mount['skipped.txt'], undefined);
});

test('can add one nested file to an existing mount root', () => {
  const mount = {};
  assert.equal(addWebContainerMountFile(mount, 'docs/readme.md', '# docs\n'), mount);
  assert.equal(mount.docs.directory['readme.md'].file.contents, '# docs\n');
});

test('rejects unsafe WebContainer mount paths', () => {
  assert.throws(() => createWebContainerMountFromFiles([{ path: '/absolute.txt', content: '' }]), /relative/);
  assert.throws(() => createWebContainerMountFromFiles([{ path: '../secret.txt', content: '' }]), /unsafe/);
  assert.throws(() => createWebContainerMountFromFiles([{ path: 'safe/../../secret.txt', content: '' }]), /unsafe/);
});
