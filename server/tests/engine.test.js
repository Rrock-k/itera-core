'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ProjectRegistry } = require('../src/config');
const { Store } = require('./test-store');
const { ChangeValidator } = require('../src/validator');
const { ChangeEngine } = require('../src/engine');
const { writeJsonAtomic } = require('../src/util');
const { createWebContainerOperationBroker } = require('../src/webcontainer-operation-broker');
const {
  createNodeFilesPort,
  createNodeGitPort,
  createNodePreviewPort,
  createNodeProcessPort,
} = require('../../packages/adapter-node/src/index.js');

function localRuntimeForProject(store) {
  return (project) => ({
    files: createNodeFilesPort({ root: project.root }),
    git: createNodeGitPort({ root: project.root }),
    preview: createNodePreviewPort({ root: project.root }),
    process: createNodeProcessPort({ root: project.root }),
    store,
  });
}

function sha256Text(content = '') {
  return crypto.createHash('sha256').update(String(content)).digest('hex');
}

function browserReadResult(files, relativePath = '') {
  const path = String(relativePath || '');
  if (!files.has(path)) {
    return { path, exists: false, content: '', hash: null, bytes: 0, mode: null };
  }
  const content = String(files.get(path));
  return {
    path,
    exists: true,
    content,
    hash: sha256Text(content),
    bytes: Buffer.byteLength(content),
    mode: 0o644
  };
}

function startBrowserWorkspaceOwner({ store, workspace, files }) {
  const broker = createWebContainerOperationBroker({
    store,
    timeoutMs: 2_000,
    pollMs: 5,
    leaseMs: 1_000
  });
  let stopped = false;

  const done = (async () => {
    while (!stopped) {
      const operation = await broker.claim(workspace, 'controller-engine-test');
      if (!operation) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }

      try {
        const request = operation.request || {};
        let result;
        if (operation.type === 'files.read') {
          result = browserReadResult(files, request.path);
        } else if (operation.type === 'files.write') {
          const relativePath = String(request.path || '');
          const content = String(request.content ?? '');
          files.set(relativePath, content);
          result = {
            path: relativePath,
            exists: true,
            bytes: Buffer.byteLength(content)
          };
        } else if (operation.type === 'files.delete') {
          const relativePath = String(request.path || '');
          files.delete(relativePath);
          result = { path: relativePath, exists: false, deleted: true };
        } else if (operation.type === 'files.list') {
          const entries = [...files.keys()].sort().map((filePath) => ({ path: filePath, type: 'file' }));
          result = {
            text: entries.map((entry) => entry.path).join('\n'),
            entries,
            empty: entries.length === 0,
            unavailable: false,
            truncated: false,
            depth: Number(request.depth || 2) || 2
          };
        } else {
          throw new Error(`Unsupported browser test operation: ${operation.type}`);
        }

        await broker.report(workspace, {
          operationId: operation.id,
          clientId: 'controller-engine-test',
          result
        });
      } catch (error) {
        await broker.report(workspace, {
          operationId: operation.id,
          clientId: 'controller-engine-test',
          ok: false,
          error: { code: error.code || 'BROWSER_TEST_FAILED', message: error.message }
        });
      }
    }
  })();

  return {
    async stop() {
      stopped = true;
      await done;
    }
  };
}

test('previews and applies write changes with backup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'a.txt'), 'old\n');
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, { projects: [{ id: 'itera', root: projectRoot, allowed: ['**/*'], denied: [], validators: [] }] });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator(), runtimeForProject: localRuntimeForProject(store) });
  const record = await engine.preview({ envelope: { schema: 'itera.change.v1', payloadId: '001-demo-1', projectId: 'itera', summary: 'change', changes: [{ path: 'a.txt', mode: 'write', content: 'new\n' }] } });
  assert.equal(record.status, 'pending');
  const applied = await engine.apply(record.id, true);
  assert.equal(applied.status, 'applied');
  assert.equal(await fs.readFile(path.join(projectRoot, 'a.txt'), 'utf8'), 'new\n');
  assert.ok(applied.backupId);
  const backupMetadata = JSON.parse(await fs.readFile(path.join(dataRoot, 'backups', applied.backupId, 'metadata.json'), 'utf8'));
  assert.equal(backupMetadata.changeId, applied.id);
  assert.equal(backupMetadata.projectId, 'itera');
  assert.equal(await fs.readFile(path.join(dataRoot, 'backups', applied.backupId, 'files', 'a.txt'), 'utf8'), 'old\n');
});

