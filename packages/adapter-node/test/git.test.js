import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PORT_SPECS } from '@itera/core';
import { createNodeGitPort } from '../src/index.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function tempRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-git-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  return root;
}

test('GitPort реализует все методы контракта', () => {
  const port = createNodeGitPort({ root: os.tmpdir() });
  for (const method of PORT_SPECS.git) {
    assert.equal(typeof port[method], 'function', `git.${method}`);
  }
});

test('info: репозиторий распознаётся, prefix пуст (воркспейс = репо)', async () => {
  const root = await tempRepo();
  const info = await createNodeGitPort({ root }).info();
  assert.equal(info.ok, true);
  assert.equal(info.prefix, '');
});

test('info: не-репозиторий помечается ok:false', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-nogit-'));
  const info = await createNodeGitPort({ root }).info();
  assert.equal(info.ok, false);
  assert.match(info.reason, /not-a-git-worktree|git-unavailable/);
});

test('preflight → commit создаёт коммит; listTracked видит файл', async () => {
  const root = await tempRepo();
  const port = createNodeGitPort({ root });
  await fs.writeFile(path.join(root, 'game.js'), 'let x = 1;\n');

  const pre = await port.preflight(['game.js']);
  assert.equal(pre.ok, true);

  const res = await port.commit(['game.js'], 'itera(test): add game\n\nbody line');
  assert.equal(res.ok, true);
  assert.match(res.commit, /^[0-9a-f]{7,12}$/);

  const tracked = await port.listTracked();
  assert.ok(tracked.includes('game.js'));
});

test('preflight ловит уже застейдженные target-файлы', async () => {
  const root = await tempRepo();
  const port = createNodeGitPort({ root });
  await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', 'a.txt');

  const pre = await port.preflight(['a.txt']);
  assert.equal(pre.ok, false);
  assert.equal(pre.reason, 'staged-targets');
});

test('commit без изменений — ok со skip-причиной', async () => {
  const root = await tempRepo();
  const port = createNodeGitPort({ root });
  await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
  await port.commit(['a.txt'], 'itera(test): a');

  const again = await port.commit(['a.txt'], 'itera(test): a again');
  assert.equal(again.ok, true);
  assert.equal(again.reason, 'no-git-diff-after-apply');
});
