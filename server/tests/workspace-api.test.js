'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const { WorkspaceRegistry } = require('../src/workspace-registry');
const { writeJsonAtomic } = require('../src/util');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = new Map();
    this.statusCode = null;
    this.body = '';
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeRequest(pathname, { method = 'GET', body = undefined } = {}) {
  return {
    method,
    url: pathname,
    headers: {
      host: '127.0.0.1:17373',
      authorization: 'Bearer test',
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    [Symbol.asyncIterator]: async function* requestBody() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    }
  };
}

test('GET /api/workspaces exposes workspace registry', async () => {
  const response = new MockResponse();
  const runtime = {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      listPublic: () => [
        { id: 'itera-core', label: 'Itera Core', protocolProject: 'itera', root: '.' },
        { id: 'demo', label: 'Demo Workspace', protocolProject: 'itera', root: 'workspaces/demo' }
      ]
    },
    store: {},
    engine: {}
  };

  await handleRequest(runtime, makeRequest('/api/workspaces'), response);
  const payload = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.protocolProject, 'itera');
  assert.deepEqual(payload.workspaces.map((workspace) => workspace.id), ['itera-core', 'demo']);
});

test('POST /api/workspaces creates a container runner service in root compose', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspace-api-'));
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
  await fs.writeFile(path.join(root, 'docker-compose.yml'), 'services:\n  itera:\n    image: node\n');

  const workspaceRegistry = await new WorkspaceRegistry(configPath).load();
  const response = new MockResponse();
  const events = [];
  const runtime = {
    auth: {
      assertAuthorized(value) { assert.equal(value, 'Bearer test'); },
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry,
    store: {
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null, at: new Date().toISOString() };
        events.push(event);
        return event;
      }
    },
    engine: {},
    hostCommands: {
      async enqueueRunnerEnsure(workspaceId) {
        return {
          ok: true,
          accepted: true,
          workspaceId,
          service: `itera-project-${workspaceId}`,
          command: { id: 'runner-start-1', status: 'queued' }
        };
      }
    }
  };

  await handleRequest(runtime, makeRequest('/api/workspaces', {
    method: 'POST',
    body: { name: 'New Project' }
  }), response);

  const payload = JSON.parse(response.body);
  const compose = await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8');

  assert.equal(response.statusCode, 201);
  assert.equal(payload.ok, true);
  assert.equal(payload.workspace.id, 'new-project');
  assert.equal(payload.runnerCompose.serviceName, 'itera-project-new-project');
  assert.equal(payload.runnerCompose.action, 'added');
  assert.equal(payload.runnerProvisioning.accepted, true);
  assert.equal(payload.runnerProvisioning.workspaceId, 'new-project');
  assert.equal(payload.runnerProvisioning.service, 'itera-project-new-project');
  assert.equal(payload.runnerProvisioning.command.status, 'queued');
  assert.equal(payload.runnerHealth, undefined);
  assert.equal(payload.deployPlan, undefined);
  assert.match(compose, /  itera-project-new-project:/);
  assert.match(compose, /ITERA_WORKSPACE_ID: "new-project"/);
  assert.match(compose, /- \.\/workspaces\/new-project:\/project/);

  assert.deepEqual(events.map((event) => event.type), ['workspace.created']);
  assert.equal(events[0].workspaceId, 'new-project');
  assert.equal(events[0].payload.request.name, 'New Project');
  assert.equal(events[0].payload.workspace.id, 'new-project');
  assert.equal(events[0].payload.runnerCompose.serviceName, 'itera-project-new-project');
  assert.equal(events[0].payload.runnerProvisioning.accepted, true);
  assert.equal(events[0].payload.runnerProvisioning.workspaceId, 'new-project');
  assert.equal(events[0].payload.runnerProvisioning.command.status, 'queued');
  assert.equal(events[0].payload.runnerHealth, undefined);
  assert.equal(events[0].payload.deployPlan, undefined);
});