test('deployPlan is derived from afterApply rules', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(path.join(projectRoot, 'extension'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'extension/popup.js'), 'console.log("old");\n');
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, {
    projects: [{
      id: 'itera',
      root: projectRoot,
      allowed: ['extension/**', 'created.txt'],
      denied: [],
      validators: [],
      afterApply: [
        { ifChanged: 'extension/**', action: 'reload-extension' },
        { ifChanged: 'server/**', action: 'restart-server' }
      ]
    }]
  });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator(), runtimeForProject: localRuntimeForProject(store) });
  const source = {
    type: 'direct-editor-edit',
    workspaceId: 'itera-core',
    sessionBinding: { providerId: 'chatgpt', sessionKey: 'source-test', workspaceId: 'itera-core' }
  };
  const record = await engine.preview({
    envelope: {
      schema: 'itera.change.v1',
      payloadId: '002-write-1',
      projectId: 'itera',
      summary: 'write files',
      changes: [
        { path: 'extension/popup.js', mode: 'write', content: 'console.log("new");\n' },
        { path: 'created.txt', mode: 'write', content: 'created\n' }
      ]
    },
    source
  });

  assert.equal(record.deployPlan.length, 1);
  assert.equal(record.deployPlan[0].action, 'reload-extension');
  assert.deepEqual(record.deployPlan[0].files, ['extension/popup.js']);

  let eventPage = await store.eventsAfter(0, { workspaceId: null, limit: 20 });
  const createdEvent = eventPage.events.find((event) => event.type === 'change.created');
  assert.equal(createdEvent.payload.id, record.id);
  assert.equal(createdEvent.payload.change.id, record.id);
  assert.equal(createdEvent.payload.change.status, 'pending');
  assert.equal(createdEvent.payload.change.reviewToken, undefined);
  assert.deepEqual(createdEvent.payload.change.source, source);
  assert.deepEqual(createdEvent.payload.change.files.map((file) => file.path), ['extension/popup.js', 'created.txt']);

  const applied = await engine.apply(record.id, true);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.deployPlan.length, 1);
  assert.equal(applied.deployPlan[0].action, 'reload-extension');
  assert.equal(await fs.readFile(path.join(projectRoot, 'extension/popup.js'), 'utf8'), 'console.log("new");\n');
  assert.equal(await fs.readFile(path.join(projectRoot, 'created.txt'), 'utf8'), 'created\n');

  eventPage = await store.eventsAfter(0, { workspaceId: null, limit: 20 });
  const appliedEvent = eventPage.events.find((event) => event.type === 'change.applied');
  assert.equal(appliedEvent.payload.id, record.id);
  assert.equal(appliedEvent.payload.change.id, record.id);
  assert.equal(appliedEvent.payload.change.status, 'applied');
  assert.equal(appliedEvent.payload.change.reviewToken, undefined);
  assert.deepEqual(appliedEvent.payload.change.source, source);
  assert.equal(appliedEvent.payload.change.appliedVersion, applied.appliedVersion);
  assert.equal(appliedEvent.payload.change.lastAppliedUpdate.payloadId, '002-write-1');
});

test('rejects update ids without numeric command prefixes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, { projects: [{ id: 'itera', root: projectRoot, allowed: ['**/*'], denied: [], validators: [] }] });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator(), runtimeForProject: localRuntimeForProject(store) });

  await assert.rejects(
    () => engine.preview({
      envelope: {
        schema: 'itera.change.v1',
        payloadId: 'bad-id',
        projectId: 'itera',
        summary: 'bad id',
        changes: [{ path: 'a.txt', mode: 'write', content: 'new\n' }]
      }
    }),
    /numeric command prefix/
  );
});

// «Отсутствует» и «неверный формат» требуют от агента разных действий, но одно
// сообщение показывало ему требование к формату даже когда поля просто не было.
test('payloadId distinguishes a missing field from a malformed one', () => {
  const validator = new ChangeValidator();
  const envelope = (payloadId) => ({
    schema: 'itera.change.v1',
    ...(payloadId === undefined ? {} : { payloadId }),
    projectId: 'itera',
    summary: 'payload id',
    changes: [{ path: 'a.txt', mode: 'write', content: 'x\n' }]
  });

  assert.throws(() => validator.validateEnvelope(envelope(undefined)), (error) => {
    assert.equal(error.code, 'BAD_PAYLOAD_ID');
    assert.match(error.message, /payloadId is required in the change package/);
    assert.match(error.message, /Use the same id as the command/);
    return true;
  });

  assert.throws(() => validator.validateEnvelope(envelope('bad-id')), (error) => {
    assert.equal(error.code, 'BAD_PAYLOAD_ID');
    assert.match(error.message, /payloadId is malformed: "bad-id"/);
    assert.match(error.message, /numeric command prefix/);
    return true;
  });
});

// Список разрешённых корней живёт в конфиге воркспейса. Без него «путь не
// разрешён» не давало следующего шага: префикс, каталог или расширение?
test('PATH_NOT_ALLOWED quotes the workspace allowlist', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, {
    projects: [{ id: 'itera', root: projectRoot, allowed: ['src/**/*.js', 'README.md'], denied: ['src/secret.js'], validators: [] }]
  });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator(), runtimeForProject: localRuntimeForProject(store) });

  await assert.rejects(
    () => engine.preview({
      envelope: {
        schema: 'itera.change.v1',
        payloadId: '015-not-allowed',
        projectId: 'itera',
        summary: 'write outside the allowlist',
        changes: [{ path: 'server/src/server.js', mode: 'write', content: 'x\n' }]
      }
    }),
    (error) => {
      assert.equal(error.code, 'PATH_NOT_ALLOWED');
      assert.match(error.message, /Allowed roots: src\/\*\*\/\*\.js, README\.md\./);
      assert.match(error.message, /Denied: src\/secret\.js\./);
      assert.deepEqual(error.details.allowed, ['src/**/*.js', 'README.md']);
      return true;
    }
  );
});

