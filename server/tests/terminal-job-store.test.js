'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTerminalJobStore } = require('../src/terminal-job-store');

function makeStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-terminal-job-store-'));
  const dataDir = path.join(root, 'data');
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    dataDir,
    projectRoot,
    store: createTerminalJobStore({ dataDir, projectRoot })
  };
}

async function waitForFinished(store, executionId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await store.status(executionId);
    if (['completed', 'failed', 'lost'].includes(job.state)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Terminal job ${executionId} did not finish within ${timeoutMs}ms.`);
}

test('Runner terminal job result and output remain durable across store recreation', async (t) => {
  const fixture = makeStore(t);
  const request = {
    requestId: 'durable-completion',
    executionId: 'terminal-durable-completion',
    command: process.execPath,
    args: ['-e', 'process.stdout.write("hello"); process.stderr.write("warning")'],
    timeoutMs: 3000
  };

  const started = await fixture.store.start(request);
  assert.equal(started.created, true);
  assert.equal(started.reused, false);
  assert.equal(started.job.executionId, request.executionId);
  assert.ok(['queued', 'running', 'completed'].includes(started.job.state));

  const finished = await waitForFinished(fixture.store, request.executionId);
  assert.equal(finished.state, 'completed');

  const recreatedStore = createTerminalJobStore({
    dataDir: fixture.dataDir,
    projectRoot: fixture.projectRoot
  });
  const status = await recreatedStore.status(request.executionId);
  const stdout = await recreatedStore.output(request.executionId, 'stdout');
  const stderr = await recreatedStore.output(request.executionId, 'stderr');

  assert.equal(status.state, 'completed');
  assert.equal(status.result.code, 0);
  assert.equal(status.result.timedOut, false);
  assert.equal(status.result.stdoutPreview, 'hello');
  assert.equal(status.result.stderrPreview, 'warning');
  assert.equal(status.result.stdoutTruncated, false);
  assert.equal(status.result.stderrTruncated, false);

  assert.equal(stdout.bytes, 5);
  assert.equal(stderr.bytes, 7);
  assert.equal(fs.readFileSync(stdout.filePath, 'utf8'), 'hello');
  assert.equal(fs.readFileSync(stderr.filePath, 'utf8'), 'warning');
});

test('Runner timeout terminates a terminal job process group', async (t) => {
  const fixture = makeStore(t);
  const childScript = path.join(fixture.projectRoot, 'spawn-child.js');
  await fs.promises.writeFile(childScript, [
    "const { spawn } = require('node:child_process');",
    "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
    'setInterval(() => {}, 1000);',
    ''
  ].join('\n'));

  const executionId = 'terminal-timeout-process-group';
  await fixture.store.start({
    requestId: 'timeout-process-group',
    executionId,
    command: process.execPath,
    args: [childScript],
    timeoutMs: 100
  });

  const status = await waitForFinished(fixture.store, executionId);
  assert.equal(status.state, 'failed');
  assert.equal(status.result.timedOut, true);
});

test('Runner rejects shell command lines instead of treating them as executable names', async (t) => {
  const { store } = makeStore(t);

  await assert.rejects(
    () => store.start({
      requestId: 'shell-line-rejected',
      executionId: 'terminal-shell-line-rejected',
      command: 'pwd && node --version',
      timeoutMs: 3000
    }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'RUNNER_TERMINAL_COMMAND_INVALID');
      assert.match(error.message, /command "\/bin\/sh" with args/);
      return true;
    }
  );
});

test('Runner durably records spawn ENOENT instead of losing the worker', async (t) => {
  const fixture = makeStore(t);
  const executionId = 'terminal-missing-executable';
  const started = await fixture.store.start({
    requestId: 'missing-executable',
    executionId,
    command: 'itera-executable-that-does-not-exist',
    timeoutMs: 3000
  });

  assert.equal(started.created, true);
  const finished = await waitForFinished(fixture.store, executionId);
  const status = await fixture.store.status(executionId);

  assert.equal(finished.state, 'failed');
  assert.equal(status.state, 'failed');
  assert.equal(status.result.code, -1);
  assert.equal(status.result.error.code, 'ENOENT');
  assert.match(status.result.error.message, /spawn .* ENOENT/);
  assert.equal(
    fs.existsSync(path.join(fixture.dataDir, 'terminal-jobs', executionId, 'exit.json')),
    true
  );
});

test('Runner reuses the same executionId only for the identical request', async (t) => {
  const { store } = makeStore(t);
  const request = {
    requestId: 'idempotent-request',
    executionId: 'terminal-idempotent-request',
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write("done"), 25)'],
    timeoutMs: 3000
  };

  const first = await store.start(request);
  const repeated = await store.start({ ...request });

  assert.equal(first.created, true);
  assert.equal(first.reused, false);
  assert.equal(repeated.created, false);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.job.executionId, request.executionId);

  await assert.rejects(
    () => store.start({
      ...request,
      args: ['-e', 'process.stdout.write("different")']
    }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'RUNNER_TERMINAL_EXECUTION_CONFLICT');
      return true;
    }
  );

  const finished = await waitForFinished(store, request.executionId);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.result.stdoutPreview, 'done');
});

test('Runner atomically claims concurrent starts for one executionId', async (t) => {
  const { store } = makeStore(t);
  const executionId = 'terminal-concurrent-claim';
  const request = {
    requestId: 'concurrent-claim',
    executionId,
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write("once"), 40)'],
    timeoutMs: 3000
  };

  const identical = await Promise.all([
    store.start({ ...request }),
    store.start({ ...request })
  ]);

  assert.equal(identical.filter((result) => result.created === true).length, 1);
  assert.equal(identical.filter((result) => result.reused === true).length, 1);
  assert.equal(identical.every((result) => result.job.executionId === executionId), true);

  const finished = await waitForFinished(store, executionId);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.result.stdoutPreview, 'once');
});

test('Runner rejects one of two conflicting concurrent requests for one executionId', async (t) => {
  const { store } = makeStore(t);
  const executionId = 'terminal-concurrent-conflict';
  const base = {
    requestId: 'concurrent-conflict',
    executionId,
    command: process.execPath,
    timeoutMs: 3000
  };

  const outcomes = await Promise.allSettled([
    store.start({ ...base, args: ['-e', 'process.stdout.write("left")'] }),
    store.start({ ...base, args: ['-e', 'process.stdout.write("right")'] })
  ]);

  const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(fulfilled[0].value.created, true);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(rejected[0].reason.code, 'RUNNER_TERMINAL_EXECUTION_CONFLICT');

  const finished = await waitForFinished(store, executionId);
  assert.equal(finished.state, 'completed');
  assert.ok(['left', 'right'].includes(finished.result.stdoutPreview));
});

test('Runner marks a job lost when its worker died even if the child PID is alive', async (t) => {
  const fixture = makeStore(t);
  const executionId = 'terminal-orphaned-running';
  const jobDir = path.join(fixture.dataDir, 'terminal-jobs', executionId);
  const oldMs = Date.now() - 30_000;
  const job = {
    schema: 'itera.terminal-job.v1',
    requestId: 'orphaned-running',
    executionId,
    requestHash: 'test-hash',
    command: process.execPath,
    args: ['-e', 'process.stdout.write("never")'],
    cwd: fixture.projectRoot,
    cwdRelative: null,
    timeoutMs: 3000,
    stdin: null,
    state: 'running',
    workerPid: 99999999,
    childPid: process.pid,
    result: null,
    output: { stdout: 'stdout.log', stderr: 'stderr.log' },
    createdAt: new Date(oldMs).toISOString(),
    createdAtMs: oldMs,
    queuedAt: new Date(oldMs).toISOString(),
    queuedAtMs: oldMs,
    startedAt: new Date(oldMs).toISOString(),
    startedAtMs: oldMs,
    finishedAt: null,
    durationMs: null,
    updatedAt: new Date(oldMs).toISOString(),
    updatedAtMs: oldMs
  };

  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'job.json'), `${JSON.stringify(job, null, 2)}\n`);
  fs.writeFileSync(path.join(jobDir, 'stdout.log'), 'partial output\n');
  fs.writeFileSync(path.join(jobDir, 'stderr.log'), 'partial error\n');

  const status = await fixture.store.status(executionId);
  const stdout = await fixture.store.output(executionId, 'stdout');
  const stderr = await fixture.store.output(executionId, 'stderr');

  assert.equal(status.state, 'lost');
  assert.equal(status.result.code, -1);
  assert.equal(status.result.error.code, 'RUNNER_TERMINAL_EXECUTION_LOST');
  assert.equal(fs.readFileSync(stdout.filePath, 'utf8'), 'partial output\n');
  assert.equal(fs.readFileSync(stderr.filePath, 'utf8'), 'partial error\n');
  assert.equal(fs.existsSync(path.join(jobDir, 'exit.json')), true);
  assert.deepEqual(await fixture.store.active(), []);
});