test('POST /api/operator/workspaces registers an existing folder without extension auth', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspace-operator-'));
  const root = path.join(dir, 'project');
  const existingRoot = path.join(root, 'apps/existing-app');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(existingRoot, { recursive: true });
  await fs.writeFile(path.join(existingRoot, 'README.md'), 'existing');
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      { id: 'itera-core', root: '.', allowed: ['**/*'] }
    ]
  });
  await fs.writeFile(path.join(root, 'docker-compose.yml'), 'services:\n  itera:\n    image: node\n');

  const workspaceRegistry = await new WorkspaceRegistry(configPath).load();
  const events = [];
  const runtime = {
    auth: {
      assertAuthorized() {
        throw new Error('local operator workspace registration must not require extension auth');
      },
      isAuthorized() { return false; },
      isPaired: false
    },
    registry: { listPublic: () => [] },
    workspaceRegistry,
    store: {
      async emit(type, payload) {
        events.push({ type, payload });
      }
    },
    engine: {},
    hostCommands: {
      async enqueueRunnerEnsure(workspaceId) {
        return { ok: true, workspaceId, service: `itera-project-${workspaceId}` };
      }
    },
    runnerClient: {
      async fetchHealth(workspace) {
        return { ok: true, runner: { workspaceId: workspace.id } };
      }
    }
  };
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/operator/workspaces', {
    method: 'POST',
    body: {
      name: 'Existing App',
      rootPath: existingRoot,
      runner: { mode: 'container' }
    }
  }), response);

  const payload = JSON.parse(response.body);
  const compose = await fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8');
  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));

  assert.equal(response.statusCode, 201);
  assert.equal(payload.workspace.id, 'existing-app');
  assert.equal(payload.workspace.root, 'apps/existing-app');
  assert.equal(payload.runnerCompose.serviceName, 'itera-project-existing-app');
  assert.match(compose, /- \.\/apps\/existing-app:\/project/);
  assert.equal(stored.workspaces.find((workspace) => workspace.id === 'existing-app').root, 'apps/existing-app');
  assert.equal(await fs.readFile(path.join(existingRoot, 'README.md'), 'utf8'), 'existing');
  assert.deepEqual(events.map((event) => event.type), ['workspace.registered']);
});

test('PATCH /api/operator/workspaces changes the Gate-owned preview visibility policy', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-workspace-preview-public-'));
  const root = path.join(dir, 'project');
  const configPath = path.join(dir, 'workspaces.json');
  await fs.mkdir(root, { recursive: true });
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [{ id: 'demo', root: '.', allowed: ['**/*'] }]
  });

  const workspaceRegistry = await new WorkspaceRegistry(configPath).load();
  const events = [];
  const runtime = {
    auth: {
      assertAuthorized() { throw new Error('local operator policy must not require extension auth'); },
      isAuthorized() { return false; },
      isPaired: false
    },
    registry: { listPublic: () => [] },
    workspaceRegistry,
    sessionBindings: { list: () => [] },
    store: {
      async emit(type, payload) { events.push({ type, payload }); }
    },
    engine: {}
  };
  const response = new MockResponse();

  await handleRequest(runtime, makeRequest('/api/operator/workspaces', {
    method: 'PATCH',
    body: { workspaceId: 'demo', previewPublic: true }
  }), response);

  const payload = JSON.parse(response.body);
  const stored = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(response.statusCode, 200);
  assert.equal(payload.workspaceId, 'demo');
  assert.equal(payload.workspace.preview.public, true);
  assert.equal(payload.workspaces[0].previewPublic, true);
  assert.equal(stored.workspaces[0].preview.public, true);
  assert.equal(events[0].type, 'workspace.preview-public.updated');
});

test('GET /api/operator/folders lists server directories without extension auth', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-folder-picker-'));
  const root = path.join(dir, 'project');
  await fs.mkdir(path.join(root, 'Alpha'), { recursive: true });
  await fs.mkdir(path.join(root, 'beta'), { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), 'not a folder');

  const response = new MockResponse();
  const runtime = {
    auth: {
      assertAuthorized() {
        throw new Error('local operator folder picker must not require extension auth');
      },
      isAuthorized() { return false; },
      isPaired: false
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: { root },
    store: {},
    engine: {}
  };

  await handleRequest(
    runtime,
    makeRequest(`/api/operator/folders?path=${encodeURIComponent(root)}`),
    response
  );

  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.path, root);
  assert.equal(payload.parentPath, dir);
  assert.deepEqual(payload.directories.map((entry) => entry.name), ['Alpha', 'beta']);
  assert.ok(payload.directories.every((entry) => path.isAbsolute(entry.path)));
});
