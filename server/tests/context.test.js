'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ProjectRegistry } = require('../src/config');
const { WorkspaceRegistry } = require('../src/workspace-registry');
const { buildProjectContext, buildProjectSnapshotContext } = require('../src/server');
const {
  OPERATION_KIND,
  createWebContainerOperationBroker
} = require('../src/webcontainer-operation-broker');
const { writeJsonAtomic } = require('../src/util');

function memoryOperationStore() {
  const kinds = new Map();

  function key(workspaceId, kind) {
    return `${workspaceId}:${kind}`;
  }

  function records(workspaceId, kind) {
    const value = kinds.get(key(workspaceId, kind));
    return value ? [...value.values()] : [];
  }

  return {
    records,
    async listRecords(workspaceId, kind) {
      return records(workspaceId, kind);
    },
    async patchRecords(workspaceId, kind, patch = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      for (const id of patch.removeIds || []) current.delete(id);
      for (const item of patch.upsert || []) current.set(item.id, { ...item });
      kinds.set(mapKey, current);
      return [...current.values()];
    },
    async claimRecord(workspaceId, kind, id, options = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      const existing = current.get(id);
      if (!existing || existing[options.expectedField] !== options.expectedValue) return null;
      const next = { ...existing, ...options.record, id, workspaceId, kind };
      current.set(id, next);
      kinds.set(mapKey, current);
      return next;
    }
  };
}

async function waitForOperation(store, workspaceId, limit = 100) {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const [operation] = store.records(workspaceId, OPERATION_KIND);
    if (operation) return operation;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('WebContainer operation was not queued.');
}