// Подсказка в отказе — это следующая попытка агента. Легаси-маркеры сервер
// отклоняет сам, поэтому совет использовать их гарантировал вторую ошибку.
test('patch mode points at the command the server actually accepts', () => {
  const validator = new ChangeValidator();
  assert.throws(
    () => validator.validateEnvelope({
      schema: 'itera.change.v1',
      payloadId: '014-patch',
      projectId: 'itera',
      summary: 'patch',
      changes: [{ path: 'a.txt', mode: 'patch', content: '' }]
    }),
    (error) => {
      assert.equal(error.code, 'PATCH_MODE_DISABLED');
      assert.match(error.message, /ITERA_V2_COMMAND kind:"edit" action:"apply"/);
      assert.match(error.message, /kind:"update" for full-file replacement/);
      assert.doesNotMatch(error.message, /ITERA_EDIT_V1|ITERA_UPDATE_V1/);
      return true;
    }
  );
});

test('patch payloads point at the command the server actually accepts', () => {
  const validator = new ChangeValidator();
  assert.throws(
    () => validator.resolvePayload({ mode: 'write', patch: '@@ -1 +1 @@' }),
    (error) => {
      assert.equal(error.code, 'PATCH_PAYLOAD_DISABLED');
      assert.match(error.message, /ITERA_V2_COMMAND kind:"edit" action:"apply"/);
      assert.doesNotMatch(error.message, /ITERA_EDIT_V1/);
      return true;
    }
  );
});

test('reject and rollback lifecycle events include public change snapshots', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'a.txt'), 'old\n');
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, { projects: [{ id: 'itera', root: projectRoot, allowed: ['**/*'], denied: [], validators: [] }] });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator(), runtimeForProject: localRuntimeForProject(store) });

  const rejectedRecord = await engine.preview({
    envelope: {
      schema: 'itera.change.v1',
      payloadId: '004-reject-1',
      projectId: 'itera',
      summary: 'reject me',
      changes: [{ path: 'rejected.txt', mode: 'write', content: 'no\n' }]
    }
  });
  const rejected = await engine.reject(rejectedRecord.id, 'not needed');
  assert.equal(rejected.status, 'rejected');

  let eventPage = await store.eventsAfter(0, { workspaceId: null, limit: 50 });
  const rejectedEvent = eventPage.events.find((event) => event.type === 'change.rejected' && event.payload.id === rejectedRecord.id);
  assert.equal(rejectedEvent.payload.reason, 'not needed');
  assert.equal(rejectedEvent.payload.change.id, rejectedRecord.id);
  assert.equal(rejectedEvent.payload.change.status, 'rejected');
  assert.equal(rejectedEvent.payload.change.reviewToken, undefined);
  assert.equal(rejectedEvent.payload.change.rejectedAt, rejected.rejectedAt);

  const rollbackRecord = await engine.preview({
    envelope: {
      schema: 'itera.change.v1',
      payloadId: '005-rollback-1',
      projectId: 'itera',
      summary: 'rollback me',
      changes: [{ path: 'a.txt', mode: 'write', content: 'new\n' }]
    }
  });
  const applied = await engine.apply(rollbackRecord.id, true);
  assert.equal(applied.status, 'applied');
  assert.equal(await fs.readFile(path.join(projectRoot, 'a.txt'), 'utf8'), 'new\n');

  const rolledBack = await engine.rollback(rollbackRecord.id);
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(await fs.readFile(path.join(projectRoot, 'a.txt'), 'utf8'), 'old\n');

  eventPage = await store.eventsAfter(0, { workspaceId: null, limit: 50 });
  const rolledBackEvent = eventPage.events.find((event) => event.type === 'change.rolled_back' && event.payload.id === rollbackRecord.id);
  assert.equal(rolledBackEvent.payload.change.id, rollbackRecord.id);
  assert.equal(rolledBackEvent.payload.change.status, 'rolled_back');
  assert.equal(rolledBackEvent.payload.change.reviewToken, undefined);
  assert.equal(rolledBackEvent.payload.change.rolledBackAt, rolledBack.rolledBackAt);
});

