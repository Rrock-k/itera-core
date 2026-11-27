'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  captureWorkspaceSnapshot,
  createWorkspaceSnapshotWorker,
  listWorkspaceSnapshots,
  pruneWorkspaceSnapshots,
  snapshotRefPrefix,
} = require('../src/workspace-snapshots');

const DAY_MS = 24 * 60 * 60 * 1000;

function git(cwd, args) {
  return childProcess.execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim();
}

async function makeRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-snapshot-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'main']);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'one\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  return root;
}

function workspaceAt(root, overrides = {}) {
  return {
    id: 'demo',
    root,
    maxFileBytes: 2 * 1024 * 1024,
    git: { enabled: true, required: false, commitPrefix: 'demo', snapshots: { enabled: true } },
    ...overrides,
  };
}

test('a clean worktree costs nothing: no snapshot is created', async (t) => {
  const root = await makeRepo(t);
  const result = await captureWorkspaceSnapshot(workspaceAt(root));

  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'clean');
  assert.deepEqual(await listWorkspaceSnapshots(workspaceAt(root)), []);
});

test('uncommitted work is captured without touching the worktree, index, HEAD or branches', async (t) => {
  const root = await makeRepo(t);
  const headBefore = git(root, ['rev-parse', 'HEAD']);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'two\n');
  await fs.writeFile(path.join(root, 'untracked.txt'), 'new\n');

  const result = await captureWorkspaceSnapshot(workspaceAt(root));
  assert.equal(result.status, 'created');

  // Рабочее дерево и индекс пользователя остались ровно как были.
  assert.equal(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8'), 'two\n');
  assert.equal(git(root, ['rev-parse', 'HEAD']), headBefore);
  assert.equal(git(root, ['status', '--porcelain']), 'M tracked.txt\n?? untracked.txt');
  assert.equal(git(root, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');

  // А содержимое лежит в теневом ref-е и достаётся оттуда.
  assert.ok(result.ref.startsWith(snapshotRefPrefix('demo')));
  assert.equal(git(root, ['show', `${result.commit}:tracked.txt`]), 'two');
  assert.equal(git(root, ['show', `${result.commit}:untracked.txt`]), 'new');
});

test('a snapshot survives the git stash that wiped the worktree', async (t) => {
  const root = await makeRepo(t);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'work in progress\n');
  const snapshot = await captureWorkspaceSnapshot(workspaceAt(root));
  assert.equal(snapshot.status, 'created');

  git(root, ['stash']);
  assert.equal(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8'), 'one\n');

  // Это и есть смысл всей затеи: работа достаётся из рефа, а не из стеша.
  assert.equal(git(root, ['show', `${snapshot.commit}:tracked.txt`]), 'work in progress');
  assert.equal((await listWorkspaceSnapshots(workspaceAt(root))).length, 1);
});

test('an unchanged worktree does not pile up duplicate snapshots', async (t) => {
  const root = await makeRepo(t);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'two\n');

  const first = await captureWorkspaceSnapshot(workspaceAt(root), { nowMs: 1_000 });
  const second = await captureWorkspaceSnapshot(workspaceAt(root), { nowMs: 2_000 });

  assert.equal(first.status, 'created');
  assert.equal(second.status, 'skipped');
  assert.equal(second.reason, 'unchanged');
  assert.equal((await listWorkspaceSnapshots(workspaceAt(root))).length, 1);
});

test('ignored files stay out and oversize files are excluded per file', async (t) => {
  const root = await makeRepo(t);
  await fs.writeFile(path.join(root, '.gitignore'), 'ignored.txt\n');
  await fs.writeFile(path.join(root, 'ignored.txt'), 'noise\n');
  await fs.writeFile(path.join(root, 'huge.bin'), 'x'.repeat(4096));
  await fs.writeFile(path.join(root, 'small.txt'), 'keep\n');

  const workspace = workspaceAt(root, {
    git: { enabled: true, snapshots: { enabled: true, maxFileBytes: 1024 } },
  });
  const result = await captureWorkspaceSnapshot(workspace);
  assert.equal(result.status, 'created');

  const files = git(root, ['ls-tree', '-r', '--name-only', result.commit]).split('\n');
  assert.ok(files.includes('small.txt'));
  assert.ok(files.includes('.gitignore'));
  assert.ok(!files.includes('ignored.txt'), 'gitignored files must not be snapshotted');
  assert.ok(!files.includes('huge.bin'), 'files over the cap must not be snapshotted');
});

test('configured excludes are honoured', async (t) => {
  const root = await makeRepo(t);
  await fs.mkdir(path.join(root, 'generated'), { recursive: true });
  await fs.writeFile(path.join(root, 'generated', 'frame.png'), 'binary-ish\n');
  await fs.writeFile(path.join(root, 'source.js'), 'code\n');

  const workspace = workspaceAt(root, {
    git: { enabled: true, snapshots: { enabled: true, exclude: ['generated'] } },
  });
  const result = await captureWorkspaceSnapshot(workspace);

  const files = git(root, ['ls-tree', '-r', '--name-only', result.commit]).split('\n');
  assert.ok(files.includes('source.js'));
  assert.ok(!files.some((file) => file.startsWith('generated/')));
});

test('snapshots are disabled when the workspace disables git', async (t) => {
  const root = await makeRepo(t);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'two\n');

  const result = await captureWorkspaceSnapshot(workspaceAt(root, { git: { enabled: false } }));
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'disabled');
});

