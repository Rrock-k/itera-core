'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2) + '\n');
}

async function makeRuntimeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-isolation-'));
  const dataDir = path.join(root, 'data');
  const projectRoot = path.join(root, 'project');
  const coreRoot = path.join(projectRoot, 'core');
  const demoRoot = path.join(projectRoot, 'demo');
  const configDir = path.join(root, 'config');

  await fs.mkdir(coreRoot, { recursive: true });
  await fs.mkdir(demoRoot, { recursive: true });
  await fs.writeFile(path.join(coreRoot, 'file.txt'), 'core base\n');
  await fs.writeFile(path.join(demoRoot, 'file.txt'), 'demo base\n');

  const projectsConfigPath = path.join(configDir, 'projects.json');
  const workspacesConfigPath = path.join(configDir, 'workspaces.json');

  const baseProject = {
    id: 'itera',
    name: 'Test protocol project',
    root: projectRoot,
    allowed: ['**/*'],
    denied: ['.git/**'],
    maxFileBytes: 1024 * 1024,
    validators: [],
    afterApply: [],
  };

  await writeJson(projectsConfigPath, { projects: [baseProject] });
  await writeJson(workspacesConfigPath, {
    protocolProject: 'itera',
    root: projectRoot,
    workspaces: [
      {
        id: 'itera-core',
        name: 'Itera Core',
        root: 'core',
        allowed: ['**/*'],
        denied: ['.git/**'],
        maxFileBytes: 1024 * 1024,
        validators: [],
        afterApply: [],
      },
      {
        id: 'demo',
        name: 'Demo Workspace',
        root: 'demo',
        allowed: ['**/*'],
        denied: ['.git/**'],
        maxFileBytes: 1024 * 1024,
        validators: [],
        afterApply: [],
      },
    ],
  });

  process.env.ITERA_DATA_DIR = dataDir;
  process.env.ITERA_CONFIG_PATH = projectsConfigPath;
  process.env.ITERA_PROJECTS_FILE = projectsConfigPath;
  process.env.ITERA_WORKSPACES_CONFIG_PATH = workspacesConfigPath;

  const serverModulePath = require.resolve('../src/server');
  delete require.cache[serverModulePath];
  const { createRuntime, handleRequest } = require('../src/server');
  const { Store } = require('./test-store');
  await fs.mkdir(dataDir, { recursive: true });
  const runtime = await createRuntime({ store: new Store(dataDir) });

  const server = http.createServer((request, response) => {
    handleRequest(runtime, request, response).catch((error) => {
      const status = Number(error.status || 500);
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({
        ok: false,
        error: {
          code: error.code || 'INTERNAL_ERROR',
          message: error.message || 'Internal server error.',
          details: error.details,
        },
      }) + '\n');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }

  return { root, runtime, baseUrl, close };
}

async function fetchJson(baseUrl, pathname, { token = null, method = 'GET', body = undefined } = {}) {
  const response = await fetch(baseUrl + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const data = await response.json();
  return { status: response.status, data };
}

function queryFor(session, workspaceId, extra = {}) {
  const query = new URLSearchParams({
    workspaceId,
    providerId: session.providerId,
    sessionKey: session.sessionKey,
    title: session.title || '',
    sessionUrl: session.url || '',
    ...extra,
  });
  return query.toString();
}

function makeChangeRecord({ id, payloadId, workspaceId, workspaceLabel, summary, diffText }) {
  const now = new Date().toISOString();
  const file = {
    path: 'file.txt',
    mode: 'write',
    baseExists: true,
    proposedExists: true,
    baseHash: `${payloadId}-base`,
    proposedHash: `${payloadId}-proposed`,
    baseBytes: 10,
    proposedBytes: 14,
    baseMode: 0o644,
    noOp: false,
  };

  return {
    record: {
      id,
      payloadId,
      projectId: 'itera',
      projectLabel: 'itera',
      workspaceId,
      workspaceLabel,
      workspaceRoot: workspaceId === 'demo' ? 'demo' : 'core',
      summary,
      version: null,
      status: 'pending',
      source: null,
      files: [file],
      checks: [],
      deployPlan: [],
      git: null,
      createdAt: now,
      updatedAt: now,
      appliedAt: null,
      rejectedAt: null,
      rolledBackAt: null,
      backupId: null,
      error: null,
    },
    envelope: {
      projectId: 'itera',
      payloadId,
      summary,
      changes: [{ path: 'file.txt', mode: 'write', content: `${payloadId} proposed\n` }],
    },
    sources: {},
    artifacts: [{
      path: 'file.txt',
      mode: 'write',
      baseExists: true,
      proposedExists: true,
      baseContent: `${payloadId} base\n`,
      proposedContent: `${payloadId} proposed\n`,
      diff: diffText,
    }],
  };
}

test('workspace-scoped read endpoints reject mismatched source sessions', async () => {
  const fixture = await makeRuntimeFixture();
  const { runtime, baseUrl } = fixture;

  try {
    const pair = await fetchJson(baseUrl, '/api/pair', {
      method: 'POST',
      body: { code: runtime.auth.pairingCode, extensionId: 'test-extension' },
    });
    assert.equal(pair.status, 200);
    assert.equal(pair.data.ok, true);
    assert.ok(pair.data.token);
    const token = pair.data.token;

    const pairEvents = await runtime.store.eventsAfter(0, { workspaceId: 'itera-core', limit: 20 });
    const pairEvent = pairEvents.events.find((event) => event.type === 'auth.pair.succeeded');
    assert.equal(pairEvent.payload.method, 'manual-code');
    assert.equal(pairEvent.payload.extensionId, 'test-extension');
    assert.equal(pairEvent.payload.token, undefined);
    assert.equal(pairEvent.payload.code, undefined);
    assert.equal(pairEvent.payload.nextPairingCode, undefined);

    const iteraSession = {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt.com/c/itera-session',
      title: 'Itera chat',
      url: 'https://chatgpt.com/c/itera-session',
    };
    const demoSession = {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt.com/c/demo-session',
      title: 'Demo chat',
      url: 'https://chatgpt.com/c/demo-session',
    };
    const iteraSiblingSession = {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt.com/c/itera-sibling-session',
      title: 'Itera sibling chat',
      url: 'https://chatgpt.com/c/itera-sibling-session',
    };

    const bindItera = await fetchJson(baseUrl, '/api/session-bindings/bind', {
      token,
      method: 'POST',
      body: { ...iteraSession, workspaceId: 'itera-core' },
    });
    assert.equal(bindItera.status, 200);

    const bindDemo = await fetchJson(baseUrl, '/api/session-bindings/bind', {
      token,
      method: 'POST',
      body: { ...demoSession, workspaceId: 'demo' },
    });
    assert.equal(bindDemo.status, 200);

    const bindIteraSibling = await fetchJson(baseUrl, '/api/session-bindings/bind', {
      token,
      method: 'POST',
      body: { ...iteraSiblingSession, workspaceId: 'itera-core' },
    });
    assert.equal(bindIteraSibling.status, 200);

    const iteraChange = makeChangeRecord({
      id: 'chg-isolation-itera',
      payloadId: 'payload-itera',
      workspaceId: 'itera-core',
      workspaceLabel: 'Itera Core',
      summary: 'Itera-only change',
      diffText: 'diff -- itera only\n',
    });
    const demoChange = makeChangeRecord({
      id: 'chg-isolation-demo',
      payloadId: 'payload-demo',
      workspaceId: 'demo',
      workspaceLabel: 'Demo Workspace',
      summary: 'Demo-only change',
      diffText: 'diff -- demo only\n',
    });

    await runtime.store.createChange(iteraChange.record, iteraChange.envelope, iteraChange.sources, iteraChange.artifacts);
    await runtime.store.createChange(demoChange.record, demoChange.envelope, demoChange.sources, demoChange.artifacts);

    await runtime.store.createBackup({
      id: 'bak-isolation-itera',
      changeId: iteraChange.record.id,
      projectId: 'itera',
      workspaceId: 'itera-core',
      createdAt: new Date().toISOString(),
      files: iteraChange.record.files,
    }, iteraChange.record.files);
    await runtime.store.createBackup({
      id: 'bak-isolation-demo',
      changeId: demoChange.record.id,
      projectId: 'itera',
      workspaceId: 'demo',
      createdAt: new Date().toISOString(),
      files: demoChange.record.files,
    }, demoChange.record.files);

    await runtime.store.emit('isolation.itera', { workspaceId: 'itera-core', marker: 'itera-event' });
    await runtime.store.emit('isolation.demo', { workspaceId: 'demo', marker: 'demo-event' });
    await runtime.store.emit('records.activity.patch', { workspaceId: 'itera-core', marker: 'activity-patch-noise' });

    const iteraActivityPatch = await fetchJson(baseUrl, '/api/records/patch', {
      token,
      method: 'POST',
      body: {
        ...iteraSession,
        workspaceId: 'itera-core',
        kind: 'activity',
        upsert: [{ id: 'same-logical-activity', activityType: 'report', marker: 'itera-activity' }],
      },
    });
    assert.equal(iteraActivityPatch.status, 200);
    assert.deepEqual(iteraActivityPatch.data.items.map((item) => item.marker), ['itera-activity']);

    const siblingActivityPatch = await fetchJson(baseUrl, '/api/records/patch', {
      token,
      method: 'POST',
      body: {
        ...iteraSiblingSession,
        workspaceId: 'itera-core',
        kind: 'activity',
        upsert: [{ id: 'same-logical-activity', activityType: 'report', marker: 'itera-sibling-activity' }],
      },
    });
    assert.equal(siblingActivityPatch.status, 200);
    assert.deepEqual(siblingActivityPatch.data.items.map((item) => item.marker), ['itera-sibling-activity']);

    const demoTriesIteraList = await fetchJson(
      baseUrl,
      `/api/changes?${queryFor(demoSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(demoTriesIteraList.status, 403);
    assert.equal(demoTriesIteraList.data.error.code, 'WORKSPACE_SESSION_MISMATCH');

    const iteraTriesDemoList = await fetchJson(
      baseUrl,
      `/api/changes?${queryFor(iteraSession, 'demo', { limit: '100' })}`,
      { token }
    );
    assert.equal(iteraTriesDemoList.status, 403);
    assert.equal(iteraTriesDemoList.data.error.code, 'WORKSPACE_SESSION_MISMATCH');

    const iteraList = await fetchJson(
      baseUrl,
      `/api/changes?${queryFor(iteraSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(iteraList.status, 200);
    assert.deepEqual(iteraList.data.changes.map((item) => item.id), ['chg-isolation-itera']);

    const demoList = await fetchJson(
      baseUrl,
      `/api/changes?${queryFor(demoSession, 'demo', { limit: '100' })}`,
      { token }
    );
    assert.equal(demoList.status, 200);
    assert.deepEqual(demoList.data.changes.map((item) => item.id), ['chg-isolation-demo']);

    const demoReadsIteraChange = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}?${queryFor(demoSession, 'demo')}`,
      { token }
    );
    assert.equal(demoReadsIteraChange.status, 403);
    assert.equal(demoReadsIteraChange.data.error.code, 'CHANGE_WORKSPACE_MISMATCH');

    const demoReadsIteraPackage = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/package?${queryFor(demoSession, 'demo')}`,
      { token }
    );
    assert.equal(demoReadsIteraPackage.status, 403);
    assert.equal(demoReadsIteraPackage.data.error.code, 'CHANGE_WORKSPACE_MISMATCH');

    const demoInspectsIteraChange = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/inspect?${queryFor(demoSession, 'demo')}`,
      { token }
    );
    assert.equal(demoInspectsIteraChange.status, 403);
    assert.equal(demoInspectsIteraChange.data.error.code, 'CHANGE_WORKSPACE_MISMATCH');

    const demoReadsIteraFile = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/file?${queryFor(demoSession, 'demo', { path: 'file.txt', kind: 'diff' })}`,
      { token }
    );
    assert.equal(demoReadsIteraFile.status, 403);
    assert.equal(demoReadsIteraFile.data.error.code, 'CHANGE_WORKSPACE_MISMATCH');

    const iteraReadsIteraChange = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}?${queryFor(iteraSession, 'itera-core')}`,
      { token }
    );
    assert.equal(iteraReadsIteraChange.status, 200);
    assert.equal(iteraReadsIteraChange.data.change.id, iteraChange.record.id);

    const iteraReadsIteraPackage = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/package?${queryFor(iteraSession, 'itera-core')}`,
      { token }
    );
    assert.equal(iteraReadsIteraPackage.status, 200);
    assert.equal(iteraReadsIteraPackage.data.package.payloadId, 'payload-itera');

    await fixture.runtime.store.emit('change.created', {
      workspaceId: 'itera-core',
      id: iteraChange.record.id,
      payloadId: iteraChange.record.payloadId,
      change: iteraChange.record
    });
    await fixture.runtime.store.emit('change.applied', {
      workspaceId: 'itera-core',
      id: iteraChange.record.id,
      payloadId: iteraChange.record.payloadId,
      change: { ...iteraChange.record, status: 'applied' }
    });

    const iteraInspectsIteraChange = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/inspect?${queryFor(iteraSession, 'itera-core')}`,
      { token }
    );
    assert.equal(iteraInspectsIteraChange.status, 200);
    assert.equal(iteraInspectsIteraChange.data.change.id, iteraChange.record.id);
    assert.deepEqual(iteraInspectsIteraChange.data.events.map((item) => item.type), ['change.created', 'change.applied']);

    const iteraReadsIteraFile = await fetchJson(
      baseUrl,
      `/api/changes/${iteraChange.record.id}/file?${queryFor(iteraSession, 'itera-core', { path: 'file.txt', kind: 'diff' })}`,
      { token }
    );
    assert.equal(iteraReadsIteraFile.status, 200);
    assert.equal(iteraReadsIteraFile.data.content, 'diff -- itera only\n');

    const iteraBackups = await fetchJson(
      baseUrl,
      `/api/backups?${queryFor(iteraSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(iteraBackups.status, 200);
    assert.deepEqual(iteraBackups.data.backups.map((item) => item.id), ['bak-isolation-itera']);

    const demoBackups = await fetchJson(
      baseUrl,
      `/api/backups?${queryFor(demoSession, 'demo', { limit: '100' })}`,
      { token }
    );
    assert.equal(demoBackups.status, 200);
    assert.deepEqual(demoBackups.data.backups.map((item) => item.id), ['bak-isolation-demo']);

    const demoTriesIteraBackups = await fetchJson(
      baseUrl,
      `/api/backups?${queryFor(demoSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(demoTriesIteraBackups.status, 403);
    assert.equal(demoTriesIteraBackups.data.error.code, 'WORKSPACE_SESSION_MISMATCH');

    const iteraEvents = await fetchJson(
      baseUrl,
      `/api/events?${queryFor(iteraSession, 'itera-core', { after: '0' })}`,
      { token }
    );
    assert.equal(iteraEvents.status, 200);
    assert.deepEqual(iteraEvents.data.events.map((item) => item.payload.marker).filter(Boolean), ['itera-event']);
    assert.equal(iteraEvents.data.events.some((item) => item.type === 'records.activity.patch'), false);
    assert.equal(Object.hasOwn(iteraEvents.data, 'activityRecords'), false);

    const iteraActivity = await fetchJson(
      baseUrl,
      `/api/v2/activity?${queryFor(iteraSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(iteraActivity.status, 200);
    assert.deepEqual(iteraActivity.data.activityRecords.map((item) => item.marker), ['itera-activity']);

    const iteraSiblingEvents = await fetchJson(
      baseUrl,
      `/api/events?${queryFor(iteraSiblingSession, 'itera-core', { after: '0' })}`,
      { token }
    );
    assert.equal(iteraSiblingEvents.status, 200);
    assert.equal(Object.hasOwn(iteraSiblingEvents.data, 'activityRecords'), false);

    const iteraSiblingActivity = await fetchJson(
      baseUrl,
      `/api/v2/activity?${queryFor(iteraSiblingSession, 'itera-core', { limit: '100' })}`,
      { token }
    );
    assert.equal(iteraSiblingActivity.status, 200);
    assert.deepEqual(iteraSiblingActivity.data.activityRecords.map((item) => item.marker), ['itera-sibling-activity']);

    const demoEvents = await fetchJson(
      baseUrl,
      `/api/events?${queryFor(demoSession, 'demo', { after: '0' })}`,
      { token }
    );
    assert.equal(demoEvents.status, 200);
    assert.deepEqual(demoEvents.data.events.map((item) => item.payload.marker).filter(Boolean), ['demo-event']);
    assert.equal(Object.hasOwn(demoEvents.data, 'activityRecords'), false);

    const demoActivity = await fetchJson(
      baseUrl,
      `/api/v2/activity?${queryFor(demoSession, 'demo', { limit: '100' })}`,
      { token }
    );
    assert.equal(demoActivity.status, 200);
    assert.deepEqual(demoActivity.data.activityRecords.map((item) => item.marker), []);
  } finally {
    await fixture.close();
  }
});