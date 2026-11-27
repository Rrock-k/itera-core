'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const { applyTaskOperations, normalizeTasks } = require('../src/task-operations');
const { Store } = require('./test-store');
const { replyToThreadTurn } = require('../src/thread-runtime');
const { deliveryWithStatus } = require('../src/delivery-storage');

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

function makeRequest(url, { method = 'GET', body = undefined } = {}) {
  return {
    method,
    url,
    headers: {
      host: '127.0.0.1:17373',
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    [Symbol.asyncIterator]: async function* requestBody() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    }
  };
}

function memoryRuntime(dataDir) {
  const records = new Map([
    ['alpha', [{
      id: 'AL-001',
      title: 'Existing task',
      status: 'todo',
      origin: 'user',
      userNotes: '',
      agentNotes: '',
      attachments: [],
      createdAt: '2026-07-15T20:00:00.000Z',
      updatedAt: '2026-07-15T20:00:00.000Z'
    }]],
    ['beta', []]
  ]);
  const counters = new Map([['alpha', 1], ['beta', 0]]);
  const events = [];

  const workspaces = [
    { id: 'alpha', name: 'Alpha', runner: { mode: 'container' } },
    { id: 'beta', label: 'Beta', runner: { mode: 'webcontainer' } }
  ];

  return {
    records,
    events,
    auth: {
      assertAuthorized() {
        throw new Error('operator routes must not require extension bearer auth');
      }
    },
    registry: { listPublic: () => [] },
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
      resolve() {
        throw new Error('operator task routes must not resolve a chat session');
      },
      list() {
        return [];
      }
    },
    store: {
      dataDir,
      async listRecords(workspaceId, kind) {
        if (kind === 'task_queue') return [];
        assert.equal(kind, 'task');
        return structuredClone(records.get(workspaceId) || []);
      },
      async setRecords(workspaceId, kind, items) {
        assert.equal(kind, 'task');
        records.set(workspaceId, structuredClone(items));
        return structuredClone(items);
      },
      reserveTaskIds(workspaceId, count) {
        const start = (counters.get(workspaceId) || 0) + 1;
        counters.set(workspaceId, start + count - 1);
        const prefix = workspaceId === 'alpha' ? 'AL' : 'BE';
        return Array.from({ length: count }, (_, index) => `${prefix}-${String(start + index).padStart(3, '0')}`);
      },
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload };
        events.push(event);
        return event;
      }
    },
    engine: {},
    runnerClient: {}
  };
}

function queueRuntime(dataDir) {
  const runtime = memoryRuntime(dataDir);
  const taskQueues = new Map([['alpha', [{
    id: 'focus',
    name: 'Focus',
    createdAt: '2026-07-15T20:00:00.000Z',
    updatedAt: '2026-07-15T20:00:00.000Z'
  }]]]);
  const bindings = [{
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    workspaceId: 'alpha',
    taskQueueId: 'focus'
  }];
  const listRecords = runtime.store.listRecords.bind(runtime.store);
  const setRecords = runtime.store.setRecords.bind(runtime.store);

  runtime.taskQueues = taskQueues;
  runtime.bindings = bindings;
  runtime.sessionBindings = {
    ...runtime.sessionBindings,
    list() {
      return structuredClone(bindings);
    },
    async setTaskQueue({ providerId, sessionKey, taskQueueId }) {
      const binding = bindings.find((item) => item.providerId === providerId && item.sessionKey === sessionKey);
      if (!binding) throw new Error('Binding was not found.');
      binding.taskQueueId = taskQueueId;
      return structuredClone(binding);
    }
  };
  runtime.store.listRecords = async (workspaceId, kind) => (
    kind === 'task_queue'
      ? structuredClone(taskQueues.get(workspaceId) || [])
      : listRecords(workspaceId, kind)
  );
  runtime.store.setRecords = async (workspaceId, kind, items) => {
    if (kind !== 'task_queue') return setRecords(workspaceId, kind, items);
    taskQueues.set(workspaceId, structuredClone(items));
    return structuredClone(items);
  };
  return runtime;
}