test('a directory that is not a git repository is skipped, not an error', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-plain-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const result = await captureWorkspaceSnapshot(workspaceAt(root));
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'not-a-git-repository');
});

test('retention keeps the newest and everything inside the day window', async (t) => {
  const root = await makeRepo(t);
  const nowMs = Date.now();

  // Пять снапшотов: три старше окна удержания, два внутри него.
  for (const [index, ageDays] of [30, 20, 10, 1, 0].entries()) {
    await fs.writeFile(path.join(root, 'tracked.txt'), `revision ${index}\n`);
    const captured = await captureWorkspaceSnapshot(workspaceAt(root), { nowMs: nowMs - ageDays * DAY_MS });
    assert.equal(captured.status, 'created');
  }
  assert.equal((await listWorkspaceSnapshots(workspaceAt(root))).length, 5);

  const pruned = await pruneWorkspaceSnapshots(workspaceAt(root), {
    nowMs,
    config: { keep: 2, keepDays: 7, enabled: true },
  });

  // Два новейших держит `keep`, остальные три старше семи дней и уходят.
  assert.equal(pruned.deleted.length, 3);
  const left = await listWorkspaceSnapshots(workspaceAt(root));
  assert.equal(left.length, 2);
  assert.deepEqual(
    left.map((entry) => Math.round((nowMs - entry.atMs) / DAY_MS)),
    [0, 1]
  );
});

test('retention never drops a snapshot that is still inside the day window', async (t) => {
  const root = await makeRepo(t);
  const nowMs = Date.now();

  for (const [index, ageHours] of [5, 3, 1].entries()) {
    await fs.writeFile(path.join(root, 'tracked.txt'), `revision ${index}\n`);
    await captureWorkspaceSnapshot(workspaceAt(root), { nowMs: nowMs - ageHours * 60 * 60 * 1000 });
  }

  // keep=1 сам по себе оставил бы один, но окно удержания важнее.
  const pruned = await pruneWorkspaceSnapshots(workspaceAt(root), {
    nowMs,
    config: { keep: 1, keepDays: 7, enabled: true },
  });

  assert.equal(pruned.deleted.length, 0);
  assert.equal((await listWorkspaceSnapshots(workspaceAt(root))).length, 3);
});

test('the worker walks every workspace and survives a broken one', async (t) => {
  const good = await makeRepo(t);
  const broken = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-broken-'));
  t.after(() => fs.rm(broken, { recursive: true, force: true }));
  await fs.writeFile(path.join(good, 'tracked.txt'), 'two\n');

  const warnings = [];
  const worker = createWorkspaceSnapshotWorker({
    workspaceRegistry: {
      workspaces: new Map([
        ['good', workspaceAt(good, { id: 'good' })],
        ['broken', workspaceAt(broken, { id: 'broken' })],
      ]),
    },
    logger: { warn: (message) => warnings.push(message) },
  });

  const results = await worker.tick();
  assert.equal(results.length, 2);
  assert.equal(results.find((item) => item.workspaceId === 'good').status, 'created');
  assert.equal(results.find((item) => item.workspaceId === 'broken').status, 'skipped');
  assert.deepEqual(warnings, []);
});
