'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const { TelegramWebAppAuth, telegramWebAppHash } = require('../src/telegram-webapp-auth');

const BOT_TOKEN = '123456:telegram-test-token';
const NOW_MS = Date.parse('2026-07-21T18:00:00.000Z');
const USER_ID = '424242';
const OTHER_USER_ID = '989898';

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

function signedInitData(options = {}) {
  const params = new URLSearchParams({
    auth_date: String(options.authDate ?? Math.floor(NOW_MS / 1000)),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify({
      id: Number(options.userId ?? USER_ID),
      first_name: 'Test',
      last_name: 'Operator',
      username: 'itera_test',
      language_code: 'en'
    })
  });
  params.set('hash', telegramWebAppHash(params, options.botToken ?? BOT_TOKEN));
  return params.toString();
}

function makeRequest(url, { method = 'GET', body = undefined, initData = '' } = {}) {
  return {
    method,
    url,
    headers: {
      host: '127.0.0.1:17373',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(initData ? { 'x-telegram-init-data': initData } : {})
    },
    [Symbol.asyncIterator]: async function* requestBody() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    }
  };
}

function memoryRuntime(dataDir, authOptions = {}) {
  const records = new Map([['alpha', [{
    id: 'AL-001',
    title: 'Existing Telegram task',
    status: 'todo',
    origin: 'user',
    userNotes: '',
    agentNotes: '',
    attachments: [],
    createdAt: '2026-07-20T12:00:00.000Z',
    updatedAt: '2026-07-20T12:00:00.000Z'
  }]]]);
  records.set('beta', []);
  const projectAccess = new Map([['alpha', []], ['beta', []]]);
  const events = [];
  let counter = 1;
  const workspaces = [
    { id: 'alpha', name: 'Alpha', runner: { mode: 'container' } },
    { id: 'beta', name: 'Beta', runner: { mode: 'webcontainer' } }
  ];

  return {
    records,
    projectAccess,
    events,
    telegramWebAppAuth: new TelegramWebAppAuth({
      botToken: BOT_TOKEN,
      adminUserIds: [USER_ID],
      now: () => NOW_MS,
      ...authOptions
    }),
    workspaceRegistry: {
      listPublic: () => workspaces,
      get(workspaceId) {
        const workspace = workspaces.find((item) => item.id === workspaceId);
        if (!workspace) {
          const error = new Error(`Unknown workspace: ${workspaceId}.`);
          error.status = 404;
          error.code = 'WORKSPACE_NOT_FOUND';
          throw error;
        }
        return workspace;
      }
    },
    sessionBindings: {
      list() {
        return [];
      }
    },
    store: {
      dataDir,
      async listRecords(workspaceId, kind) {
        if (kind === 'task_queue') return [];
        if (kind === 'telegram_project_access') return structuredClone(projectAccess.get(workspaceId) || []);
        assert.equal(kind, 'task');
        return structuredClone(records.get(workspaceId) || []);
      },
      async setRecords(workspaceId, kind, items) {
        if (kind === 'telegram_project_access') {
          projectAccess.set(workspaceId, structuredClone(items));
          return structuredClone(items);
        }
        assert.equal(kind, 'task');
        records.set(workspaceId, structuredClone(items));
        return structuredClone(items);
      },
      reserveTaskIds(workspaceId, count) {
        const start = counter + 1;
        counter += count;
        return Array.from({ length: count }, (_, index) => `AL-${String(start + index).padStart(3, '0')}`);
      },
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload };
        events.push(event);
        return event;
      }
    }
  };
}

async function response(runtime, request) {
  const result = new MockResponse();
  try {
    await handleRequest(runtime, request, result);
  } catch (error) {
    result.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
    result.end(JSON.stringify({
      ok: false,
      error: { code: error.code || 'INTERNAL_ERROR', message: error.message }
    }));
  }
  await new Promise((resolve) => result.once('finish', resolve));
  return result;
}

async function json(runtime, request) {
  const result = await response(runtime, request);
  return {
    status: result.statusCode,
    headers: result.headers,
    body: JSON.parse(result.body)
  };
}