async function threadOperatorRuntime(dataDir, bindings = []) {
  const store = await new Store(dataDir).init();
  const workspaces = [{ id: 'alpha', name: 'Alpha', runner: { mode: 'container' } }];
  const sessionBindings = {
    list() {
      return structuredClone(bindings);
    },
    resolve(session = {}) {
      const providerId = String(session.providerId || '').trim();
      const sessionKey = String(session.sessionKey || '').trim();
      const binding = bindings.find((item) => (
        item.providerId === providerId && item.sessionKey === sessionKey
      ));
      return binding ? structuredClone(binding) : null;
    }
  };

  return {
    auth: {
      assertAuthorized() {
        throw new Error('operator routes must not require extension bearer auth');
      }
    },
    registry: { listPublic: () => [] },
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
    sessionBindings,
    store,
    engine: {},
    runnerClient: {}
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return {
    status: response.statusCode,
    headers: response.headers,
    body: JSON.parse(response.body)
  };
}

test('agent-created tasks remain unread until Gate applies mark_seen', () => {
  const createdAt = '2026-07-17T22:00:00.000Z';
  const readAt = '2026-07-17T22:05:00.000Z';
  const created = applyTaskOperations({
    tasks: [],
    ops: [{ op: 'create', title: 'Agent task', origin: 'agent' }],
    allocateTaskId: () => 'IT-001',
    now: createdAt
  });

  assert.equal(created.appliedCount, 1);
  assert.equal(created.tasks[0].origin, 'agent');
  assert.equal(created.tasks[0].seenAt, null);

  const read = applyTaskOperations({
    tasks: created.tasks,
    ops: [{ op: 'mark_seen', id: 'IT-001' }],
    now: readAt
  });

  assert.equal(read.appliedCount, 1);
  assert.equal(read.tasksChanged, true);
  assert.equal(read.tasks[0].seenAt, readAt);
  assert.equal(read.tasks[0].updatedAt, createdAt);
  assert.equal(read.results[0].action, 'mark_seen');
});

test('agent update makes a previously read task unread again', () => {
  const createdAt = '2026-07-17T22:00:00.000Z';
  const firstReadAt = '2026-07-17T22:05:00.000Z';
  const updatedAt = '2026-07-17T22:10:00.000Z';
  const secondReadAt = '2026-07-17T22:15:00.000Z';

  const created = applyTaskOperations({
    tasks: [],
    ops: [{ op: 'create', title: 'Agent task', origin: 'agent' }],
    allocateTaskId: () => 'IT-004',
    now: createdAt
  });
  const firstRead = applyTaskOperations({
    tasks: created.tasks,
    ops: [{ op: 'mark_seen', id: 'IT-004' }],
    now: firstReadAt
  });
  assert.equal(firstRead.tasks[0].seenAt, firstReadAt);

  const updated = applyTaskOperations({
    tasks: firstRead.tasks,
    ops: [{ op: 'update', id: 'IT-004', appendAgentNotes: 'New agent result.' }],
    now: updatedAt
  });
  assert.equal(updated.tasks[0].seenAt, null);
  assert.equal(updated.tasks[0].updatedAt, updatedAt);

  const secondRead = applyTaskOperations({
    tasks: updated.tasks,
    ops: [{ op: 'mark_seen', id: 'IT-004' }],
    now: secondReadAt
  });
  assert.equal(secondRead.tasks[0].seenAt, secondReadAt);
  assert.equal(secondRead.tasks[0].updatedAt, updatedAt);
});

test('mark_seen is idempotent and legacy tasks migrate as already seen', () => {
  const createdAt = '2026-07-10T12:00:00.000Z';
  const legacy = normalizeTasks([{
    id: 'IT-002',
    title: 'Legacy task',
    origin: 'agent',
    status: 'todo',
    createdAt,
    updatedAt: createdAt
  }]);

  assert.equal(legacy[0].seenAt, createdAt);

  const read = applyTaskOperations({
    tasks: legacy,
    ops: [{ op: 'mark_seen', id: 'IT-002' }],
    now: '2026-07-17T22:10:00.000Z'
  });

  assert.equal(read.appliedCount, 1);
  assert.equal(read.tasksChanged, false);
  assert.equal(read.tasks[0].seenAt, createdAt);
});

test('human-created tasks start as seen', () => {
  const createdAt = '2026-07-17T22:15:00.000Z';
  const created = applyTaskOperations({
    tasks: [],
    ops: [{ op: 'create', title: 'Human task', origin: 'user' }],
    allocateTaskId: () => 'IT-003',
    now: createdAt
  });

  assert.equal(created.tasks[0].seenAt, createdAt);
});

test('task archive lifecycle records entry time, preserves it, and clears it on reopen', () => {
  const createdAt = '2026-07-18T10:00:00.000Z';
  const archivedAt = '2026-07-18T11:00:00.000Z';
  const editedAt = '2026-07-18T12:00:00.000Z';
  const reopenedAt = '2026-07-18T13:00:00.000Z';
  const parkedAt = '2026-07-18T14:00:00.000Z';

  const created = applyTaskOperations({
    tasks: [],
    ops: [{ op: 'create', title: 'Archive lifecycle', origin: 'user' }],
    allocateTaskId: () => 'IT-204',
    now: createdAt
  });
  assert.equal(created.tasks[0].archivedAt, null);

  const completed = applyTaskOperations({
    tasks: created.tasks,
    ops: [{ op: 'complete', id: 'IT-204' }],
    now: archivedAt
  });
  assert.equal(completed.tasks[0].status, 'done');
  assert.equal(completed.tasks[0].archivedAt, archivedAt);

  const edited = applyTaskOperations({
    tasks: completed.tasks,
    ops: [{ op: 'update', id: 'IT-204', userNotes: 'Edited after completion.' }],
    now: editedAt
  });
  assert.equal(edited.tasks[0].archivedAt, archivedAt);

  const reopened = applyTaskOperations({
    tasks: edited.tasks,
    ops: [{ op: 'update', id: 'IT-204', status: 'todo' }],
    now: reopenedAt
  });
  assert.equal(reopened.tasks[0].archivedAt, null);

  const parked = applyTaskOperations({
    tasks: reopened.tasks,
    ops: [{ op: 'park', id: 'IT-204' }],
    now: parkedAt
  });
  assert.equal(parked.tasks[0].archivedAt, parkedAt);

  const legacy = normalizeTasks([{
    id: 'IT-OLD',
    title: 'Legacy archived task',
    status: 'done',
    createdAt,
    updatedAt: editedAt
  }]);
  assert.equal(legacy[0].archivedAt, editedAt);
});

test('GET /tasks serves a standalone no-store page', async () => {
  const response = new MockResponse();
  await handleRequest({}, makeRequest('/tasks'), response);

  assert.equal(response.statusCode, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.body, /id="workspaceSelect"/);
  assert.match(response.body, /id="taskCreateMount"/);
  assert.match(response.body, /src="\/tasks\.js"/);
});

test('Tasks page uses only localhost operator endpoints and no extension pairing', async () => {
  const [html, source, css] = await Promise.all([
    fs.readFile(path.join(__dirname, '..', 'public', 'tasks.html'), 'utf8'),
    fs.readFile(path.join(__dirname, '..', 'public', 'tasks.js'), 'utf8'),
    fs.readFile(path.join(__dirname, '..', 'public', 'tasks.css'), 'utf8')
  ]);

  assert.match(html, /id="workspaceAddButton"/);
  assert.match(html, /id="previewPublicToggle"/);
  assert.match(html, /id="workspaceForm"/);
  assert.match(html, /id="workspaceRootInput"/);
  assert.match(html, /id="workspaceBrowseButton"/);
  assert.match(html, /id="workspaceFolderPicker"/);
  assert.match(html, /id="workspaceFolderUseButton"/);
  assert.match(html, /value="container"/);
  assert.match(html, /id="threadsPanel"/);
  assert.match(html, /id="threadsList"/);
  assert.match(html, /id="threadConversation"/);
  assert.match(html, /id="threadForm"/);
  assert.match(html, /id="threadPrepareButton"/);
  assert.match(html, /id="taskCreateMount"/);
  assert.match(source, /taskCreateMount\.innerHTML = tasksUi\.taskCreateFormHtml\(\)/);
  assert.match(source, /nodes\.tasksBox\.innerHTML = view\.html \|\| statePanel\('No tasks yet'/);
  assert.match(source, /taskCreateQueueSelect/);
  assert.match(source, /body: \{ workspaceId: state\.workspaceId, taskQueueId, ops: \[op\] \}/);
  assert.doesNotMatch(html, /id=\"taskCreateButton\"/);
  assert.match(source, /collapsedTaskQueueIds: new Set\(\)/);
  assert.match(source, /data-task-queue-add/);
  assert.match(source, /setCreateOpen\(state\.taskCreateQueueId !== queueId, queueId\)/);
  assert.doesNotMatch(source, /state\.taskQueueId = taskQueueId;\s*nodes\.taskQueueSelect\.value = taskQueueId/);
  assert.match(css, /\.task-queue-section\.is-collapsed \.task-queue-content/);
  assert.match(html, /id="threadAcceptButton"/);
  assert.match(source, /request\('\/api\/operator\/workspaces'/);
  assert.match(source, /method: 'PATCH'/);
  assert.match(source, /previewPublic/);
  assert.match(source, /\/api\/operator\/folders/);
  assert.match(source, /data-folder-path/);
  assert.match(source, /rootPath,/);
  assert.match(source, /runner: \{ mode: runtimeMode \}/);
  assert.match(source, /const tasksApiPath = telegramMode \? '\/api\/telegram\/tasks' : '\/api\/operator\/tasks'/);
  assert.match(source, /request\('\/api\/operator\/threads'/);
  assert.match(source, /mutateThread\('prepare-task'\)/);
  assert.match(source, /mutateThread\('accept-task', \{ taskQueueId: state\.taskQueueId \}\)/);
  assert.match(source, /if \(nodes\.threadsPanel\) nodes\.threadsPanel\.hidden = true/);
  assert.match(source, /applyWorkspaceData\(await request\(`\$\{tasksApiPath\}\$\{query\}`\)\)/);
  assert.match(source, /async function loadInitialTasks\(\)/);
  assert.match(source, /const tasksRequest = state\.workspaceId \? loadTasks\(\) : loadInitialTasks\(\)/);
  assert.match(source, /finally \{\s*schedulePoll\(\);\s*\}/);
  assert.match(source, /mutateTask\(\{ op: 'mark_seen', id: task\.id \}\)/);
  assert.doesNotMatch(source, /if \(tasksUi\.taskUnread\(task\)\)/);
  assert.match(css, /\.workspace-add-form\s*\{/);
  assert.match(css, /\.workspace-folder-picker\s*\{/);
  assert.match(html, /class="tasks-app"/);
  assert.match(html, /id="viewSwitcher"/);
  assert.match(html, /id="settingsPanel"/);
  assert.match(html, /id="threadBackButton"/);
  assert.match(html, /id="threadEmptyState"/);
  assert.match(css, /\.app-header\s*\{/);
  assert.match(css, /\.view-switcher\s*\{/);
  assert.match(css, /\.settings-panel\s*\{/);
  assert.match(css, /\.threads-layout\s*\{/);
  assert.match(css, /\.thread-conversation\s*\{/);
  assert.match(css, /\.thread-message\.is-user\s*\{/);
  assert.match(css, /\.thread-back-button\s*\{/);
  assert.doesNotMatch(html, /class="shell tasks-page-shell"/);
  assert.doesNotMatch(html, /class="top tasks-page-top"/);
  assert.doesNotMatch(source, /showDirectoryPicker/);
  assert.doesNotMatch(source, /taskDraftFromText|```task-draft/);
  assert.doesNotMatch(source, /\/api\/pair-auto|Authorization|Bearer /);
  assert.doesNotMatch(source, /providerId|sessionKey|sessionBindings/);
});

test('operator Thread creation fails closed without one exact project session', async () => {
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-threads-no-session-'));
  const emptyRuntime = await threadOperatorRuntime(emptyDir);
  await assert.rejects(
    () => json(emptyRuntime, makeRequest('/api/operator/threads', {
      method: 'POST',
      body: { workspaceId: 'alpha', action: 'create', text: 'Create without a session.' }
    })),
    (error) => error.status === 409 && error.code === 'THREAD_SESSION_UNAVAILABLE'
  );

  const ambiguousDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-threads-ambiguous-'));
  const ambiguousRuntime = await threadOperatorRuntime(ambiguousDir, [
    { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'alpha', primary: false },
    { providerId: 'chatgpt', sessionKey: 'chat-2', workspaceId: 'alpha', primary: false }
  ]);
  await assert.rejects(
    () => json(ambiguousRuntime, makeRequest('/api/operator/threads', {
      method: 'POST',
      body: { workspaceId: 'alpha', action: 'create', text: 'Create with ambiguous sessions.' }
    })),
    (error) => error.status === 409 && error.code === 'THREAD_SESSION_AMBIGUOUS'
  );
});

test('operator Thread creates in the primary session and accepts the latest agent draft once', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-threads-accept-'));
  const bindings = [
    {
      providerId: 'chatgpt',
      sessionKey: 'chat-secondary',
      workspaceId: 'alpha',
      taskQueueId: 'main',
      primary: false,
      title: 'Secondary',
      url: 'https://chatgpt.com/c/chat-secondary'
    },
    {
      providerId: 'chatgpt',
      sessionKey: 'chat-primary',
      workspaceId: 'alpha',
      taskQueueId: 'main',
      primary: true,
      title: 'Primary',
      url: 'https://chatgpt.com/c/chat-primary'
    }
  ];
  const runtime = await threadOperatorRuntime(dataDir, bindings);
  const created = await json(runtime, makeRequest('/api/operator/threads', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      action: 'create',
      text: 'Discuss the operator Threads feature.'
    }
  }));

  assert.equal(created.status, 201);
  assert.equal(created.body.message.providerId, 'chatgpt');
  assert.equal(created.body.message.sessionKey, 'chat-primary');
  assert.equal(created.body.delivery.status, 'pending');

  const activity = created.body.activity;
  const claimed = await runtime.store.claimNextDelivery(
    'alpha',
    activity.sessionScopeKey,
    { claimedBy: 'operator-thread-route-test' }
  );
  await runtime.store.confirmCanonicalThreadDelivery(
    'alpha',
    created.body.message.id,
    claimed.delivery.id,
    'sending',
    deliveryWithStatus(claimed.delivery, 'confirmed', {})
  );

  const primaryRoute = {
    workspaceId: 'alpha',
    session: { providerId: 'chatgpt', sessionKey: 'chat-primary' },
    binding: bindings[1]
  };
  await replyToThreadTurn(runtime, primaryRoute, {
    threadId: created.body.thread.id,
    replyToMessageId: created.body.message.id,
    text: [
      'Готовый draft.',
      '```task-draft',
      '{"title":"Добавить Web Threads","userNotes":"Создание и продолжение Thread, server-owned draft и Accept Task."}',
      '```'
    ].join('\n')
  }, await runtime.store.listRecords('alpha', 'activity'));

  const detail = await json(runtime, makeRequest(
    `/api/operator/threads?workspaceId=alpha&threadId=${encodeURIComponent(created.body.thread.id)}`
  ));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.thread.taskDraft.title, 'Добавить Web Threads');
  assert.equal(
    detail.body.thread.taskDraft.userNotes,
    'Создание и продолжение Thread, server-owned draft и Accept Task.'
  );
  assert.match(detail.body.thread.taskDraft.messageId, /^thread-reply-/);

  const accepted = await json(runtime, makeRequest('/api/operator/threads', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      action: 'accept-task',
      threadId: created.body.thread.id,
      taskQueueId: 'main'
    }
  }));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.task.title, 'Добавить Web Threads');
  assert.equal(accepted.body.task.userNotes, 'Создание и продолжение Thread, server-owned draft и Accept Task.');
  assert.equal(accepted.body.task.origin, 'user');
  assert.deepEqual(accepted.body.thread.contextRef, {
    kind: 'task',
    id: accepted.body.task.id
  });

  const repeated = await json(runtime, makeRequest('/api/operator/threads', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      action: 'accept-task',
      threadId: created.body.thread.id,
      taskQueueId: 'main'
    }
  }));
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.alreadyAccepted, true);
  assert.equal(repeated.body.task.id, accepted.body.task.id);
  assert.equal((await runtime.store.listRecords('alpha', 'task')).length, 1);
});

test('operator Thread Accept fails closed when its linked Task is missing', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-thread-broken-task-link-'));
  const runtime = await threadOperatorRuntime(dataDir, [{
    providerId: 'chatgpt',
    sessionKey: 'chat-primary',
    workspaceId: 'alpha',
    taskQueueId: 'main',
    primary: true,
    title: 'Primary',
    url: 'https://chatgpt.com/c/chat-primary'
  }]);
  const created = await json(runtime, makeRequest('/api/operator/threads', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      action: 'create',
      text: 'Thread with a deliberately broken Task link.'
    }
  }));
  await runtime.store.setThreadContextRef(
    'alpha',
    created.body.thread.id,
    { kind: 'task', id: 'AL-999' }
  );

  await assert.rejects(
    () => json(runtime, makeRequest('/api/operator/threads', {
      method: 'POST',
      body: {
        workspaceId: 'alpha',
        action: 'accept-task',
        threadId: created.body.thread.id,
        taskQueueId: 'main'
      }
    })),
    (error) => error.status === 500 && error.code === 'THREAD_TASK_LINK_BROKEN'
  );
});

test('operator task API lists workspaces and reads tasks without session binding', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-tasks-'));
  const runtime = memoryRuntime(dataDir);

  const workspaceResponse = await json(runtime, makeRequest('/api/operator/workspaces'));
  assert.equal(workspaceResponse.status, 200);
  assert.deepEqual(workspaceResponse.body.workspaces, [
    { id: 'alpha', name: 'Alpha', label: 'Alpha', runtimeTarget: 'container', previewPublic: false },
    { id: 'beta', name: 'Beta', label: 'Beta', runtimeTarget: 'webcontainer', previewPublic: false }
  ]);

  const taskResponse = await json(runtime, makeRequest('/api/operator/tasks?workspaceId=alpha'));
  assert.equal(taskResponse.status, 200);
  assert.equal(taskResponse.body.workspaceId, 'alpha');
  assert.deepEqual(taskResponse.body.workspaces, [
    { id: 'alpha', name: 'Alpha', label: 'Alpha', runtimeTarget: 'container', previewPublic: false },
    { id: 'beta', name: 'Beta', label: 'Beta', runtimeTarget: 'webcontainer', previewPublic: false }
  ]);
  assert.equal(taskResponse.body.total, 1);
  assert.equal(taskResponse.body.items[0].id, 'AL-001');
  assert.deepEqual(taskResponse.body.allItems.map((task) => task.id), ['AL-001']);
});

test('operator task API creates a Gate-owned task at the requested queue position', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-tasks-create-'));
  const runtime = memoryRuntime(dataDir);

  const response = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      ops: [{
        op: 'create',
        title: 'Added from separate tab',
        userNotes: 'The page stays open while extension files change.',
        status: 'todo',
        origin: 'user',
        index: 1
      }]
    }
  }));

  assert.equal(response.status, 200);
  assert.equal(response.body.appliedCount, 1);
  assert.equal(response.body.failedCount, 0);
  assert.equal(response.body.total, 2);
  assert.deepEqual(response.body.items.map((task) => task.id), ['AL-001', 'AL-002']);
  assert.deepEqual(response.body.allItems.map((task) => task.id), ['AL-001', 'AL-002']);
  assert.equal(response.body.items[1].title, 'Added from separate tab');
  assert.equal(response.body.items[1].origin, 'user');
  assert.equal(runtime.events[0].type, 'records.task.patch');
  assert.equal(runtime.events[0].payload.workspaceId, 'alpha');
  assert.equal(runtime.events[0].payload.session.providerId, 'itera-operator');
  assert.equal(runtime.events[0].payload.binding.source, 'local-operator');
});