async function waitForOperationCount(store, workspaceId, count, limit = 100) {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const operations = store.records(workspaceId, OPERATION_KIND);
    if (operations.length >= count) return operations;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Expected ${count} WebContainer operations.`);
}

function webContainerSnapshotRegistry(workspace, project) {
  return {
    get(id) {
      assert.equal(id, workspace.id);
      return workspace;
    },
    registryForWorkspace(id) {
      assert.equal(id, workspace.id);
      return {
        get(projectId) {
          assert.equal(projectId, project.id);
          return project;
        }
      };
    }
  };
}

test('buildProjectContext reads only allowed root project files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-'));
  const projectRoot = path.join(dir, 'project');
  await fs.mkdir(path.join(projectRoot, 'server/src'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'server/package.json'), '{"name":"demo"}\n');
  await fs.writeFile(path.join(projectRoot, 'server/src/server.js'), "console.log('ok');\n");
  await fs.writeFile(path.join(projectRoot, 'server/src/private.js'), "console.log('secret');\n");
  await fs.writeFile(path.join(dir, 'outside.js'), "console.log('outside');\n");

  const configPath = path.join(dir, 'projects.json');
  const workspacesPath = path.join(dir, 'workspaces.json');
  await writeJsonAtomic(configPath, {
    projects: [{
      id: 'itera',
      root: projectRoot,
      allowed: ['server/package.json', 'server/src/**/*.js'],
      denied: ['server/src/private.js'],
      validators: []
    }]
  });
  await writeJsonAtomic(workspacesPath, {
    protocolProject: 'itera',
    root: projectRoot,
    workspaces: [{
      id: 'itera-core',
      root: '.',
      allowed: ['server/package.json', 'server/src/**/*.js'],
      denied: ['server/src/private.js'],
      validators: []
    }]
  });

  const registry = await new ProjectRegistry(configPath).load();
  const workspaceRegistry = await new WorkspaceRegistry(workspacesPath).load();
  const workspace = workspaceRegistry.get('itera-core');
  const runnerClient = {
    async fileRead(runnerWorkspace, relativePath) {
      assert.equal(runnerWorkspace.id, 'itera-core');
      const content = await fs.readFile(path.join(projectRoot, relativePath), 'utf8');
      return {
        path: relativePath,
        exists: true,
        content,
        bytes: Buffer.byteLength(content),
        hash: null
      };
    }
  };

  const context = await buildProjectContext(registry, workspaceRegistry, runnerClient, {
    projectId: 'itera',
    workspaceId: 'itera-core',
    paths: ['server/package.json', 'server/src/server.js', 'server/src/private.js', '../outside.js']
  });

  assert.equal(context.ok, true);
  assert.equal(context.projectId, 'itera');
  assert.equal(context.workspaceId, 'itera-core');
  assert.equal(context.files.find((file) => file.path === 'server/package.json').ok, true);
  assert.match(context.files.find((file) => file.path === 'server/src/server.js').text, /console\.log/);
  assert.equal(context.files.find((file) => file.path === 'server/src/private.js').ok, false);
  assert.equal(context.files.find((file) => file.path === '../outside.js').ok, false);
});

test('buildProjectContext fails closed instead of reading host files without a container runner', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-fail-closed-'));
  const projectRoot = path.join(dir, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'secret.txt'), 'host fallback must not read this\n');

  const workspace = {
    id: 'legacy',
    name: 'Legacy',
    root: projectRoot,
    rootRelative: '.',
    runner: { mode: 'shared' },
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    root: projectRoot,
    workspaceId: 'legacy',
    workspaceLabel: 'Legacy',
    workspaceRootRelative: '.',
    allowed: ['**/*'],
    denied: [],
    maxFileBytes: 1024 * 1024,
  };
  const workspaceRegistry = {
    get(id) {
      assert.equal(id, 'legacy');
      return workspace;
    },
    registryForWorkspace(id) {
      assert.equal(id, 'legacy');
      return {
        get(projectId) {
          assert.equal(projectId, 'itera');
          return project;
        },
      };
    },
  };
  const runnerClient = {
    async fileRead() {
      throw new Error('runner should not be called for an invalid runtime contract');
    }
  };

  await assert.rejects(
    () => buildProjectContext(null, workspaceRegistry, runnerClient, {
      projectId: 'itera',
      workspaceId: 'legacy',
      paths: ['secret.txt'],
    }),
    (error) => error.code === 'RUNTIME_TARGET_UNSUPPORTED'
  );
});

test('buildProjectContext requires an explicit runner client when the workspace uses a container runner', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-runner-required-'));
  const projectRoot = path.join(dir, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'file.txt'), 'host fallback must not read this\n');

  const workspace = {
    id: 'demo',
    name: 'Demo',
    root: projectRoot,
    rootRelative: '.',
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo', workdir: '/project' },
    },
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    root: projectRoot,
    workspaceId: 'demo',
    workspaceLabel: 'Demo',
    workspaceRootRelative: '.',
    allowed: ['**/*'],
    denied: [],
    maxFileBytes: 1024 * 1024,
  };
  const workspaceRegistry = {
    get(id) {
      assert.equal(id, 'demo');
      return workspace;
    },
    registryForWorkspace(id) {
      assert.equal(id, 'demo');
      return {
        get(projectId) {
          assert.equal(projectId, 'itera');
          return project;
        },
      };
    },
  };

  await assert.rejects(
    () => buildProjectContext(null, workspaceRegistry, null, {
      projectId: 'itera',
      workspaceId: 'demo',
      paths: ['file.txt'],
    }),
    (error) => error.code === 'RUNNER_CLIENT_MISSING'
  );
});

test('buildProjectContext reads WebContainer files from Gate-owned snapshot without host or browser fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-webcontainer-'));
  await fs.writeFile(path.join(dir, 'README.md'), 'host fallback must not read this\n');

  const workspace = {
    id: 'browser',
    name: 'Browser',
    root: dir,
    rootRelative: '.',
    runner: { mode: 'webcontainer' },
    isAllowedPath(relativePath) {
      return relativePath === 'README.md';
    }
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    workspaceId: 'browser',
    workspaceLabel: 'Browser',
    workspaceRootRelative: '.',
    allowed: ['README.md'],
    denied: [],
    maxFileBytes: 1024 * 1024,
    isAllowedPath(relativePath) {
      return relativePath === 'README.md';
    }
  };
  const workspaceRegistry = {
    get(id) {
      assert.equal(id, 'browser');
      return workspace;
    },
    registryForWorkspace(id) {
      assert.equal(id, 'browser');
      return {
        get(projectId) {
          assert.equal(projectId, 'itera');
          return project;
        }
      };
    }
  };
  const browserContent = '# Browser-owned workspace\n';
  const store = memoryOperationStore();
  await store.patchRecords('browser', 'runtime', {
    upsert: [{
      id: 'runtime',
      target: 'webcontainer',
      workspaceId: 'browser',
      sources: [{ path: 'README.md', content: browserContent }]
    }]
  });

  const context = await buildProjectContext(null, workspaceRegistry, null, {
    projectId: 'itera',
    workspaceId: 'browser',
    paths: ['README.md']
  }, store);

  assert.equal(context.runtime.target, 'webcontainer');
  assert.equal(context.files[0].ok, true);
  assert.equal(context.files[0].text, browserContent);
  assert.equal(context.files[0].content, browserContent);
  assert.doesNotMatch(context.files[0].text, /host fallback/);
  assert.deepEqual(store.records('browser', OPERATION_KIND), []);
});

test('buildProjectSnapshotContext returns a valid empty Gate-owned WebContainer snapshot without container fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-empty-webcontainer-snapshot-'));
  await fs.writeFile(path.join(dir, 'host-only.txt'), 'Gate host fallback must not include this\n');

  const workspace = {
    id: 'browser',
    name: 'Browser',
    root: dir,
    rootRelative: '.',
    denied: [],
    maxFileBytes: 1024 * 1024,
    runner: { mode: 'webcontainer' },
    isAllowedPath() {
      return true;
    }
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    workspaceId: 'browser',
    workspaceLabel: 'Browser',
    workspaceRootRelative: '.',
    allowed: ['**/*'],
    denied: [],
    maxFileBytes: 1024 * 1024,
    isAllowedPath() {
      return true;
    }
  };
  const store = memoryOperationStore();

  const snapshot = await buildProjectSnapshotContext(
    webContainerSnapshotRegistry(workspace, project),
    null,
    {
      requestId: 'empty-browser-snapshot',
      projectId: 'itera',
      workspaceId: 'browser',
      include: ['snapshot']
    },
    store
  );

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.runtime.target, 'webcontainer');
  assert.equal(snapshot.snapshot.source, 'runtime-files-port');
  assert.equal(snapshot.snapshot.fileCount, 0);
  assert.deepEqual(snapshot.requestedPaths, []);
  assert.equal(snapshot.attachments.length, 2);
  assert.match(snapshot.attachments[1].content, /fileCount: 0/);
  assert.match(snapshot.attachments[1].content, /Gate host filesystem paths are not used/);
  assert.doesNotMatch(snapshot.attachments[1].content, /host-only\.txt/);
  assert.deepEqual(store.records('browser', OPERATION_KIND), []);
});

test('buildProjectSnapshotContext packages Gate-owned WebContainer sources instead of workspace.root', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-webcontainer-snapshot-'));
  await fs.writeFile(path.join(dir, 'README.md'), '# Host fallback content\n');

  const workspace = {
    id: 'browser',
    name: 'Browser',
    root: dir,
    rootRelative: '.',
    denied: [],
    maxFileBytes: 1024 * 1024,
    runner: { mode: 'webcontainer' },
    isAllowedPath(relativePath) {
      return relativePath === 'README.md';
    }
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    workspaceId: 'browser',
    workspaceLabel: 'Browser',
    workspaceRootRelative: '.',
    allowed: ['README.md'],
    denied: [],
    maxFileBytes: 1024 * 1024,
    isAllowedPath(relativePath) {
      return relativePath === 'README.md';
    }
  };
  const browserContent = '# Browser-owned content\n';
  const store = memoryOperationStore();
  await store.patchRecords('browser', 'runtime', {
    upsert: [{
      id: 'runtime',
      target: 'webcontainer',
      workspaceId: 'browser',
      sources: [{ path: 'README.md', content: browserContent }]
    }]
  });

  const snapshot = await buildProjectSnapshotContext(
    webContainerSnapshotRegistry(workspace, project),
    null,
    {
      requestId: 'browser-owned-snapshot',
      projectId: 'itera',
      workspaceId: 'browser',
      include: ['snapshot']
    },
    store
  );

  assert.equal(snapshot.snapshot.source, 'runtime-files-port');
  assert.equal(snapshot.snapshot.fileCount, 1);
  assert.equal(snapshot.files[0].path, 'README.md');
  assert.match(snapshot.attachments[1].content, /Browser-owned content/);
  assert.doesNotMatch(snapshot.attachments[1].content, /Host fallback content/);
  const zipText = Buffer.from(snapshot.attachments[0].contentBase64, 'base64').toString('utf8');
  assert.match(zipText, /Browser-owned content/);
  assert.doesNotMatch(zipText, /Host fallback content/);
  assert.deepEqual(store.records('browser', OPERATION_KIND), []);
});

test('buildProjectSnapshotContext routes snapshots through the container runner', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-context-snapshot-runner-'));
  const projectRoot = path.join(dir, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'file.txt'), 'host fallback must not read this\n');

  const workspace = {
    id: 'demo',
    name: 'Demo',
    root: projectRoot,
    rootRelative: '.',
    allowed: ['file.txt'],
    denied: ['secret.txt'],
    maxFileBytes: 12345,
    runner: {
      mode: 'container',
      container: { name: 'itera-project-demo', workdir: '/project' },
    },
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    root: projectRoot,
    workspaceId: 'demo',
    workspaceLabel: 'Demo',
    workspaceRootRelative: '.',
    allowed: workspace.allowed,
    denied: workspace.denied,
    maxFileBytes: workspace.maxFileBytes,
  };
  const workspaceRegistry = {
    get(id) {
      assert.equal(id, 'demo');
      return workspace;
    },
    registryForWorkspace(id) {
      assert.equal(id, 'demo');
      return {
        get(projectId) {
          assert.equal(projectId, 'itera');
          return project;
        },
      };
    },
  };
  const calls = [];
  const runnerClient = {
    async fetchSnapshot(runnerWorkspace, payload) {
      calls.push({ runnerWorkspace, payload });
      return {
        ok: true,
        requestId: payload.requestId,
        projectId: payload.projectId,
        files: [{ path: 'file.txt', ok: true }],
        skippedFiles: [],
        attachments: [],
        snapshot: { schema: 'itera.snapshot.v1', source: 'runner-test' },
        routedViaRunner: true,
        runnerRoute: { workspaceId: runnerWorkspace.id, mode: 'container', url: 'http://runner/api/runner/snapshot' },
      };
    },
  };

  const snapshot = await buildProjectSnapshotContext(workspaceRegistry, runnerClient, {
    requestId: 'snapshot-context-test',
    projectId: 'itera',
    workspaceId: 'demo',
    include: ['snapshot'],
  });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.routedViaRunner, true);
  assert.equal(snapshot.workspaceId, 'demo');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runnerWorkspace, workspace);
  assert.equal(calls[0].payload.allowed, workspace.allowed);
  assert.equal(calls[0].payload.denied, workspace.denied);
  assert.equal(calls[0].payload.maxFileBytes, workspace.maxFileBytes);
});