test('Telegram WebApp auth accepts a fresh signed administrator', () => {
  const auth = new TelegramWebAppAuth({
    botToken: BOT_TOKEN,
    adminUserIds: [USER_ID],
    now: () => NOW_MS
  });

  const result = auth.authorize(signedInitData());
  assert.equal(result.ok, true);
  assert.deepEqual(result.user, {
    id: USER_ID,
    username: 'itera_test',
    firstName: 'Test',
    lastName: 'Operator',
    languageCode: 'en',
    isPremium: false
  });
});

test('Telegram WebApp auth rejects tampering and expiry while accepting ordinary signed users', () => {
  const auth = new TelegramWebAppAuth({
    botToken: BOT_TOKEN,
    adminUserIds: [USER_ID],
    now: () => NOW_MS,
    maxAgeSeconds: 3600
  });

  const tampered = new URLSearchParams(signedInitData());
  tampered.set('user', JSON.stringify({ id: Number(USER_ID), first_name: 'Mallory' }));
  assert.throws(() => auth.authorize(tampered.toString()), (error) => error.code === 'TELEGRAM_INIT_DATA_INVALID');

  const stale = signedInitData({ authDate: Math.floor(NOW_MS / 1000) - 3601 });
  assert.throws(() => auth.authorize(stale), (error) => error.code === 'TELEGRAM_INIT_DATA_EXPIRED');

  const ordinary = auth.authorize(signedInitData({ userId: '989898' }));
  assert.equal(ordinary.user.id, '989898');
  assert.equal(ordinary.admin, false);
});

test('Telegram Tasks route serves the same no-store Tasks shell and enables Telegram mode in the shared script', async () => {
  const result = await response({}, makeRequest('/telegram/tasks'));
  const tasksScript = await fs.readFile(path.join(__dirname, '..', 'public', 'tasks.js'), 'utf8');

  assert.equal(result.statusCode, 200);
  assert.match(result.headers.get('content-type'), /text\/html/);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.headers.get('content-security-policy'), /https:\/\/telegram\.org/);
  assert.match(result.body, /id="workspaceForm"/);
  assert.match(result.body, /id="workspaceAddButton"/);
  assert.match(result.body, /src="\/tasks\.js"/);
  assert.doesNotMatch(result.body, /telegram-tasks\.css|data-tasks-mode=/);
  assert.match(tasksScript, /location\.pathname === '\/telegram\/tasks'/);
  assert.match(tasksScript, /https:\/\/telegram\.org\/js\/telegram-web-app\.js/);
  assert.match(result.body, /id="telegramAccessPanel"/);
  assert.match(tasksScript, /\/api\/operator\/telegram-project-access/);
});

test('Telegram Tasks API fails closed without signed initData', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-tasks-auth-'));
  const runtime = memoryRuntime(dataDir);
  const result = await json(runtime, makeRequest('/api/telegram/tasks?workspaceId=alpha'));

  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, 'TELEGRAM_INIT_DATA_REQUIRED');
});

test('Telegram Tasks API reads and mutates the same Gate-owned task records', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-tasks-crud-'));
  const runtime = memoryRuntime(dataDir);
  const initData = signedInitData();

  const listed = await json(runtime, makeRequest('/api/telegram/tasks?workspaceId=alpha', { initData }));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.workspaceId, 'alpha');
  assert.equal(listed.body.items[0].id, 'AL-001');
  assert.deepEqual(listed.body.allItems.map((task) => task.id), ['AL-001']);
  assert.equal(listed.body.telegramUser.id, USER_ID);

  const created = await json(runtime, makeRequest('/api/telegram/tasks', {
    method: 'POST',
    initData,
    body: {
      workspaceId: 'alpha',
      ops: [{
        op: 'create',
        title: 'Created from Telegram',
        userNotes: 'Same Gate record lifecycle.',
        origin: 'user',
        status: 'todo'
      }]
    }
  }));

  assert.equal(created.status, 200);
  assert.equal(created.body.appliedCount, 1);
  assert.deepEqual(created.body.items.map((task) => task.id), ['AL-001', 'AL-002']);
  assert.deepEqual(created.body.allItems.map((task) => task.id), ['AL-001', 'AL-002']);
  assert.equal(created.body.items[1].title, 'Created from Telegram');
  assert.equal(runtime.events[0].type, 'records.task.patch');
  assert.equal(runtime.events[0].payload.session.providerId, 'telegram');
  assert.equal(runtime.events[0].payload.session.sessionKey, `user:${USER_ID}`);
  assert.equal(runtime.events[0].payload.binding.source, 'telegram-webapp');
  assert.equal(runtime.events[0].payload.binding.telegramUserId, USER_ID);
});


