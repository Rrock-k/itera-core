'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-project-runner-test-'));
const projectRoot = path.join(fixtureRoot, 'project');
const dataDir = path.join(fixtureRoot, 'data');
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(projectRoot, 'index.html'), '<!doctype html><h1>runner</h1>\n');
fs.writeFileSync(path.join(projectRoot, 'secret.txt'), 'blocked by policy\n');
fs.writeFileSync(path.join(projectRoot, '.env'), 'TOKEN=blocked\n');
process.env.ITERA_PROJECT_ROOT = projectRoot;
process.env.ITERA_DATA_DIR = dataDir;
process.env.ITERA_WORKSPACE_ID = 'runner-test';

const { buildRunnerSnapshot, createRunnerHealthPayload } = require('../src/project-runner');

test('project runner health payload exposes safe initial capabilities', async () => {
  const payload = await createRunnerHealthPayload();

  assert.equal(payload.name, 'itera-project-runner');
  assert.equal(payload.capabilities.health, true);
  assert.equal(payload.capabilities.terminal, true);
  assert.equal(payload.capabilities.tests, true);
  assert.equal(payload.capabilities.files, true);
  assert.equal(payload.capabilities.git, true);
  assert.equal(payload.capabilities.snapshot, true);
  assert.equal(payload.capabilities.terminalJobs, true);
  assert.equal(payload.capabilities.restartWhenIdle, true);
  assert.equal(payload.capabilities.processExec, undefined);
  assert.equal(payload.capabilities.apply, false);
  assert.equal(payload.lifecycle.restartPending, false);
  assert.equal(payload.lifecycle.activeTerminalJobCount, 0);
  assert.equal(typeof payload.projectRoot, 'string');
});

test('project runner builds snapshots from runner root and respects workspace policy', async () => {
  const payload = await buildRunnerSnapshot({
    requestId: 'runner-snapshot-test',
    projectId: 'itera',
    workspaceId: 'runner-test',
    workspaceLabel: 'Runner Test',
    workspaceRoot: '.',
    allowed: ['index.html'],
    denied: ['secret.txt'],
  });

  assert.equal(payload.ok, true);
  assert.equal(payload.workspaceId, 'runner-test');
  assert.equal(payload.runner.projectRoot, projectRoot);
  assert.equal(payload.snapshot.source, 'filesystem-gitignore-fallback');
  assert.equal(payload.files.some((file) => file.path === 'index.html'), true);
  assert.equal(payload.files.some((file) => file.path === 'secret.txt'), false);
  assert.equal(payload.files.some((file) => file.path === '.env'), false);
  assert.ok(payload.skippedFiles.some((file) => file.path === 'secret.txt' && file.reason === 'path-policy-denied'));
  assert.ok(payload.skippedFiles.some((file) => file.path === '.env' && file.reason === 'safety-excluded'));
  assert.ok(payload.attachments.some((attachment) => attachment.fileName.endsWith('.zip')));
});
