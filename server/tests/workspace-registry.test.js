'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceRegistry, normalizeRunnerConfig } = require('../src/workspace-registry');
const { writeJsonAtomic } = require('../src/util');

test('loads explicit workspaces inside the registry root', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(path.join(root, 'workspaces/demo'), { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      {
        id: 'itera-core',
        name: 'Itera Core',
        root: '.',
        allowed: ['extension/**', 'server/**'],
        denied: ['server/private/**'],
        validators: ['extension'],
        afterApply: [{ ifChanged: 'extension/**', action: 'reload-extension' }]
      },
      {
        id: 'demo',
        root: 'workspaces/demo',
        allowed: ['**/*'],
        denied: ['node_modules/**'],
        git: false,
        runner: {
          mode: 'container',
          container: {
            name: 'itera-project-demo',
            image: 'itera-demo-runner:test',
            workdir: '/project',
            previewPort: 5173
          }
        }
      }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const core = registry.get('itera-core');
  const demo = registry.get('demo');

  assert.equal(core.protocolProject, 'itera');
  assert.equal(core.root, root);
  assert.equal(core.rootRelative, '.');
  assert.equal(core.isAllowedPath('extension/popup.js'), true);
  assert.equal(core.isAllowedPath('server/private/token.js'), false);
  assert.equal(core.afterApply[0].action, 'reload-extension');
  assert.equal(core.runner.mode, 'container');
  assert.equal(core.runner.container.enabled, true);
  assert.equal(core.runner.container.name, 'itera-project-itera-core');
  assert.equal(core.runner.container.workdir, '/project');
  assert.equal(core.runner.container.workspaceRoot, '.');

  assert.equal(demo.root, path.join(root, 'workspaces/demo'));
  assert.equal(demo.rootRelative, 'workspaces/demo');
  assert.equal(demo.git.enabled, false);
  assert.equal(demo.runner.mode, 'container');
  assert.equal(demo.runner.container.enabled, true);
  assert.equal(demo.runner.container.name, 'itera-project-demo');
  assert.equal(demo.runner.container.image, 'itera-demo-runner:test');
  assert.equal(demo.runner.container.workdir, '/project');
  assert.equal(demo.runner.container.projectDir, '/project');
  assert.equal(demo.runner.container.workspaceRoot, 'workspaces/demo');
  assert.equal(demo.runner.container.previewPort, 5173);

  assert.deepEqual(registry.listPublic().map((workspace) => workspace.id), ['itera-core', 'demo']);
  assert.equal(registry.listPublic().find((workspace) => workspace.id === 'demo').runner.container.enabled, true);
  assert.equal(registry.getProject('demo').runner.mode, 'container');
  assert.equal(registry.registryForWorkspace('demo').listPublic()[0].runner.mode, 'container');
});

test('loads WebContainer workspaces without synthesizing container configuration', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(path.join(root, 'workspaces/browser'), { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      {
        id: 'browser',
        root: 'workspaces/browser',
        allowed: ['**/*'],
        runner: {
          mode: 'webcontainer',
          // Legacy startCommand/previewPort are ignored: the preview contract now
          // lives solely in the project's .itera/preview.json.
          webcontainer: {
            startCommand: 'npm run dev',
            previewPort: 4173
          }
        }
      }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const browser = registry.get('browser');

  assert.equal(browser.runner.mode, 'webcontainer');
  assert.deepEqual(browser.runner.webcontainer, {});
  assert.equal(browser.runner.container, undefined);
  assert.equal(browser.runner.http, undefined);
  assert.equal(browser.runner.app, undefined);
  assert.equal(registry.listPublic()[0].runner.mode, 'webcontainer');
  assert.equal(registry.getProject('browser').runner.mode, 'webcontainer');
});

test('rejects workspaces that escape the registry root', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [{ id: 'outside', root: '../outside', allowed: ['**/*'] }]
  });

  await assert.rejects(() => new WorkspaceRegistry(configPath).load(), /escapes registry root/);
});

test('rejects duplicate workspace ids', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'demo', root: '.', allowed: ['**/*'] },
      { id: 'demo', root: '.', allowed: ['**/*'] }
    ]
  });

  await assert.rejects(() => new WorkspaceRegistry(configPath).load(), /Duplicate workspace id/);
});

test('rejects invalid runner container configuration', () => {
  assert.throws(
    () => normalizeRunnerConfig({ mode: 'shared' }, 'demo', 'workspaces/demo', 'workspaces.json'),
    /Invalid runner mode/
  );

  assert.throws(
    () => normalizeRunnerConfig({ mode: 'docker-socket' }, 'demo', 'workspaces/demo', 'workspaces.json'),
    /Invalid runner mode/
  );

  assert.throws(
    () => normalizeRunnerConfig({ mode: 'container', container: { name: '-bad' } }, 'demo', 'workspaces/demo', 'workspaces.json'),
    /Invalid runner container name/
  );

  assert.throws(
    () => normalizeRunnerConfig({ mode: 'container', container: { workdir: 'relative' } }, 'demo', 'workspaces/demo', 'workspaces.json'),
    /workdir must be absolute/
  );

  assert.throws(
    () => normalizeRunnerConfig({ mode: 'container', container: { previewPort: 99999 } }, 'demo', 'workspaces/demo', 'workspaces.json'),
    /Invalid runner container previewPort/
  );
});

