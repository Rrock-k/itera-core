'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceRegistry } = require('../src/workspace-registry');
const { writeJsonAtomic } = require('../src/util');
const {
  TRIGGERS,
  agentsMdUpdateText,
  buildPackContext,
  loadAgentsMd,
  promptMapModel,
  reminderPeriodicForOrdinal,
  renderPack,
  triggerById
} = require('../src/prompt-registry');

async function tempRegistry() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-prompt-triggers-'));
  const root = path.join(dir, 'project');
  await fs.mkdir(path.join(root, 'workspaces/demo'), { recursive: true });
  const configPath = path.join(dir, 'workspaces.json');
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'demo', name: 'Demo', root: 'workspaces/demo', allowed: ['**/*'], denied: [] }
    ]
  });
  return new WorkspaceRegistry(configPath).load();
}

function runnerClientWith({ tree, files = {} } = {}) {
  return {
    async fileList() {
      return tree || { text: 'game.js', entries: [{ path: 'game.js', type: 'file' }], empty: false, unavailable: false, truncated: false, depth: 2 };
    },
    async fileRead(workspace, filePath) {
      if (!(filePath in files)) {
        const error = new Error(`File not found: ${filePath}`);
        error.status = 404;
        throw error;
      }
      return { content: files[filePath], hash: 'runner-hash' };
    }
  };
}

test('TRIGGERS declare every delivery reason including reminder cadence', () => {
  const ids = TRIGGERS.map((trigger) => trigger.id);
  assert.deepEqual(ids, [
    'session-start',
    'agent-idle',
    'command-report',
    'agents-md-changed',
    'contract-version-changed',
    'error-report',
    'preview-failed',
    'agent-request'
  ]);
  for (const trigger of TRIGGERS) {
    assert.ok(trigger.title, `${trigger.id} has title`);
    assert.ok(trigger.when, `${trigger.id} has when`);
    assert.ok(Array.isArray(trigger.delivers) && trigger.delivers.length, `${trigger.id} delivers`);
    assert.ok(trigger.deliveredBy, `${trigger.id} has deliveredBy`);
  }
  const idle = triggerById('agent-idle');
  assert.deepEqual(idle.delivers, ['reminder']);
  assert.match(idle.when, /Gate/);
  assert.match(idle.deliveredBy, /Gate/);
  assert.doesNotMatch(idle.deliveredBy, /auto-next/i);
  assert.deepEqual(triggerById('command-report').cadence, { firstFull: true, fullEveryN: 8 });
  assert.deepEqual(triggerById('agents-md-changed').cadence, { fullEveryN: 10 });
  assert.equal(triggerById('nope'), null);
});

test('reminder cadence: full on first and every 8th delivery', () => {
  assert.equal(reminderPeriodicForOrdinal(1), true);
  assert.equal(reminderPeriodicForOrdinal(2), false);
  assert.equal(reminderPeriodicForOrdinal(7), false);
  assert.equal(reminderPeriodicForOrdinal(8), true);
  assert.equal(reminderPeriodicForOrdinal(9), false);
  assert.equal(reminderPeriodicForOrdinal(16), true);
});

test('boot pack carries workspace AGENTS.md with hash in context', async () => {
  const workspaceRegistry = await tempRegistry();
  const runnerClient = runnerClientWith({
    files: { 'AGENTS.md': '# Demo agent guide\n\nPrefer edit over update.' }
  });

  const ctx = await buildPackContext({ workspaceRegistry, store: null, workspaceId: 'demo', runnerClient });
  assert.equal(ctx.agentsMd.available, true);
  assert.match(ctx.agentsMd.hash, /^[a-f0-9]{64}$/);

  const boot = renderPack('boot', ctx);
  assert.match(boot.text, /Инструкции проекта \(AGENTS\.md\):/);
  assert.match(boot.text, /Prefer edit over update\./);
  const block = boot.blocks.find((item) => item.id === 'agents_md');
  assert.ok(block && block.chars > 0);
  assert.equal(boot.overBudget, false);

  const reference = renderPack('reference', ctx);
  assert.match(reference.text, /Prefer edit over update\./);
});

test('boot pack renders without AGENTS.md and never fails on runner errors', async () => {
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: runnerClientWith({ files: {} })
  });
  assert.equal(ctx.agentsMd.available, false);
  assert.equal(ctx.agentsMd.hash, null);

  const boot = renderPack('boot', ctx);
  assert.equal(boot.text.includes('AGENTS.md):'), false);
  const block = boot.blocks.find((item) => item.id === 'agents_md');
  assert.equal(block.chars, 0);
});

test('oversized AGENTS.md is truncated with a visible marker', async () => {
  const workspaceRegistry = await tempRegistry();
  const runnerClient = runnerClientWith({ files: { 'AGENTS.md': 'x'.repeat(5000) } });
  const workspace = workspaceRegistry.get('demo');
  const agentsMd = await loadAgentsMd(workspace, runnerClient);
  assert.ok(agentsMd.text.length < 5000);
  assert.match(agentsMd.text, /\[AGENTS\.md обрезан/);
});

test('agentsMdUpdateText wraps instructions in a marked block', () => {
  assert.equal(agentsMdUpdateText({}), '');
  const text = agentsMdUpdateText({ text: 'Guide body' });
  assert.match(text, /^ITERA_PROJECT_INSTRUCTIONS_V1\n/);
  assert.match(text, /Guide body/);
  assert.match(text, /END_ITERA_PROJECT_INSTRUCTIONS$/);
});

test('prompt map model exposes triggers alongside packs', async () => {
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: runnerClientWith({ files: { 'AGENTS.md': 'Guide' } })
  });
  ctx.errorCommand = 'edit';
  ctx.errorReason = 'sample';
  const model = promptMapModel(ctx);
  assert.equal(Array.isArray(model.triggers), true);
  assert.equal(model.triggers.length, TRIGGERS.length);
  const bootPack = model.packs.find((pack) => pack.pack === 'boot');
  assert.ok(bootPack.blocks.some((block) => block.id === 'agents_md'));
});
