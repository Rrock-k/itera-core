'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ensureRunnerServiceForWorkspace,
  runnerProjectVolume,
  runnerServiceBlock,
  upsertRunnerService,
} = require('../src/compose-runners');
const { reconcileContainerRunners } = require('../src/server');

test('runner compose service block mounts workspace and runner data', () => {
  const workspace = {
    id: 'new-project',
    root: 'workspaces/new-project',
    runner: {
      mode: 'container',
      http: { port: 17374 },
      container: {
        name: 'itera-project-new-project',
        workspaceRoot: 'workspaces/new-project',
      },
    },
  };

  assert.equal(runnerProjectVolume(workspace), './workspaces/new-project:/project');
  const block = runnerServiceBlock(workspace);
  assert.match(block, /  itera-project-new-project:/);
  assert.match(block, /ITERA_WORKSPACE_ID: "new-project"/);
  assert.match(block, /pnpm_config_store_dir: "\/data\/pnpm-store"/);
  assert.match(block, /- \.\/packages:\/packages:ro/);
  assert.match(block, /- \.\/node_modules:\/node_modules:ro/);
  assert.match(block, /- \.\/workspaces\/new-project:\/project/);
  assert.match(block, /- \.\/data\/runners\/new-project:\/data/);
});

test('runner compose service mounts an absolute existing folder as the project root', () => {
  const workspace = {
    id: 'external-project',
    root: '/srv/projects/external project',
    runner: {
      mode: 'container',
      container: {
        name: 'itera-project-external-project',
        workspaceRoot: '/srv/projects/external project',
      },
    },
  };

  assert.equal(runnerProjectVolume(workspace), '"/srv/projects/external project:/project"');
  assert.match(
    runnerServiceBlock(workspace),
    /- "\/srv\/projects\/external project:\/project"/
  );
  assert.match(
    runnerServiceBlock(workspace),
    /.\/data\/runners\/external-project\/node_modules:\/project\/node_modules/
  );
});

test('upsertRunnerService adds and updates a deterministic service block', () => {
  const workspace = {
    id: 'demo',
    root: 'workspaces/demo',
    runner: {
      http: { port: 17374 },
      container: {
        name: 'itera-project-demo',
        workspaceRoot: 'workspaces/demo',
      },
    },
  };
  const base = [
    'services:',
    '  itera:',
    '    image: node',
    '',
  ].join('\n');

  const added = upsertRunnerService(base, workspace);
  assert.equal(added.changed, true);
  assert.equal(added.action, 'added');
  assert.match(added.content, /  itera-project-demo:/);

  const updated = upsertRunnerService(added.content.replace('./workspaces/demo:/project', './old:/project'), workspace);
  assert.equal(updated.changed, true);
  assert.equal(updated.action, 'updated');
  assert.match(updated.content, /- \.\/workspaces\/demo:\/project/);
  assert.doesNotMatch(updated.content, /- \.\/old:\/project/);
});

test('upsertRunnerService keeps runner services inside services before top-level volumes', () => {
  const workspace = {
    id: 'demo',
    root: 'workspaces/demo',
    runner: {
      http: { port: 17374 },
      container: {
        name: 'itera-project-demo',
        workspaceRoot: 'workspaces/demo',
      },
    },
  };
  const base = [
    'services:',
    '  itera:',
    '    image: node',
    '',
    'volumes:',
    '  postgres-data:',
    '',
  ].join('\n');

  const added = upsertRunnerService(base, workspace);
  const serviceIndex = added.content.indexOf('  itera-project-demo:');
  const volumesIndex = added.content.indexOf('\nvolumes:');

  assert.notEqual(serviceIndex, -1);
  assert.notEqual(volumesIndex, -1);
  assert.ok(serviceIndex < volumesIndex);
  assert.match(added.content.slice(volumesIndex), /^\nvolumes:\n  postgres-data:\n$/);
});

test('ensureRunnerServiceForWorkspace creates the runner node_modules bind source', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-compose-runner-'));
  const composePath = path.join(dir, 'docker-compose.yml');
  fs.writeFileSync(composePath, 'services:\n  gate:\n    image: node\n');

  const workspace = {
    id: 'external-project',
    root: '/srv/projects/external-project',
    runner: {
      mode: 'container',
      http: { port: 17374 },
      container: {
        name: 'itera-project-external-project',
        workspaceRoot: '/srv/projects/external-project',
      },
    },
  };

  await ensureRunnerServiceForWorkspace({ composePath, workspace });

  assert.equal(
    fs.statSync(path.join(dir, 'data', 'runners', 'external-project', 'node_modules')).isDirectory(),
    true
  );
});

test('startup reconciliation ensures every container runner even when compose is unchanged', async () => {
  const ensured = [];
  const provisioned = [];
  const runtime = {
    workspaceRegistry: {
      root: '/tmp/itera-test',
      listPublic() {
        return [
          { id: 'container-a', runner: { mode: 'container' } },
          { id: 'browser-only', runner: { mode: 'webcontainer' } },
          { id: 'container-b', runner: { mode: 'container' } },
        ];
      },
    },
    hostCommands: {
      async enqueueRunnerEnsure(workspaceId) {
        provisioned.push(workspaceId);
        return { ok: true, workspaceId };
      },
    },
  };

  const result = await reconcileContainerRunners(runtime, {
    async ensureRunnerService({ composePath, workspace }) {
      ensured.push({ composePath, workspaceId: workspace.id });
      return { changed: false, action: 'unchanged' };
    },
  });

  assert.deepEqual(ensured, [
    { composePath: path.join('/tmp/itera-test', 'docker-compose.yml'), workspaceId: 'container-a' },
    { composePath: path.join('/tmp/itera-test', 'docker-compose.yml'), workspaceId: 'container-b' },
  ]);
  assert.deepEqual(provisioned, ['container-a', 'container-b']);
  assert.equal(result.length, 2);
  assert.equal(result[0].runnerCompose.changed, false);
});