test('ordinary Telegram users see only Gate-granted projects and cannot address others directly', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-project-acl-'));
  const runtime = memoryRuntime(dataDir);
  runtime.projectAccess.set('alpha', [{
    id: OTHER_USER_ID,
    telegramUserId: OTHER_USER_ID,
    createdAt: '2026-07-21T18:00:00.000Z',
    updatedAt: '2026-07-21T18:00:00.000Z'
  }]);
  const initData = signedInitData({ userId: OTHER_USER_ID });

  const listed = await json(runtime, makeRequest('/api/telegram/tasks', { initData }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.workspaces.map((workspace) => workspace.id), ['alpha']);
  assert.equal(listed.body.telegramAdmin, false);

  const forbiddenGet = await json(runtime, makeRequest('/api/telegram/tasks?workspaceId=beta', { initData }));
  assert.equal(forbiddenGet.status, 403);
  assert.equal(forbiddenGet.body.error.code, 'TELEGRAM_PROJECT_FORBIDDEN');

  const forbiddenPost = await json(runtime, makeRequest('/api/telegram/tasks', {
    method: 'POST',
    initData,
    body: { workspaceId: 'beta', ops: [{ op: 'create', title: 'Blocked', status: 'todo', origin: 'user' }] }
  }));
  assert.equal(forbiddenPost.status, 403);
  assert.equal(forbiddenPost.body.error.code, 'TELEGRAM_PROJECT_FORBIDDEN');
});

test('ordinary Telegram users without grants receive an empty project list', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-project-empty-'));
  const runtime = memoryRuntime(dataDir);
  const initData = signedInitData({ userId: OTHER_USER_ID });
  const listed = await json(runtime, makeRequest('/api/telegram/tasks', { initData }));
  assert.equal(listed.status, 200);
  assert.equal(listed.body.workspaceId, '');
  assert.deepEqual(listed.body.workspaces, []);
  assert.deepEqual(listed.body.items, []);
});

test('Telegram administrators see every public project without grants', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-project-admin-'));
  const runtime = memoryRuntime(dataDir);
  const listed = await json(runtime, makeRequest('/api/telegram/tasks', { initData: signedInitData() }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.workspaces.map((workspace) => workspace.id), ['alpha', 'beta']);
  assert.equal(listed.body.telegramAdmin, true);
});

test('local operator API grants and revokes Gate-owned Telegram project access', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-telegram-project-operator-'));
  const runtime = memoryRuntime(dataDir);

  const granted = await json(runtime, makeRequest('/api/operator/telegram-project-access', {
    method: 'POST',
    body: { workspaceId: 'beta', op: 'grant', telegramUserId: OTHER_USER_ID }
  }));
  assert.equal(granted.status, 200);
  assert.equal(granted.body.changed, true);
  assert.deepEqual(granted.body.records.map((record) => record.telegramUserId), [OTHER_USER_ID]);

  const listed = await json(runtime, makeRequest('/api/operator/telegram-project-access?workspaceId=beta'));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.records.map((record) => record.telegramUserId), [OTHER_USER_ID]);

  const accessible = await json(runtime, makeRequest('/api/telegram/tasks?workspaceId=beta', {
    initData: signedInitData({ userId: OTHER_USER_ID })
  }));
  assert.equal(accessible.status, 200);

  const revoked = await json(runtime, makeRequest('/api/operator/telegram-project-access', {
    method: 'POST',
    body: { workspaceId: 'beta', op: 'revoke', telegramUserId: OTHER_USER_ID }
  }));
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.changed, true);
  assert.deepEqual(revoked.body.records, []);
});