test('operator task API updates reorders and deletes Gate-owned tasks', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-tasks-manage-'));
  const runtime = memoryRuntime(dataDir);

  const created = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      ops: [
        { op: 'create', title: 'Second task', status: 'todo', origin: 'user' },
        { op: 'create', title: 'Third task', status: 'todo', origin: 'user' }
      ]
    }
  }));
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.items.map((task) => task.id), ['AL-001', 'AL-002', 'AL-003']);

  const updated = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      ops: [{
        op: 'update',
        id: 'AL-002',
        title: 'Edited from Tasks page',
        userNotes: 'Managed without an extension session.',
        status: 'doing'
      }]
    }
  }));
  assert.equal(updated.status, 200);
  assert.equal(updated.body.items[1].title, 'Edited from Tasks page');
  assert.equal(updated.body.items[1].userNotes, 'Managed without an extension session.');
  assert.equal(updated.body.items[1].status, 'doing');

  const moved = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      ops: [{ op: 'move', id: 'AL-003', before: 'AL-001' }]
    }
  }));
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.items.map((task) => task.id), ['AL-003', 'AL-001', 'AL-002']);

  const deleted = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      ops: [{ op: 'delete', id: 'AL-001' }]
    }
  }));
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.appliedCount, 1);
  assert.deepEqual(deleted.body.items.map((task) => task.id), ['AL-003', 'AL-002']);
  assert.ok(runtime.events.every((event) => event.payload.session.providerId === 'itera-operator'));
});