test('created container workspaces get an explicit container runner contract', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const created = await registry.create({ name: 'New Project', runner: { mode: 'container' } });

  assert.equal(created.id, 'new-project');
  assert.equal(created.rootRelative, 'workspaces/new-project');
  assert.equal(created.runner.mode, 'container');
  assert.equal(created.runner.container.enabled, true);
  assert.equal(created.runner.container.name, 'itera-project-new-project');
  assert.equal(created.runner.container.workspaceRoot, 'workspaces/new-project');
  assert.equal(created.runner.container.workdir, '/project');
  assert.equal(created.runner.http.port, 17374);

  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.deepEqual(stored.workspaces.find((workspace) => workspace.id === 'new-project').runner, {
    mode: 'container',
    http: {
      port: 17374,
      healthPath: '/api/runner/health',
      timeoutMs: 1500,
    },
    container: {
      enabled: true,
      name: 'itera-project-new-project',
      workspaceRoot: 'workspaces/new-project',
      projectDir: '/project',
      workdir: '/project',
    },
  });
});

test('registers an existing absolute folder without copying or creating it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const externalRoot = path.join(dir, 'existing-project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(externalRoot, { recursive: true });
  await fs.writeFile(path.join(externalRoot, 'README.md'), 'existing');
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const registered = await registry.registerExisting({
    name: 'External App',
    rootPath: externalRoot,
    runner: { mode: 'container' }
  });

  assert.equal(registered.id, 'external-app');
  assert.equal(registered.root, externalRoot);
  assert.equal(registered.rootRelative, externalRoot.replace(/\\/g, '/'));
  assert.equal(registered.runner.mode, 'container');
  assert.equal(registered.runner.container.workspaceRoot, externalRoot.replace(/\\/g, '/'));
  assert.equal(await fs.readFile(path.join(externalRoot, 'README.md'), 'utf8'), 'existing');
  await assert.rejects(() => fs.stat(path.join(root, 'workspaces/external-app')), (error) => error.code === 'ENOENT');

  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(stored.workspaces.find((workspace) => workspace.id === 'external-app').root, externalRoot.replace(/\\/g, '/'));
  await assert.rejects(
    () => registry.registerExisting({ name: 'Duplicate Root', rootPath: externalRoot }),
    (error) => error.code === 'WORKSPACE_ROOT_ALREADY_REGISTERED'
  );
});

test('absolute folders inside the registry root are persisted as relative compose paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const existingRoot = path.join(root, 'apps/existing');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(existingRoot, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const registered = await registry.registerExisting({
    name: 'Existing App',
    rootPath: existingRoot
  });

  assert.equal(registered.root, existingRoot);
  assert.equal(registered.rootRelative, 'apps/existing');
  assert.equal(registered.runner.container.workspaceRoot, 'apps/existing');

  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(stored.workspaces.find((workspace) => workspace.id === 'existing-app').root, 'apps/existing');
});

test('existing workspace registration requires an absolute writable directory and container runtime', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const filePath = path.join(dir, 'not-a-directory.txt');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(filePath, 'file');
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  await assert.rejects(
    () => registry.registerExisting({ name: 'Relative', rootPath: 'relative/path' }),
    (error) => error.code === 'WORKSPACE_ROOT_ABSOLUTE_REQUIRED'
  );
  await assert.rejects(
    () => registry.registerExisting({ name: 'Missing', rootPath: path.join(dir, 'missing') }),
    (error) => error.code === 'WORKSPACE_ROOT_NOT_FOUND'
  );
  await assert.rejects(
    () => registry.registerExisting({ name: 'File', rootPath: filePath }),
    (error) => error.code === 'WORKSPACE_ROOT_NOT_DIRECTORY'
  );
  await assert.rejects(
    () => registry.registerExisting({ name: 'Browser', rootPath: root, runner: { mode: 'webcontainer' } }),
    (error) => error.code === 'WORKSPACE_EXISTING_RUNTIME_INVALID'
  );
});

test('created WebContainer workspaces contain no synthesized container contract', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  const created = await registry.create({
    name: 'Browser Project',
    runner: { mode: 'webcontainer' }
  });

  assert.equal(created.id, 'browser-project');
  assert.equal(created.rootRelative, 'workspaces/browser-project');
  assert.equal(created.runner.mode, 'webcontainer');
  assert.deepEqual(created.runner.webcontainer, {});
  assert.equal(created.runner.container, undefined);
  assert.equal(created.runner.http, undefined);
  assert.equal(created.runner.app, undefined);

  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.deepEqual(stored.workspaces.find((workspace) => workspace.id === 'browser-project').runner, {
    mode: 'webcontainer',
    webcontainer: {}
  });
});

test('workspace creation rejects unsupported runtime modes before writing config', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspaces-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });

  const registry = await new WorkspaceRegistry(configPath).load();
  await assert.rejects(
    () => registry.create({ name: 'Bad Runtime', runner: { mode: 'shared' } }),
    (error) => error.code === 'WORKSPACE_RUNNER_MODE_INVALID'
  );

  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.deepEqual(stored.workspaces.map((workspace) => workspace.id), ['itera-core']);
});
