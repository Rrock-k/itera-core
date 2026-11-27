import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWebContainerGitPort, createIsoGitFsFromWebContainerFs } from '../src/index.js';
import { nodeBackedWebFs } from './helpers.js';

test('без injected isomorphic-git GitPort честно недоступен', async () => {
  const git = createWebContainerGitPort();
  assert.deepEqual(await git.info(), { ok: false, reason: 'isomorphic-git-unavailable' });
  assert.equal((await git.preflight(['a.txt'])).ok, false);
  assert.equal((await git.commit(['a.txt'], 'msg')).ok, false);
  assert.deepEqual(await git.listTracked(), []);
});

test('injected isomorphic-git API используется для preflight/commit/listTracked', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-webcontainer-git-'));
  await fs.writeFile(path.join(root, 'a.txt'), 'changed\n');
  const webFs = nodeBackedWebFs(root);
  const isoFs = createIsoGitFsFromWebContainerFs(webFs);
  const calls = [];
  const fakeGit = {
    async resolveRef() {
      return 'HEAD';
    },
    async statusMatrix({ filepaths }) {
      calls.push(['statusMatrix', filepaths]);
      return filepaths.map((filepath) => [filepath, 1, 2, 1]);
    },
    async add({ filepath }) {
      calls.push(['add', filepath]);
    },
    async commit({ message, author }) {
      calls.push(['commit', message, author.email]);
      return 'abcdef1234567890';
    },
    async listFiles() {
      return ['a.txt'];
    }
  };

  const git = createWebContainerGitPort({ git: fakeGit, fs: isoFs, author: { name: 'A', email: 'a@example.com' } });
  assert.equal((await git.info()).ok, true);
  assert.deepEqual(await git.preflight(['a.txt']), { ok: true, paths: ['a.txt'] });
  const committed = await git.commit(['a.txt'], 'msg');
  assert.equal(committed.ok, true);
  assert.equal(committed.commit, 'abcdef123456');
  assert.deepEqual(await git.listTracked(), ['a.txt']);
  assert.ok(calls.some((call) => call[0] === 'add' && call[1] === 'a.txt'));
});