test('operator queue API renames and deletes Gate-owned queues', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-operator-queues-manage-'));
  const runtime = queueRuntime(dataDir);
  runtime.records.get('alpha')[0].queueId = 'focus';

  const renamed = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      queueAction: 'rename',
      taskQueueId: 'focus',
      name: 'Priority'
    }
  }));
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.action, 'rename');
  assert.equal(renamed.body.taskQueueId, 'focus');
  assert.equal(renamed.body.queue.id, 'focus');
  assert.equal(renamed.body.queue.name, 'Priority');
  assert.equal(renamed.body.queues.find((queue) => queue.id === 'focus').name, 'Priority');

  const deleted = await json(runtime, makeRequest('/api/operator/tasks', {
    method: 'POST',
    body: {
      workspaceId: 'alpha',
      queueAction: 'delete',
      taskQueueId: 'focus'
    }
  }));
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.action, 'delete');
  assert.equal(deleted.body.deletedTaskQueueId, 'focus');
  assert.equal(deleted.body.taskQueueId, 'main');
  assert.equal(deleted.body.movedTaskCount, 1);
  assert.equal(deleted.body.reassignedSessionCount, 1);
  assert.equal(deleted.body.queues.some((queue) => queue.id === 'focus'), false);
  assert.equal(deleted.body.items.find((task) => task.id === 'AL-001').queueId, 'main');
  assert.equal(runtime.bindings[0].taskQueueId, 'main');
  assert.deepEqual(runtime.events.slice(-2).map((event) => event.type), [
    'task_queue.renamed',
    'task_queue.deleted'
  ]);
});