test('WebContainer ChangeEngine applies and rolls back through browser-owned FilesPort without workspace.root fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-webcontainer-'));
  const hostRoot = path.join(dir, 'host-root');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(hostRoot, { recursive: true });
  await fs.writeFile(path.join(hostRoot, 'a.txt'), 'host fallback must stay untouched\n');

  const workspace = {
    id: 'browser',
    name: 'Browser',
    root: hostRoot,
    runner: { mode: 'webcontainer' }
  };
  const project = {
    id: 'itera',
    projectLabel: 'Itera',
    workspaceId: 'browser',
    workspaceLabel: 'Browser',
    workspaceRootRelative: '.',
    runner: { mode: 'webcontainer' },
    git: { enabled: true, required: false, commitPrefix: 'itera' },
    allowed: ['**/*'],
    denied: [],
    validators: [],
    afterApply: [],
    maxFileBytes: 1024 * 1024,
    isAllowedPath() {
      return true;
    }
  };
  const registry = {
    get(projectId) {
      assert.equal(projectId, 'itera');
      return project;
    }
  };
  const workspaceRegistry = {
    getProject(workspaceId) {
      assert.equal(workspaceId, 'browser');
      return project;
    }
  };
  const store = await new Store(dataRoot).init();
  const files = new Map([
    ['a.txt', 'old browser content\n'],
    ['delete.txt', 'remove browser content\n']
  ]);
  const browser = startBrowserWorkspaceOwner({ store, workspace, files });
  const engine = new ChangeEngine({
    registry,
    workspaceRegistry,
    store,
    validator: new ChangeValidator()
  });

  try {
    const record = await engine.preview({
      workspaceId: 'browser',
      envelope: {
        schema: 'itera.change.v1',
        payloadId: '006-webcontainer-apply',
        projectId: 'itera',
        summary: 'browser workspace mutation',
        changes: [
          { path: 'a.txt', mode: 'write', content: 'new browser content\n' },
          { path: 'nested/new.txt', mode: 'create', content: 'created in browser\n' },
          { path: 'delete.txt', mode: 'delete' }
        ]
      }
    });

    assert.equal(record.status, 'pending');
    assert.equal(record.workspaceId, 'browser');

    const applied = await engine.apply(record.id, true);
    assert.equal(applied.status, 'applied');
    assert.equal(files.get('a.txt'), 'new browser content\n');
    assert.equal(files.get('nested/new.txt'), 'created in browser\n');
    assert.equal(files.has('delete.txt'), false);
    assert.equal(
      await fs.readFile(path.join(hostRoot, 'a.txt'), 'utf8'),
      'host fallback must stay untouched\n'
    );
    await assert.rejects(fs.access(path.join(hostRoot, 'nested/new.txt')));
    assert.equal(
      await store.readBackupFile(applied.backupId, 'a.txt'),
      'old browser content\n'
    );

    const rolledBack = await engine.rollback(record.id);
    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(files.get('a.txt'), 'old browser content\n');
    assert.equal(files.has('nested/new.txt'), false);
    assert.equal(files.get('delete.txt'), 'remove browser content\n');
    assert.equal(
      await fs.readFile(path.join(hostRoot, 'a.txt'), 'utf8'),
      'host fallback must stay untouched\n'
    );
  } finally {
    await browser.stop();
  }
});

test('default engine runtime requires an explicit supported target', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-engine-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  const configPath = path.join(dir, 'projects.json');
  await writeJsonAtomic(configPath, { projects: [{ id: 'itera', root: projectRoot, allowed: ['**/*'], denied: [], validators: [] }] });
  const registry = await new ProjectRegistry(configPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({ registry, store, validator: new ChangeValidator() });

  await assert.rejects(
    () => engine.preview({
      envelope: {
        schema: 'itera.change.v1',
        payloadId: '003-runner-required',
        projectId: 'itera',
        summary: 'runner required',
        changes: [{ path: 'a.txt', mode: 'write', content: 'new\n' }]
      }
    }),
    (error) => error.code === 'RUNTIME_TARGET_UNSUPPORTED'
  );
});
