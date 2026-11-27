'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { assertV2ThreadReplyPriority, handleRequest, recoverInterruptedV2Commands } = require('../src/server');
const { createWebContainerOperationBroker } = require('../src/webcontainer-operation-broker');
const { memoryActivityStore, memoryDeliveryStore } = require('./helpers/memory-deliveries');

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, _encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeRequest(method, pathname, body) {
  const rawText = String(body?.rawText || '').trim();
  const requestBody = pathname === '/api/v2/commands/ingest' && body && body.source === undefined
    ? {
        ...body,
        source: {
          type: 'assistant-code-block',
          role: 'assistant',
          messageId: 'assistant-test-message',
          messageIndex: 0,
          codeIndex: 0,
          blockIndex: 0,
          offset: 0,
          codeTextLength: rawText.length,
          tabId: 1,
          providerId: String(body.providerId || 'chatgpt'),
          sessionKey: String(body.sessionKey || 'chat-1')
        }
      }
    : body;
  const request = new Readable({
    read() {
      if (requestBody === undefined) this.push(null);
      else {
        this.push(JSON.stringify(requestBody));
        this.push(null);
      }
    }
  });
  request.method = method;
  request.url = pathname;
  request.headers = {
    host: '127.0.0.1:17373',
    authorization: 'Bearer test',
    'content-type': 'application/json'
  };
  return request;
}

function sessionScopeKey(providerId, sessionKey) {
  return crypto.createHash('sha256').update(`${providerId}\n${sessionKey}`).digest('hex').slice(0, 16);
}

// Delivery state is owned by the canonical Delivery record, never by the Activity.
async function storedDelivery(runtime, activityId, workspaceId = 'itera-core') {
  const joined = await runtime.store.getDeliveryPayload(
    workspaceId,
    `delivery:${activityId}`
  );
  if (!joined) return null;
  return {
    ...joined.delivery,
    text: joined.payload.text,
    files: joined.payload.files,
    confirmNeedles: joined.payload.confirmNeedles
  };
}

async function storedDeliveryForCommand(runtime, commandId, workspaceId = 'itera-core') {
  const activity = (await runtime.store.listRecords(workspaceId, 'activity'))
    .find((record) => record.commandId === commandId);
  return activity ? storedDelivery(runtime, activity.id, workspaceId) : null;
}

function makeRuntime() {
  const binding = { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' };
  const records = new Map();
  const events = [];
  const terminalRequests = new Map();
  const scopeKey = sessionScopeKey('chatgpt', 'chat-1');
  const activityStore = memoryActivityStore(records);

  records.set('itera-core:activity', [
    {
      id: `activity:${scopeKey}:v2-command:001`,
      activityId: 'v2-command:001',
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: scopeKey,
      commandId: '001',
      executionStatus: 'queued',
      status: 'queued',
      rawText: 'ITERA_V2_COMMAND\n{\"id\":\"test-smoke\",\"kind\":\"smoke\",\"action\":\"noop\"}\nEND_ITERA_V2_COMMAND',
      updatedAtMs: 10
    }
  ]);
  records.set('itera-core:task', [
    {
      id: 'task-1',
      title: 'First task',
      status: 'todo',
      origin: 'agent',
      notes: 'Existing agent note.',
      attachments: [],
      createdAt: '2026-07-10T17:10:00.000Z',
      updatedAt: '2026-07-10T17:10:00.000Z'
    }
  ]);
  records.set('itera-core:idea', [
    {
      id: 'idea-1',
      title: 'First idea',
      text: 'Idea',
      questions: [
        {
          id: 'question-1',
          role: 'question',
          text: 'Proceed?',
          createdAt: '2026-07-10T17:10:00.000Z',
          updatedAt: '2026-07-10T17:10:00.000Z'
        }
      ],
      createdAt: '2026-07-10T17:10:00.000Z',
      updatedAt: '2026-07-10T17:10:00.000Z'
    }
  ]);

  const changes = new Map();
  let changeSequence = 0;

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      listPublic: () => [{ id: 'itera-core' }],
      get: (workspaceId) => ({
        id: workspaceId,
        workspaceId,
        name: 'Itera Core',
        root: '.',
        runner: {
          mode: 'container',
          http: { url: 'http://runner.test' }
        }
      }),
      registryForWorkspace: (workspaceId) => ({
        get: (projectId) => ({
          id: projectId,
          projectLabel: projectId,
          workspaceId,
          workspaceLabel: 'Itera Core',
          label: 'Itera Core',
          workspaceRootRelative: '.',
          maxFileBytes: 1024 * 1024,
          allowed: ['**/*'],
          denied: []
        })
      })
    },
    runnerClient: {
      async startTerminalJob(_workspace, request = {}) {
        const executionId = `terminal-${request.requestId}`;
        terminalRequests.set(executionId, { ...request });
        return {
          created: true,
          reused: false,
          job: {
            requestId: request.requestId,
            executionId,
            state: 'completed',
            command: request.command,
            args: request.args || [],
            cwd: request.cwd || null,
            timeoutMs: request.timeoutMs,
            result: { code: 0, timedOut: false }
          }
        };
      },
      async terminalJobStatus(_workspace, executionId) {
        const request = terminalRequests.get(executionId);
        assert.ok(request, `Unknown terminal execution: ${executionId}`);
        const stdout = JSON.stringify({
          ok: true,
          executor: 'test-runner',
          command: request.command,
          args: request.args || []
        }) + String.fromCharCode(10);
        return {
          requestId: request.requestId,
          executionId,
          state: 'completed',
          command: request.command,
          args: request.args || [],
          cwd: request.cwd || null,
          timeoutMs: request.timeoutMs,
          result: {
            code: 0,
            timedOut: false,
            stdoutPreview: stdout.trimEnd(),
            stderrPreview: '',
            stdoutChars: stdout.length,
            stderrChars: 0,
            stdoutBytes: Buffer.byteLength(stdout),
            stderrBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false
          }
        };
      },
      async terminalJobOutput(_workspace, executionId, stream) {
        const request = terminalRequests.get(executionId);
        assert.ok(request, `Unknown terminal execution: ${executionId}`);
        if (stream === 'stderr') return '';
        return JSON.stringify({
          ok: true,
          executor: 'test-runner',
          command: request.command,
          args: request.args || []
        }) + String.fromCharCode(10);
      },
      async fileList(_workspace, request = {}) {
        return {
          text: 'server/\n  src/\n    server.js',
          entries: [{ type: 'file', path: 'server/src/server.js' }],
          empty: false,
          unavailable: false,
          truncated: false,
          depth: Number(request.depth || 2)
        };
      },
      async fileRead(_workspace, filePath) {
        const content = `content:${filePath}`;
        return {
          path: filePath,
          exists: true,
          content,
          bytes: Buffer.byteLength(content),
          hash: null
        };
      },
      async fileReadBinary(_workspace, filePath) {
        const content = Buffer.from([0, 1, 2, 3, 10, 13, 42, 127, 255]);
        return {
          path: filePath,
          exists: true,
          contentBase64: content.toString('base64'),
          bytes: content.length
        };
      },
      async fetchSnapshot(_workspace, request = {}) {
        return {
          requestId: request.requestId || request.id || null,
          generatedAt: '2026-07-10T17:10:00.000Z',
          requestedPaths: null,
          files: [],
          attachments: [
            {
              fileName: 'itera-snapshot-test.zip',
              mimeType: 'application/zip',
              encoding: 'base64',
              content: Buffer.from('zip').toString('base64'),
              size: 3
            },
            {
              fileName: 'itera-snapshot-test-index.txt',
              mimeType: 'text/plain;charset=utf-8',
              encoding: 'text',
              content: 'snapshot index',
              size: 14
            }
          ]
        };
      }
    },
    sessionBindings: {
      list: () => [binding],
      resolve: ({ provider, providerId, sessionKey }) => {
        const key = `${provider || providerId}:${sessionKey}`;
        return key === 'chatgpt:chat-1' ? binding : null;
      },
      async setTaskQueue({ provider, providerId, sessionKey, taskQueueId }) {
        const key = `${provider || providerId}:${sessionKey}`;
        if (key !== 'chatgpt:chat-1') return null;
        binding.taskQueueId = taskQueueId;
        return { ...binding };
      }
    },
    store: {
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'itera-v2-execution-')),
      ...memoryDeliveryStore(records, {
        async upsertActivity(workspaceId, activity) {
          return activityStore.writeActivity(workspaceId, activity);
        }
      }),
      async listRecords(workspaceId, kind) {
        const items = records.get(`${workspaceId}:${kind}`) || [];
        return kind === 'activity' ? activityStore.hydrateAll(workspaceId, items) : items;
      },
      async getRecord(workspaceId, kind, id) {
        const record = (records.get(`${workspaceId}:${kind}`) || [])
          .find((item) => item.id === id) || null;
        return kind === 'activity' ? activityStore.hydrate(workspaceId, record) : record;
      },
      async listThreadMessages(workspaceId, threadId = null) {
        const messages = records.get(`${workspaceId}:thread-message`) || [];
        return threadId
          ? messages.filter((message) => message.threadId === threadId)
          : messages;
      },
      async listActivityRecordsForSession(workspaceId, sessionScopeKey, providerId, sessionKey) {
        return (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.sessionScopeKey === sessionScopeKey ||
          (record.providerId === providerId && record.sessionKey === sessionKey)
        ));
      },
      async listActivityRecordsByDeliveryStatus(workspaceId, sessionScopeKey, deliveryStatus) {
        return (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.sessionScopeKey === sessionScopeKey &&
          record.deliveryStatus === deliveryStatus
        ));
      },
      async getActivityRecordByCommandId(workspaceId, sessionScopeKey, commandId) {
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey &&
          record.commandId === commandId
        )) || null;
      },
      async getActivityRecordByDeliveryId(workspaceId, sessionScopeKey, deliveryId) {
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey &&
          (
            record.deliveryId === deliveryId ||
            record.delivery?.id === deliveryId ||
            record.delivery?.deliveryId === deliveryId
          )
        )) || null;
      },
      async getActivityRecordByIdentity(workspaceId, sessionScopeKey, activityId) {
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey &&
          (record.id === activityId || record.activityId === activityId)
        )) || null;
      },
      async getThreadActivityRecord(workspaceId, threadId, messageId) {
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.source?.type === 'thread-message' &&
          record.source?.threadId === threadId &&
          record.source?.threadMessageId === messageId
        )) || null;
      },
      async listQueuedV2CommandRecords(workspaceId, sessionScopeKey, limit = 20) {
        return (records.get(`${workspaceId}:activity`) || [])
          .filter((record) => (
            record.sessionScopeKey === sessionScopeKey &&
            record.activityType === 'v2-command' &&
            record.executionStatus === 'queued'
          ))
          .sort((left, right) => (
            Number(left.createdAtMs || left.updatedAtMs || 0) -
            Number(right.createdAtMs || right.updatedAtMs || 0)
          ))
          .slice(0, Math.max(0, Number(limit) || 0));
      },
      async listUnfinishedV2CommandRecords(workspaceId) {
        return (records.get(`${workspaceId}:activity`) || [])
          .filter((record) => (
            record.activityType === 'v2-command' &&
            ['queued', 'running'].includes(record.executionStatus)
          ))
          .sort((left, right) => (
            Number(left.createdAtMs || left.updatedAtMs || 0) -
            Number(right.createdAtMs || right.updatedAtMs || 0)
          ));
      },
      async listProjectIdleReminderIds(workspaceId, sessionScopeKey) {
        return (records.get(`${workspaceId}:activity`) || [])
          .filter((record) => (
            record.sessionScopeKey === sessionScopeKey &&
            record.activityType === 'project-idle-reminder'
          ))
          .map((record) => record.id);
      },
      async listActiveV2ResendRecords(workspaceId, sessionScopeKey, sourceDeliveryId) {
        return (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.sessionScopeKey === sessionScopeKey &&
          record.activityType === 'v2-delivery-resend' &&
          record.resendOfDeliveryId === sourceDeliveryId &&
          !['confirmed', 'canceled'].includes(record.deliveryStatus)
        ));
      },
      async listActivityRecordsWithExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
        return (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.deliveryStatus === 'sending' &&
          Number(record.delivery?.claimUntilMs || 0) <= nowMs
        ));
      },
      async activityClaimSummary(workspaceId, sessionScopeKey) {
        const activities = (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.sessionScopeKey === sessionScopeKey
        ));
        const latestActivityMs = activities
          .filter((record) => record.activityType !== 'project-idle-reminder')
          .reduce((latest, record) => Math.max(
            latest,
            Number(record.updatedAtMs || 0) || Date.parse(String(record.updatedAt || '')) || 0
          ), 0);
        const activeExecutionCount = activities.filter((record) => (
          record.activityType !== 'project-idle-reminder' &&
          ['queued', 'running'].includes(String(record.executionStatus || ''))
        )).length;
        const previousClaims = activities.filter((record) => (
          ['sending', 'sent', 'confirmed', 'failed'].includes(String(record.deliveryStatus || '')) &&
          Boolean(record.delivery?.text || record.report?.text || record.reportText)
        )).length;
        return { latestActivityMs, activeExecutionCount, previousClaims };
      },
      async upsertRecord(workspaceId, kind, record) {
        if (kind === 'activity') return activityStore.writeActivity(workspaceId, record);
        const key = `${workspaceId}:${kind}`;
        const items = records.get(key) || [];
        const existing = items.find((item) => item.id === record.id) || null;
        const saved = existing ? { ...existing, ...record } : record;
        records.set(key, [...items.filter((item) => item.id !== record.id), saved]);
        return saved;
      },
      reserveTaskIds(workspaceId, count = 1) {
        const tasks = records.get(`${workspaceId}:task`) || [];
        const highest = tasks.reduce((maximum, task) => {
          const match = String(task.id || '').match(/^IT-(\d+)$/);
          return match ? Math.max(maximum, Number(match[1])) : maximum;
        }, 0);
        return Array.from({ length: count }, (_item, index) => (
          `IT-${String(highest + index + 1).padStart(3, '0')}`
        ));
      },
      async setRecords(workspaceId, kind, items = []) {
        const next = Array.isArray(items) ? items.map((item) => ({ ...item })) : [];
        records.set(`${workspaceId}:${kind}`, next);
        return next;
      },
      async patchRecords(workspaceId, kind, patch = {}) {
        const bucketKey = `${workspaceId}:${kind}`;
        const existing = records.get(bucketKey) || [];
        const removeIds = new Set(Array.isArray(patch.removeIds) ? patch.removeIds : []);
        const next = existing.filter((item) => !removeIds.has(item.id));
        for (const item of Array.isArray(patch.upsert) ? patch.upsert : []) {
          const index = next.findIndex((record) => record.id === item.id);
          if (index >= 0) next[index] = { ...next[index], ...item };
          else next.push(item);
        }
        records.set(bucketKey, next);
        return next;
      },
      async claimRecord(workspaceId, kind, id, options = {}) {
        const bucketKey = `${workspaceId}:${kind}`;
        const existing = records.get(bucketKey) || [];
        const index = existing.findIndex((record) => record.id === id);
        if (index < 0) return null;
        if (existing[index]?.[options.expectedField] !== options.expectedValue) return null;
        const claimed = { ...existing[index], ...(options.record || {}) };
        existing[index] = claimed;
        records.set(bucketKey, existing);
        return claimed;
      },
      async findByProjectWorkspacePayloadId(projectId, workspaceId, payloadId) {
        return [...changes.values()].find((record) => (
          record.projectId === projectId &&
          record.workspaceId === workspaceId &&
          record.payloadId === payloadId
        )) || null;
      },
      async listChanges() {
        return [];
      },
      async emit(type, payload) {
        const event = { id: `evt-${events.length + 1}`, type, payload };
        events.push(event);
        return event;
      },
      events
    },
    changes,
    engine: {
      projectForPreview(projectId, workspaceId) {
        return {
          id: projectId,
          projectId,
          workspaceId,
          workspaceRootRelative: '.',
          maxFileBytes: 1024 * 1024,
          allowed: ['**/*'],
          denied: []
        };
      },
      async readDiskState(_project, filePath) {
        return {
          path: filePath,
          exists: true,
          content: 'const before = true;\n',
          hash: 'before-hash'
        };
      },
      async preview({ envelope }) {
        const id = `change-${++changeSequence}`;
        const record = {
          id,
          payloadId: envelope.payloadId || id,
          changeId: id,
          projectId: envelope.projectId || 'itera',
          summary: envelope.summary || 'V2 mutation',
          status: 'pending',
          checks: [],
          files: (envelope.changes || []).map((file) => ({ path: file.path, mode: file.mode || 'write' })),
          deployPlan: (envelope.changes || []).some((file) => String(file.path || '').startsWith('extension-next/'))
            ? [{ action: 'reload-extension', files: (envelope.changes || []).map((file) => file.path) }]
            : [],
          createdAt: '2026-07-10T17:10:00.000Z',
          updatedAt: '2026-07-10T17:10:00.000Z'
        };
        changes.set(id, record);
        return record;
      },
      async apply(id) {
        const record = changes.get(id);
        if (record?.status === 'applied') return { ...record, _alreadyApplied: true };
        const applied = {
          ...record,
          status: 'applied',
          appliedVersion: 'applied-test',
          updatedAt: '2026-07-10T17:11:00.000Z'
        };
        changes.set(id, applied);
        return applied;
      },
      async reject() {},
      publicRecord(record) {
        return { ...record };
      }
    },
    workspaceLifecycleAdapterForWorkspace: async () => ({
      git: {
        async snapshot() {
          return {
            ok: true,
            head: 'test-head',
            branch: 'test-branch',
            fingerprint: 'test-clean',
            dirty: false,
            paths: [],
            entries: {}
          };
        },
        async preflight() { throw new Error('clean fixture must not preflight'); },
        async commit() { throw new Error('clean fixture must not commit'); },
        async publish() { throw new Error('clean fixture must not publish'); }
      }
    }),
    runtimeOrchestrator: {
      async afterApply() { return null; }
    }
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

async function heartbeat(runtime, controllerId, identity = {}) {
  return json(runtime, makeRequest('POST', '/api/v2/controllers/heartbeat', {
    providerId: identity.providerId || 'chatgpt',
    sessionKey: identity.sessionKey || 'chat-1',
    controllerId,
    tabId: identity.tabId || 1,
    ttlMs: 60_000
  }));
}

function guidanceRuntimeFixture(initialFiles = {}) {
  const runtime = makeRuntime();
  const files = new Map(Object.entries(initialFiles));
  const envelopes = new Map();
  const previewSources = [];
  let afterApplyCount = 0;

  const hash = (content = '') => crypto.createHash('sha256').update(String(content)).digest('hex');
  const readFile = (filePath = '') => {
    const pathValue = String(filePath || '');
    if (!files.has(pathValue)) {
      return { path: pathValue, exists: false, content: '', bytes: 0, hash: null, mode: null };
    }
    const content = String(files.get(pathValue));
    return {
      path: pathValue,
      exists: true,
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      hash: hash(content),
      mode: 0o644
    };
  };

  runtime.runnerClient.fileList = async (_workspace, request = {}) => {
    const entries = [...files.keys()]
      .sort()
      .map((filePath) => ({ type: 'file', path: filePath }));
    return {
      text: entries.map((entry) => entry.path).join('\n'),
      entries,
      empty: entries.length === 0,
      unavailable: false,
      truncated: false,
      depth: Number(request.depth || 3)
    };
  };
  runtime.runnerClient.fileRead = async (_workspace, filePath) => readFile(filePath);
  runtime.engine.readDiskState = async (_project, filePath) => readFile(filePath);

  const preview = runtime.engine.preview.bind(runtime.engine);
  runtime.engine.preview = async (input = {}) => {
    const record = await preview(input);
    envelopes.set(record.id, input.envelope);
    previewSources.push(input.source || {});
    return record;
  };

  const apply = runtime.engine.apply.bind(runtime.engine);
  runtime.engine.apply = async (changeId) => {
    const envelope = envelopes.get(changeId);
    for (const change of Array.isArray(envelope?.changes) ? envelope.changes : []) {
      const filePath = String(change.path || '');
      if (change.mode === 'delete') files.delete(filePath);
      else files.set(filePath, String(change.content ?? ''));
    }
    return apply(changeId);
  };

  runtime.runtimeOrchestrator.afterApply = async () => {
    afterApplyCount += 1;
    return null;
  };

  return {
    runtime,
    files,
    hash,
    previewSources,
    get afterApplyCount() { return afterApplyCount; }
  };
}

test('v2 guidance endpoint returns canonical AGENTS.md and full project skill sources from FilesPort', async () => {
  const agentsSource = '# Project agents\n\nUse Gate as source of truth.\n';
  const skillSource = '---\nname: demo-skill\ndescription: Demo project skill\n---\n\n# Demo skill\n';
  const fixture = guidanceRuntimeFixture({
    'AGENTS.md': agentsSource,
    'skills/demo-skill/SKILL.md': skillSource
  });

  const result = await json(fixture.runtime, makeRequest(
    'GET',
    '/api/v2/guidance?providerId=chatgpt&sessionKey=chat-1'
  ));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.workspaceId, 'itera-core');
  assert.deepEqual(result.payload.agents, {
    path: 'AGENTS.md',
    exists: true,
    content: agentsSource,
    hash: fixture.hash(agentsSource),
    bytes: Buffer.byteLength(agentsSource, 'utf8')
  });
  assert.deepEqual(result.payload.skills, [{
    id: 'demo-skill',
    description: 'Demo project skill',
    content: skillSource,
    path: 'skills/demo-skill/SKILL.md',
    hash: fixture.hash(skillSource),
    bytes: Buffer.byteLength(skillSource, 'utf8')
  }]);
});

test('v2 guidance mutations update AGENTS.md and create or delete skills through ChangeEngine', async () => {
  const previousAgents = '# Old agents\n';
  const nextAgents = '# New agents\n';
  const skillSource = '---\nname: review-code\ndescription: Review project code\n---\n\n# Review code\n';
  const fixture = guidanceRuntimeFixture({ 'AGENTS.md': previousAgents });

  const updatedAgents = await json(fixture.runtime, makeRequest('POST', '/api/v2/guidance', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    kind: 'agents',
    action: 'save',
    content: nextAgents,
    baseHash: fixture.hash(previousAgents),
    mutationId: '7002-guidance-agents-update'
  }));

  assert.equal(updatedAgents.response.statusCode, 201);
  assert.equal(updatedAgents.payload.applied, true);
  assert.equal(updatedAgents.payload.guidance.agents.content, nextAgents);
  assert.equal(fixture.files.get('AGENTS.md'), nextAgents);

  const createdSkill = await json(fixture.runtime, makeRequest('POST', '/api/v2/guidance', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    kind: 'skill',
    action: 'save',
    skillId: 'review-code',
    content: skillSource,
    mutationId: '7002-guidance-skill-create'
  }));

  assert.equal(createdSkill.response.statusCode, 201);
  assert.equal(createdSkill.payload.applied, true);
  assert.equal(fixture.files.get('skills/review-code/SKILL.md'), skillSource);
  assert.equal(createdSkill.payload.guidance.skills[0].id, 'review-code');

  const deletedSkill = await json(fixture.runtime, makeRequest('POST', '/api/v2/guidance', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    kind: 'skill',
    action: 'delete',
    skillId: 'review-code',
    baseHash: createdSkill.payload.guidance.skills[0].hash,
    mutationId: '7002-guidance-skill-delete'
  }));

  assert.equal(deletedSkill.response.statusCode, 201);
  assert.equal(deletedSkill.payload.applied, true);
  assert.equal(fixture.files.has('skills/review-code/SKILL.md'), false);
  assert.deepEqual(deletedSkill.payload.guidance.skills, []);
  assert.equal(fixture.afterApplyCount, 0);
  assert.deepEqual(
    fixture.previewSources.map((source) => source.type),
    ['project-guidance-editor', 'project-guidance-editor', 'project-guidance-editor']
  );
  assert.deepEqual(
    [...fixture.runtime.changes.values()].map((change) => change.files[0]),
    [
      { path: 'AGENTS.md', mode: 'replace' },
      { path: 'skills/review-code/SKILL.md', mode: 'create' },
      { path: 'skills/review-code/SKILL.md', mode: 'delete' }
    ]
  );
});

test('v2 guidance mutations fail closed on stale hashes and invalid skill sources', async () => {
  const agentsSource = '# Current agents\n';
  const fixture = guidanceRuntimeFixture({ 'AGENTS.md': agentsSource });

  await assert.rejects(
    () => json(fixture.runtime, makeRequest('POST', '/api/v2/guidance', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      kind: 'agents',
      action: 'save',
      content: '# Stale edit\n',
      baseHash: 'stale-hash',
      mutationId: '7002-guidance-stale-hash'
    })),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'PROJECT_GUIDANCE_BASE_HASH_MISMATCH');
      return true;
    }
  );

  await assert.rejects(
    () => json(fixture.runtime, makeRequest('POST', '/api/v2/guidance', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      kind: 'skill',
      action: 'save',
      skillId: 'broken-skill',
      content: '---\nname: broken-skill\n---\n\n# Broken\n',
      mutationId: '7002-guidance-invalid-skill'
    })),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'PROJECT_SKILL_DESCRIPTION_REQUIRED');
      return true;
    }
  );

  assert.equal(fixture.files.get('AGENTS.md'), agentsSource);
  assert.equal(fixture.files.has('skills/broken-skill/SKILL.md'), false);
  assert.equal(fixture.runtime.changes.size, 0);
});

test('v2 skills endpoint returns the canonical runner catalog for the bound workspace', async () => {
  const runtime = makeRuntime();
  const skillPath = 'skills/demo-skill/SKILL.md';
  const skillSource = '---\nname: demo-skill\ndescription: Demo project skill\n---\n\n# Demo skill\n';

  runtime.runnerClient.fileList = async () => ({
    text: skillPath,
    entries: [{ type: 'file', path: skillPath }],
    empty: false,
    unavailable: false,
    truncated: false,
    depth: 3
  });
  runtime.runnerClient.fileRead = async (_workspace, filePath) => ({
    path: filePath,
    exists: filePath === skillPath,
    content: filePath === skillPath ? skillSource : '',
    hash: null,
    bytes: filePath === skillPath ? Buffer.byteLength(skillSource, 'utf8') : 0,
    mode: filePath === skillPath ? 0o644 : null
  });

  const listed = await json(runtime, makeRequest(
    'GET',
    '/api/v2/skills?providerId=chatgpt&sessionKey=chat-1'
  ));

  assert.equal(listed.response.statusCode, 200);
  assert.equal(listed.payload.ok, true);
  assert.equal(listed.payload.workspaceId, 'itera-core');
  assert.equal(listed.payload.total, 1);
  assert.deepEqual(listed.payload.items, [
    { id: 'demo-skill', description: 'Demo project skill' }
  ]);
});

test('delivered addressed Thread blocks unrelated V2 commands until its exact reply', async () => {
  const runtime = makeRuntime();
  const existingActivity = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existingActivity.map((record) => record.id)
  });
  await runtime.store.setRecords('itera-core', 'thread-message', [{
    id: 'thread-message-required-reply',
    workspaceId: 'itera-core',
    threadId: 'thread-required-reply',
    parentMessageId: null,
    role: 'user',
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    state: 'delivered',
    text: 'Answer this Thread before continuing.',
    attachments: [],
    deliveredAt: '2026-07-22T08:00:01.000Z',
    answeredAt: null,
    canceledAt: null,
    createdAt: '2026-07-22T08:00:00.000Z',
    updatedAt: '2026-07-22T08:00:01.000Z'
  }]);

  const commandId = 'blocked-before-thread-reply';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'tasks',
      action: 'update',
      payload: {
        id: commandId,
        ops: [{
          op: 'start',
          id: 'task-1',
          appendAgentNotes: 'This must not run before the Thread reply.'
        }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const blocked = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(blocked.response.statusCode, 201);
  assert.equal(blocked.payload.activity.executionStatus, 'failed');
  assert.equal(blocked.payload.processing.failedCount, 1);
  assert.match(blocked.payload.delivery.text, /THREAD_REPLY_REQUIRED/);
  assert.match(blocked.payload.delivery.text, /thread-message-required-reply/);

  const [task] = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(task.status, 'todo');
  assert.equal(task.agentNotes, undefined);

  const addressed = await assertV2ThreadReplyPriority(runtime, {
    workspaceId: 'itera-core',
    session: {
      providerId: 'chatgpt',
      sessionKey: 'chat-1'
    }
  }, {
    kind: 'threads',
    action: 'reply',
    payload: {
      threadId: 'thread-required-reply',
      replyToMessageId: 'thread-message-required-reply',
      text: 'Exact answer.'
    }
  });

  assert.equal(addressed.id, 'thread-message-required-reply');
});

test('v2 user-message endpoint queues only the new Activity and leaves older backlog queued', async () => {
  const runtime = makeRuntime();
  const noteStart = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const noteEnd = ['END', 'ITERA', 'USER', 'NOTE'].join('_');
  const messageId = 'user-note-fast-path';

  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: messageId,
    text: 'Do this next.',
    files: []
  }));

  assert.equal(queued.response.statusCode, 201);
  assert.equal(queued.payload.ok, true);
  assert.equal(queued.payload.messageId, messageId);
  assert.equal(queued.payload.activity.executionStatus, 'done');
  assert.equal(
    (await storedDelivery(runtime, queued.payload.activity.id)).status,
    'pending'
  );
  assert.equal(queued.payload.activity.source.type, 'sidepanel-user-message');
  assert.equal(queued.payload.delivery.text.startsWith(noteStart), true);
  assert.equal(queued.payload.delivery.text.includes(`id: ${messageId}`), true);
  assert.equal(queued.payload.delivery.text.includes('Do this next.'), true);
  assert.equal(queued.payload.delivery.text.endsWith(noteEnd), true);

  const records = await runtime.store.listRecords('itera-core', 'activity');
  const oldBacklog = records.find((record) => record.commandId === '001');
  assert.ok(oldBacklog);
  assert.equal(oldBacklog.executionStatus, 'queued');
  assert.equal(await storedDelivery(runtime, oldBacklog.id), null);

  const terminalEvents = runtime.store.events.filter((event) => event.type.startsWith('terminal.exec.'));
  assert.deepEqual(terminalEvents, []);

  const pending = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(pending.payload.deliveryCount, 1);
  assert.equal(pending.payload.deliveries[0].activityId, queued.payload.activity.id);
});

test('direct Activity expands an explicit project skill only in the claimed delivery', async (t) => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-activity-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillRoot = path.join(root, 'skills', 'demo-skill');
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo delivery instructions\n---\n\n# Demo\n\nApply the demo delivery contract.\n',
    'utf8'
  );
  const baseWorkspace = runtime.workspaceRegistry.get('itera-core');
  runtime.workspaceRegistry.get = (workspaceId) => ({ ...baseWorkspace, id: workspaceId, workspaceId, root });
  runtime.runnerClient.fileList = async () => ({
    text: 'skills/\n  demo-skill/\n    SKILL.md',
    entries: [{ type: 'file', path: 'skills/demo-skill/SKILL.md' }],
    empty: false,
    unavailable: false,
    truncated: false
  });
  runtime.runnerClient.fileRead = async (_workspace, filePath) => {
    try {
      const content = fs.readFileSync(path.join(root, filePath), 'utf8');
      return { path: filePath, exists: true, content, bytes: Buffer.byteLength(content), hash: null };
    } catch (error) {
      if (error.code === 'ENOENT') return { path: filePath, exists: false, content: '', bytes: 0, hash: null };
      throw error;
    }
  };

  const sourceText = '/demo-skill Do this next.';
  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'activity-skill-claim',
    text: sourceText,
    files: []
  }));

  assert.equal(queued.response.statusCode, 201);
  assert.equal(queued.payload.activity.source.text, sourceText);
  assert.doesNotMatch(queued.payload.delivery.text, /ITERA_PROJECT_SKILLS_V1/);

  await heartbeat(runtime, 'activity-skill-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'activity-skill-controller'
  }));

  assert.equal(claimed.response.statusCode, 200);
  assert.equal(claimed.payload.claimed, true);
  assert.match(claimed.payload.delivery.text, /ITERA_PROJECT_SKILLS_V1/);
  assert.match(claimed.payload.delivery.text, /skill: \/demo-skill/);
  assert.match(claimed.payload.delivery.text, /Apply the demo delivery contract\./);
  assert.match(claimed.payload.delivery.text, /END_ITERA_PROJECT_SKILLS\nEND_ITERA_USER_NOTE$/);

  const storedSkillDelivery = await storedDeliveryForCommand(runtime, 'activity-skill-claim');
  const stored = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === 'activity-skill-claim');
  assert.equal(stored.source.text, sourceText);
  // The stored body stays clean: the skill context is added only to the claimed copy.
  assert.doesNotMatch(storedSkillDelivery.text, /ITERA_PROJECT_SKILLS_V1/);
});

test('unknown direct Activity skill blocks only that delivery with an explicit error', async (t) => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-activity-unknown-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseWorkspace = runtime.workspaceRegistry.get('itera-core');
  runtime.workspaceRegistry.get = (workspaceId) => ({ ...baseWorkspace, id: workspaceId, workspaceId, root });
  runtime.runnerClient.fileList = async () => ({
    text: '',
    entries: [],
    empty: true,
    unavailable: false,
    truncated: false
  });
  runtime.runnerClient.fileRead = async (_workspace, filePath) => ({
    path: filePath,
    exists: false,
    content: '',
    bytes: 0,
    hash: null
  });

  const sourceText = '/missing-skill Do this next.';
  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'activity-unknown-skill',
    text: sourceText,
    files: []
  }));
  assert.equal(queued.response.statusCode, 201);

  await heartbeat(runtime, 'activity-unknown-skill-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'activity-unknown-skill-controller'
  }));

  assert.equal(claimed.response.statusCode, 200);
  assert.equal(claimed.payload.claimed, false);
  assert.equal(claimed.payload.reason, 'delivery-blocked');
  assert.equal(claimed.payload.code, 'PROJECT_SKILL_NOT_FOUND');
  assert.match(claimed.payload.error, /Unknown project skill: \/missing-skill/);
  const blockedDelivery = await storedDeliveryForCommand(runtime, 'activity-unknown-skill');
  assert.equal(blockedDelivery.status, 'blocked');
  assert.equal(blockedDelivery.retryRequested, false);

  const stored = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === 'activity-unknown-skill');
  assert.equal(stored.source.text, sourceText);
  assert.doesNotMatch(blockedDelivery.text, /ITERA_PROJECT_SKILLS_V1/);
});

test('project system prompt is queued as an exact standalone delivery', async () => {
  const runtime = makeRuntime();
  const promptText = 'Project system prompt\n\nFollow the Gate-owned project rules.';
  const noteStart = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const noteEnd = ['END', 'ITERA', 'USER', 'NOTE'].join('_');

  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'project-prompt-test',
    messageType: 'project-system-prompt',
    text: promptText,
    files: []
  }));

  assert.equal(queued.response.statusCode, 201);
  assert.equal(queued.payload.activity.source.type, 'project-system-prompt');
  assert.equal(queued.payload.delivery.text, promptText);
  assert.deepEqual(queued.payload.delivery.confirmNeedles, ['Project system prompt']);
  assert.equal(queued.payload.delivery.text.includes(noteStart), false);
  assert.equal(queued.payload.delivery.text.includes(noteEnd), false);

  const stored = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === 'project-prompt-test');
  assert.ok(stored);
  assert.equal(stored.source.type, 'project-system-prompt');
  assert.equal((await storedDelivery(runtime, stored.id)).text, promptText);
});

test('v2 user-message attachments persist out of Activity and hydrate exact bytes on claim', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const bytes = Buffer.from([0, 1, 2, 3, 10, 13, 42, 127, 255]);
  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'user-note-real-file',
    text: 'Please inspect the attached file.',
    files: [{
      fileName: '../sample.bin',
      mimeType: 'application/octet-stream',
      contentBase64: bytes.toString('base64')
    }]
  }));

  assert.equal(queued.response.statusCode, 201);
  assert.equal(queued.payload.delivery.files.length, 1);
  const reference = queued.payload.delivery.files[0];
  assert.equal(reference.fileName, 'sample.bin');
  assert.equal(reference.mimeType, 'application/octet-stream');
  assert.equal(reference.encoding, 'server-file');
  assert.equal(reference.contentBase64, undefined);
  assert.equal(reference.size, bytes.length);
  assert.match(reference.serverFile, /^attachments\/user\//);
  assert.equal(fs.existsSync(path.join(runtime.store.dataDir, reference.serverFile)), true);
  assert.deepEqual(fs.readFileSync(path.join(runtime.store.dataDir, reference.serverFile)), bytes);

  const records = await runtime.store.listRecords('itera-core', 'activity');
  const stored = records.find((record) => record.commandId === 'user-note-real-file');
  assert.ok(stored);
  const storedAttachment = await storedDelivery(runtime, stored.id);
  assert.equal(storedAttachment.files[0].encoding, 'server-file');
  assert.equal(storedAttachment.files[0].contentBase64, undefined);
  assert.equal(stored.source.fileNames[0], 'sample.bin');

  await heartbeat(runtime, 'attachment-test-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'attachment-test-controller'
  }));

  assert.equal(claimed.response.statusCode, 200);
  assert.equal(claimed.payload.claimed, true);
  assert.equal(claimed.payload.delivery.files.length, 1);
  const hydrated = claimed.payload.delivery.files[0];
  assert.equal(hydrated.fileName, 'sample.bin');
  assert.equal(hydrated.mimeType, 'application/octet-stream');
  assert.equal(hydrated.encoding, 'base64');
  assert.equal(hydrated.contentBase64, bytes.toString('base64'));
  assert.equal(hydrated.size, bytes.length);
  assert.equal(hydrated.originalBytes, bytes.length);
  assert.equal(hydrated.serverFile, undefined);
});

test('v2 user-message endpoint accepts a file without text', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'user-note-file-only',
    text: '',
    files: [{
      fileName: 'note.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('file-only message').toString('base64')
    }]
  }));

  assert.equal(queued.response.statusCode, 201);
  assert.equal(queued.payload.activity.source.text, '');
  assert.equal(queued.payload.activity.title, 'Attached 1 file.');
  assert.match(queued.payload.delivery.text, /Attached 1 file\./);
  assert.equal(queued.payload.delivery.files[0].encoding, 'server-file');
});

test('v2 user-message attachment limits reject the request before Activity creation', async () => {
  const cases = [
    {
      name: 'too many files',
      code: 'DELIVERY_USER_FILES_TOO_MANY',
      files: Array.from({ length: 9 }, (_item, index) => ({
        fileName: `file-${index + 1}.txt`,
        mimeType: 'text/plain',
        contentBase64: Buffer.from(String(index)).toString('base64')
      }))
    },
    {
      name: 'single file too large',
      code: 'DELIVERY_USER_FILE_TOO_LARGE',
      files: [{
        fileName: 'large.bin',
        mimeType: 'application/octet-stream',
        contentBase64: Buffer.alloc((4 * 1024 * 1024) + 1, 1).toString('base64')
      }]
    },
    {
      name: 'combined files too large',
      code: 'DELIVERY_USER_FILES_TOO_LARGE',
      files: [
        {
          fileName: 'part-a.bin',
          mimeType: 'application/octet-stream',
          contentBase64: Buffer.alloc((2 * 1024 * 1024) + 1, 2).toString('base64')
        },
        {
          fileName: 'part-b.bin',
          mimeType: 'application/octet-stream',
          contentBase64: Buffer.alloc(2 * 1024 * 1024, 3).toString('base64')
        }
      ]
    }
  ];

  for (const item of cases) {
    const runtime = makeRuntime();
    const existing = await runtime.store.listRecords('itera-core', 'activity');
    await runtime.store.patchRecords('itera-core', 'activity', {
      removeIds: existing.map((record) => record.id)
    });

    await assert.rejects(
      () => json(runtime, makeRequest('POST', '/api/v2/user-messages', {
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        id: `rejected-${item.code.toLowerCase()}`,
        text: 'This request must be rejected.',
        files: item.files
      })),
      (error) => {
        assert.equal(error.status, 413, item.name);
        assert.equal(error.code, item.code, item.name);
        return true;
      }
    );

    assert.deepEqual(await runtime.store.listRecords('itera-core', 'activity'), [], item.name);
    assert.equal(
      fs.existsSync(path.join(runtime.store.dataDir, 'attachments', 'user')),
      false,
      item.name
    );
  }
});

test('agent delivery commands are rejected instead of creating provider messages', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'agent-delivery-is-forbidden',
      kind: 'delivery',
      action: 'enqueue',
      payload: {
        text: 'This must not become a provider message.'
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.equal(ingested.payload.processing.failedCount, 1);
  assert.match(ingested.payload.delivery.text, /Unsupported command kind: delivery/);
  assert.match(ingested.payload.delivery.text, /V2_COMMAND_KIND_UNSUPPORTED/);
  assert.doesNotMatch(ingested.payload.delivery.text, /This must not become a provider message/);

  const records = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(records.length, 1);
  assert.equal(records[0].commandId, 'agent-delivery-is-forbidden');
  assert.equal(records[0].executionStatus, 'failed');
});

// Единственное число — самая частая опечатка в kind. Нормализуем на входе,
// чтобы ниже по коду существовал ровно один kind 'tasks'.
test('singular task kind is normalized to tasks instead of failing the command', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const commandId = 'singular-task-kind-runs';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'task',
      action: 'update',
      payload: {
        summary: 'Start the seeded task',
        id: commandId,
        ops: [{ op: 'start', id: 'task-1' }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done', JSON.stringify(ingested.payload.delivery || {}));
  assert.doesNotMatch(String(ingested.payload.delivery?.text || ''), /Unsupported command kind/);

  const tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks.find((task) => task.id === 'task-1').status, 'doing');
});

test('command ingest rejects non-assistant partial or cross-session provenance before Activity creation', async () => {
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'provenance-must-not-run',
      kind: 'smoke',
      action: 'noop'
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const invalidSources = [
    {
      type: 'assistant-code-block',
      role: 'user',
      messageId: 'user-message',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 0,
      offset: 0,
      codeTextLength: rawText.length,
      tabId: 1,
      providerId: 'chatgpt',
      sessionKey: 'chat-1'
    },
    {
      type: 'assistant-code-block',
      role: 'assistant',
      messageId: 'assistant-partial',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 0,
      offset: 7,
      codeTextLength: rawText.length,
      tabId: 1,
      providerId: 'chatgpt',
      sessionKey: 'chat-1'
    },
    {
      type: 'assistant-code-block',
      role: 'assistant',
      messageId: 'assistant-nested-block',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 1,
      offset: 0,
      codeTextLength: rawText.length,
      tabId: 1,
      providerId: 'chatgpt',
      sessionKey: 'chat-1'
    },
    {
      type: 'assistant-code-block',
      role: 'assistant',
      messageId: 'assistant-wrong-length',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 0,
      offset: 0,
      codeTextLength: rawText.length - 1,
      tabId: 1,
      providerId: 'chatgpt',
      sessionKey: 'chat-1'
    },
    {
      type: 'assistant-code-block',
      role: 'assistant',
      messageId: 'assistant-other-session',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 0,
      offset: 0,
      codeTextLength: rawText.length,
      tabId: 1,
      providerId: 'chatgpt',
      sessionKey: 'other-chat'
    }
  ];

  for (const source of invalidSources) {
    const runtime = makeRuntime();
    const existing = await runtime.store.listRecords('itera-core', 'activity');
    await runtime.store.patchRecords('itera-core', 'activity', {
      removeIds: existing.map((record) => record.id)
    });

    await assert.rejects(
      () => json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        rawText,
        source
      })),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'V2_COMMAND_PROVENANCE_REQUIRED');
        return true;
      }
    );

    assert.deepEqual(await runtime.store.listRecords('itera-core', 'activity'), []);
    assert.equal(
      runtime.store.events.some((event) => event.type === 'activity.v2.command.ingested'),
      false
    );
  }
});

test('one exact top-level assistant command is ingested once even when its JSON quotes another command', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((record) => record.id)
  });

  const quoted = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'quoted-command-must-stay-text',
      project: 'other-project',
      kind: 'tasks',
      action: 'update',
      payload: { ops: [{ op: 'create', title: 'Must not exist' }] }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'top-level-command-only',
      kind: 'tasks',
      action: 'update',
      payload: {
        summary: 'Quoted protocol remains inert',
        id: 'top-level-command-only',
        ops: [{
          op: 'start',
          id: 'task-1',
          appendAgentNotes: quoted
        }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const first = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));
  const repeated = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(first.response.statusCode, 201);
  assert.equal(first.payload.commandId, 'top-level-command-only');
  assert.equal(first.payload.activity.executionStatus, 'done');
  assert.equal(repeated.response.statusCode, 200);
  assert.equal(repeated.payload.duplicate, true);

  const activities = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(activities.length, 1);
  assert.equal(activities[0].commandId, 'top-level-command-only');
  assert.equal(activities.some((record) => record.commandId === 'quoted-command-must-stay-text'), false);
  const tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'doing');
  assert.match(tasks[0].agentNotes, /quoted-command-must-stay-text/);
  assert.equal(tasks.some((task) => task.title === 'Must not exist'), false);
});

test('v2 process-pending executes smoke/noop in runner and creates pending delivery', async () => {
  const runtime = makeRuntime();

  const processed = await json(runtime, makeRequest('POST', '/api/v2/commands/process-pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  assert.equal(processed.response.statusCode, 200);
  assert.equal(processed.payload.ok, true);
  assert.equal(processed.payload.queuedCount, 1);
  assert.equal(processed.payload.processedCount, 1);
  assert.equal(processed.payload.failedCount, 0);
  assert.equal(processed.payload.deliveries.length, 1);
  assert.equal(processed.payload.activities[0].executionStatus, 'done');
  assert.equal(
    (await storedDelivery(runtime, processed.payload.activities[0].id)).status,
    'pending'
  );
  assert.match(processed.payload.deliveries[0].text, /ITERA_V2_REPORT/);
  assert.match(processed.payload.deliveries[0].text, /status: done/);
  assert.match(processed.payload.deliveries[0].text, /v2-runner-smoke/);

  const repeated = await json(runtime, makeRequest('POST', '/api/v2/commands/process-pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(repeated.payload.queuedCount, 0);
  assert.equal(repeated.payload.processedCount, 0);

  const pending = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(pending.payload.deliveryCount, 1);
  assert.equal(pending.payload.deliveries[0].activityId, processed.payload.activities[0].id);

  const eventTypes = runtime.store.events.map((event) => event.type);
  assert.deepEqual(
    eventTypes.filter((type) => type !== 'activity.v2.record.saved'),
    ['activity.v2.command.running', 'terminal.exec.started', 'terminal.exec.finished', 'activity.v2.command.done']
  );

  const terminalEvents = runtime.store.events.filter((event) => event.type.startsWith('terminal.exec.'));
  assert.equal(terminalEvents.length, 2);
  assert.equal(terminalEvents[0].payload.command, 'node');
  assert.equal(terminalEvents[1].payload.startedEventId, terminalEvents[0].id);
  assert.equal(terminalEvents[1].payload.success, true);
  assert.match(terminalEvents[1].payload.result.stdoutPreview, /v2-runner-smoke/);
  assert.equal(terminalEvents[1].payload.result.stdout, undefined);

  const savedEvents = runtime.store.events.filter((event) => event.type === 'activity.v2.record.saved');
  assert.ok(savedEvents.length >= 4);
  const activities = savedEvents.map((event) => event.payload.activity);
  const running = activities.filter((activity) => activity.executionStatus === 'running');
  const completed = activities.at(-1);
  assert.ok(running.length >= 1);
  assert.equal(completed.executionStatus, 'done');
  // Lifecycle + delivery state are read from their owners, not from the compact Activity.
  const smokeRecord = await runtime.store.getRecord('itera-core', 'activity', completed.id);
  assert.ok(smokeRecord.workspaceLifecycle.before);
  assert.equal((await storedDelivery(runtime, completed.id)).status, 'pending');
  assert.equal(smokeRecord.workspaceChange.changed, false);
  assert.equal(smokeRecord.workspaceChange.workspaceId, 'itera-core');
  assert.equal(smokeRecord.workspaceChange.before.head, 'test-head');
  assert.equal(smokeRecord.workspaceChange.after.head, 'test-head');
});

test('v2 terminal persists deterministic execution identity before the first Runner RPC', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((record) => record.id)
  });

  const commandId = 'terminal-identity-before-rpc';
  const executionId = `terminal-${crypto.createHash('sha256').update(commandId).digest('hex').slice(0, 32)}`;
  let runningAtStart = null;

  runtime.runnerClient.startTerminalJob = async (_workspace, request = {}) => {
    runningAtStart = (await runtime.store.listRecords('itera-core', 'activity'))
      .find((record) => record.commandId === commandId);
    assert.equal(request.requestId, commandId);
    assert.equal(request.executionId, executionId);
    return {
      created: true,
      reused: false,
      job: {
        requestId: commandId,
        executionId,
        state: 'completed',
        command: request.command,
        args: request.args || [],
        timeoutMs: request.timeoutMs,
        result: { code: 0, timedOut: false }
      }
    };
  };
  runtime.runnerClient.terminalJobStatus = async (_workspace, requestedExecutionId) => ({
    requestId: commandId,
    executionId: requestedExecutionId,
    state: 'completed',
    command: 'node',
    args: ['-e', 'console.log("planned")'],
    timeoutMs: 120000,
    result: {
      code: 0,
      timedOut: false,
      stdoutPreview: 'planned',
      stderrPreview: '',
      stdoutChars: 8,
      stderrChars: 0,
      stdoutBytes: 8,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false
    }
  });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [start, JSON.stringify({
    id: commandId,
    kind: 'terminal',
    action: 'run',
    payload: {
      command: 'node',
      args: ['-e', 'console.log("planned")'],
      timeoutMs: 120000
    }
  }), end].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.ok(runningAtStart);
  assert.equal(runningAtStart.executionStatus, 'running');
  assert.equal(runningAtStart.terminalExecution.requestId, commandId);
  assert.equal(runningAtStart.terminalExecution.executionId, executionId);
  assert.equal(runningAtStart.terminalExecution.state, 'queued');
});

test('Gate startup executes durable queued commands left by an earlier process', async () => {
  const runtime = makeRuntime();

  const recovered = await recoverInterruptedV2Commands(runtime);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].commandId, '001');
  assert.equal(recovered[0].recovered, true);
  assert.equal(recovered[0].failed, false);

  const finalRecord = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === '001');
  assert.equal(finalRecord.executionStatus, 'done');
  const recoveredDelivery = await storedDelivery(runtime, finalRecord.id);
  assert.equal(recoveredDelivery.status, 'pending');
  assert.match(recoveredDelivery.text, /ITERA_V2_REPORT/);
  assert.match(recovered[0].result.delivery.text, /ITERA_V2_REPORT/);

  const eventTypes = runtime.store.events.map((event) => event.type);
  assert.ok(eventTypes.includes('activity.v2.command.running'));
  assert.ok(eventTypes.includes('activity.v2.command.done'));
  assert.ok(eventTypes.includes('activity.v2.recovery.completed'));
});

test('Gate restart reconnects a running terminal command without recorded identity by deterministic executionId', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((record) => record.id)
  });

  const commandId = 'terminal-recover-before-start-response';
  const executionId = `terminal-${crypto.createHash('sha256').update(commandId).digest('hex').slice(0, 32)}`;
  const scopeKey = sessionScopeKey('chatgpt', 'chat-1');
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [start, JSON.stringify({
    id: commandId,
    kind: 'terminal',
    action: 'run',
    payload: {
      command: 'node',
      args: ['-e', 'console.log("recovered")'],
      timeoutMs: 120000
    }
  }), end].join('\n');

  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:${commandId}`,
      activityId: `v2-command:${commandId}`,
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: scopeKey,
      commandId,
      marker: start,
      protocol: 'ITERA_V2',
      rawText,
      executionStatus: 'running',
      deliveryStatus: 'none',
      status: 'running',
      session: { providerId: 'chatgpt', sessionKey: 'chat-1' },
      binding: { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' },
      workspaceId: 'itera-core',
      createdAt: '2026-07-14T19:00:00.000Z',
      createdAtMs: 1,
      updatedAt: '2026-07-14T19:00:01.000Z',
      updatedAtMs: 2
    }]
  });

  let startCalls = 0;
  let statusCalls = 0;
  runtime.runnerClient.startTerminalJob = async () => {
    startCalls += 1;
    throw new Error('recovery must never start a terminal job');
  };
  runtime.runnerClient.terminalJobStatus = async (_workspace, requestedExecutionId) => {
    statusCalls += 1;
    assert.equal(requestedExecutionId, executionId);
    return {
      requestId: commandId,
      executionId,
      state: 'completed',
      command: 'node',
      args: ['-e', 'console.log("recovered")'],
      timeoutMs: 120000,
      result: { code: 0, timedOut: false }
    };
  };

  const recovered = await recoverInterruptedV2Commands(runtime);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].recovered, true);
  assert.equal(recovered[0].executionId, executionId);
  await recovered[0].recovery;

  assert.equal(startCalls, 0);
  assert.equal(statusCalls, 1);
  const finalRecord = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === commandId);
  assert.equal(finalRecord.executionStatus, 'done');
  assert.equal(finalRecord.terminalExecution.executionId, executionId);
  assert.equal(finalRecord.terminalExecution.state, 'completed');
  assert.equal((await storedDelivery(runtime, finalRecord.id)).status, 'pending');

  const started = runtime.store.events.find((event) => event.type === 'terminal.exec.started');
  assert.ok(started);
  assert.equal(started.payload.executionId, executionId);
  assert.equal(started.payload.created, false);
  assert.equal(started.payload.reused, true);
  assert.equal(started.payload.resumed, true);
});

test('v2 ingest executes terminal command through runner and creates terminal report delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const commandId = '1785-terminal-golden-path';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'terminal',
      action: 'exec',
      payload: {
        summary: 'Run terminal golden path',
        id: commandId,
        command: 'node',
        args: ['-e', 'console.log("extension-next-terminal")'],
        timeoutMs: 120000
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.ok, true);
  assert.equal(ingested.payload.commandId, commandId);
  assert.equal(ingested.payload.activity.marker, 'ITERA_V2_COMMAND');
  assert.equal(ingested.payload.activity.protocol, 'ITERA_V2');
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.processedCount, 1);
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.match(ingested.payload.delivery.text, /^ITERA_TERMINAL_REPORT_V1/m);
  assert.match(ingested.payload.delivery.text, new RegExp(`id: ${commandId}`));
  assert.match(ingested.payload.delivery.text, /status: success/);
  assert.match(ingested.payload.delivery.text, /exitCode: 0/);
  assert.match(ingested.payload.delivery.text, /END_ITERA_TERMINAL_REPORT/);
  assert.deepEqual(ingested.payload.delivery.confirmNeedles, [
    `id: ${commandId}`,
    'END_ITERA_TERMINAL_REPORT'
  ]);
  assert.deepEqual(ingested.payload.delivery.files, []);
  assert.doesNotMatch(ingested.payload.delivery.text, /--- STDOUT ---/);
  assert.match(ingested.payload.delivery.text, /fullOutput: context\/request include terminal_output with executionId/);
  assert.match(ingested.payload.processing.results[0].runner.result.stdoutPreview, /extension-next-terminal/);
  assert.equal(ingested.payload.processing.results[0].runner.result.stdout, undefined);

  const terminalEvents = runtime.store.events.filter((event) => event.type.startsWith('terminal.exec.'));
  assert.equal(terminalEvents.length, 2);
  assert.equal(terminalEvents[0].payload.command, 'node');
  assert.deepEqual(terminalEvents[0].payload.args, ['-e', 'console.log("extension-next-terminal")']);
  assert.equal(terminalEvents[1].payload.success, true);
});

test('v2 terminal report exposes durable spawn error details', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  runtime.runnerClient.startTerminalJob = async (_workspace, request = {}) => ({
    created: true,
    reused: false,
    job: {
      requestId: request.requestId,
      executionId: 'terminal-spawn-error-report',
      state: 'failed',
      command: request.command,
      args: request.args,
      timeoutMs: request.timeoutMs,
      result: {
        code: -1,
        timedOut: false,
        error: { name: 'Error', message: 'spawn missing-command ENOENT', code: 'ENOENT' }
      }
    }
  });
  runtime.runnerClient.terminalJobStatus = async () => ({
    requestId: 'terminal-spawn-error-report',
    executionId: 'terminal-spawn-error-report',
    state: 'failed',
    command: 'missing-command',
    args: [],
    timeoutMs: 120000,
    result: {
      code: -1,
      timedOut: false,
      error: { name: 'Error', message: 'spawn missing-command ENOENT', code: 'ENOENT' },
      stdoutPreview: '',
      stderrPreview: '',
      stdoutChars: 0,
      stderrChars: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false
    }
  });

  const commandId = '1786-terminal-spawn-error';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'terminal',
      action: 'exec',
      payload: {
        summary: 'Verify spawn diagnostics',
        id: commandId,
        command: 'missing-command',
        args: [],
        timeoutMs: 120000
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.match(ingested.payload.delivery.text, /status: failed/);
  assert.match(ingested.payload.delivery.text, /error: spawn missing-command ENOENT/);
  assert.match(ingested.payload.delivery.text, /errorCode: ENOENT/);
});

test('v2 terminal command keeps bounded head-tail summaries and opens canonical output only explicitly', async () => {
  const runtime = makeRuntime();
  const hugeStdout = `HEAD-${'B'.repeat(69980)}-TAIL`;
  const hugeStdoutPreview = `HEAD-${'B'.repeat(900)}\n[... ${hugeStdout.length - 1400} chars omitted; request terminal_output by executionId ...]\n${'B'.repeat(495)}-TAIL`;
  runtime.runnerClient.terminalJobStatus = async (_workspace, executionId) => ({
    requestId: '1786-terminal-huge-output',
    executionId,
    state: 'completed',
    command: 'node',
    args: ['-e', 'console.log("huge")'],
    timeoutMs: 120000,
    durationMs: 25,
    result: {
      code: 0,
      timedOut: false,
      stdoutPreview: hugeStdoutPreview,
      stderrPreview: '',
      stdoutChars: hugeStdout.length,
      stderrChars: 0,
      stdoutBytes: Buffer.byteLength(hugeStdout),
      stderrBytes: 0,
      stdoutTruncated: true,
      stderrTruncated: false
    }
  });
  runtime.runnerClient.terminalJobOutput = async (_workspace, executionId, stream) => (
    stream === 'stdout' ? hugeStdout : ''
  );
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const commandId = '1786-terminal-huge-output';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'terminal',
      action: 'exec',
      payload: {
        summary: 'Verify bounded terminal output',
        id: commandId,
        command: 'node',
        args: ['-e', 'console.log("huge")'],
        timeoutMs: 120000
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  const executionId = ingested.payload.processing.results[0].runner.executionId;
  assert.match(ingested.payload.delivery.text, new RegExp(`executionId: ${executionId}`));
  assert.match(ingested.payload.delivery.text, new RegExp(`stdoutChars: ${hugeStdout.length}`));
  assert.match(ingested.payload.delivery.text, /stdoutTruncated: true/);
  assert.match(ingested.payload.delivery.text, /HEAD-/);
  assert.match(ingested.payload.delivery.text, /-TAIL/);
  assert.match(ingested.payload.delivery.text, /chars omitted; request terminal_output by executionId/);
  assert.match(ingested.payload.delivery.text, new RegExp(`fullOutput: context\/request include terminal_output with executionId ${executionId}`));
  assert.ok(ingested.payload.delivery.text.length < 5000);
  assert.doesNotMatch(ingested.payload.delivery.text, /B{2000}/);
  assert.deepEqual(ingested.payload.delivery.files, []);

  const finished = runtime.store.events.find((event) => event.type === 'terminal.exec.finished');
  assert.equal(finished.payload.result.stdoutTruncated, true);
  assert.equal(finished.payload.result.stdoutChars, hugeStdout.length);
  assert.equal(finished.payload.result.stdout, undefined);
  assert.match(finished.payload.result.stdoutPreview, /HEAD-/);
  assert.match(finished.payload.result.stdoutPreview, /-TAIL/);

  const savedDone = runtime.store.events
    .filter((event) => event.type === 'activity.v2.record.saved')
    .find((event) => event.payload.activity.executionStatus === 'done');
  // The huge stdout never reaches the Activity: the bounded report lives in the Delivery body.
  const boundedDelivery = await storedDelivery(runtime, savedDone.payload.activityId);
  assert.ok(boundedDelivery.text.length < 5000);
  assert.deepEqual(boundedDelivery.files, []);
  assert.equal(JSON.stringify(savedDone.payload.activity).includes(hugeStdout), false);

  await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(ingested.payload.delivery.deliveryId)}`,
    {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));

  const contextCommandId = '1787-terminal-output-context';
  const contextRawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: contextCommandId,
      kind: 'context',
      action: 'request',
      payload: {
        include: ['terminal_output'],
        executionId
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const context = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: contextRawText
  }));

  assert.equal(context.response.statusCode, 201);
  assert.equal(context.payload.processing.failedCount, 0);
  assert.equal(context.payload.delivery.files.length, 2);
  assert.equal(context.payload.delivery.files[1].encoding, 'terminal-output');
  assert.equal(context.payload.delivery.files[1].executionId, executionId);
  assert.equal(context.payload.delivery.files[1].content, undefined);

  await heartbeat(runtime, 'terminal-output-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'terminal-output-controller'
  }));

  assert.equal(claimed.response.statusCode, 200);
  assert.equal(claimed.payload.claimed, true);
  assert.equal(claimed.payload.delivery.files.length, 2);
  assert.equal(claimed.payload.delivery.files[1].encoding, 'text');
  assert.equal(claimed.payload.delivery.files[1].executionId, executionId);
  assert.notEqual(claimed.payload.delivery.files[1].truncated, true);
  assert.match(claimed.payload.delivery.files[1].content, /--- STDOUT ---/);
  assert.match(claimed.payload.delivery.files[1].content, /HEAD-B{100}/);
  assert.match(claimed.payload.delivery.files[1].content, /B{100}-TAIL/);

  const storedContext = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === contextCommandId);
  const storedContextDelivery = await storedDelivery(runtime, storedContext.id);
  assert.equal(storedContextDelivery.files[1].encoding, 'terminal-output');
  assert.equal(storedContextDelivery.files[1].content, undefined);
  assert.equal(JSON.stringify(storedContext).includes(hugeStdout), false);
});

test('v2 terminal executes through browser WebContainer ProcessPort without Runner fallback', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((record) => record.id)
  });

  const workspace = {
    id: 'itera-core',
    workspaceId: 'itera-core',
    name: 'Browser workspace',
    runner: { mode: 'webcontainer' }
  };
  runtime.workspaceRegistry.get = (workspaceId) => {
    assert.equal(workspaceId, 'itera-core');
    return workspace;
  };
  runtime.workspaceRegistry.listPublic = () => [workspace];

  let runnerCalls = 0;
  for (const method of ['startTerminalJob', 'terminalJobStatus', 'terminalJobOutput']) {
    runtime.runnerClient[method] = async () => {
      runnerCalls += 1;
      throw new Error('WebContainer terminal must not call ProjectRunner.');
    };
  }

  const commandId = 'webcontainer-terminal-runtime-owner';
  const executionId = `terminal-${crypto.createHash('sha256').update(commandId).digest('hex').slice(0, 32)}`;
  const broker = createWebContainerOperationBroker({ store: runtime.store });
  const browserOwner = (async () => {
    let operation = null;
    for (let attempt = 0; attempt < 200 && !operation; attempt += 1) {
      operation = await broker.claim(workspace, 'browser-owner-test');
      if (!operation) await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.ok(operation, 'browser owner should claim the queued process operation');
    assert.equal(operation.id, `process:${executionId}`);
    assert.equal(operation.type, 'process.exec');
    assert.equal(operation.request.requestId, commandId);
    assert.equal(operation.request.executionId, executionId);
    assert.equal(operation.request.command, 'node');
    assert.deepEqual(operation.request.args, ['-e', 'console.log("browser-terminal")']);
    assert.equal(operation.request.cwd, 'src');
    assert.equal(operation.request.stdin, 'input');
    assert.equal(operation.request.timeoutMs, 5000);

    const reset = await json(runtime, makeRequest('POST', '/api/v2/runtime/bridge/output', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      clientId: 'browser-owner-test',
      operationId: operation.id,
      executionId,
      reset: true
    }));
    assert.equal(reset.response.statusCode, 200);

    const stdout = 'browser-terminal\n';
    const uploaded = await json(runtime, makeRequest('POST', '/api/v2/runtime/bridge/output', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      clientId: 'browser-owner-test',
      operationId: operation.id,
      executionId,
      stream: 'stdout',
      offset: 0,
      contentBase64: Buffer.from(stdout).toString('base64')
    }));
    assert.equal(uploaded.response.statusCode, 200);
    assert.equal(uploaded.payload.output.bytes, Buffer.byteLength(stdout));

    await broker.report(workspace, {
      operationId: operation.id,
      clientId: 'browser-owner-test',
      ok: true,
      result: {
        requestId: commandId,
        executionId,
        state: 'completed',
        code: 0,
        timedOut: false,
        stdoutPreview: 'browser-terminal',
        stderrPreview: '',
        stdoutChars: 17,
        stderrChars: 0,
        stdoutBytes: 17,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        startedAt: '2026-07-15T10:00:00.000Z',
        finishedAt: '2026-07-15T10:00:00.025Z',
        durationMs: 25
      }
    });
  })();

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [start, JSON.stringify({
    id: commandId,
    kind: 'terminal',
    action: 'exec',
    payload: {
      summary: 'Run in browser runtime',
      id: commandId,
      command: 'node',
      args: ['-e', 'console.log("browser-terminal")'],
      cwd: 'src',
      stdin: 'input',
      timeoutMs: 5000
    }
  }), end].join('\n');

  const [ingested] = await Promise.all([
    json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      rawText
    })),
    browserOwner
  ]);

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.equal(ingested.payload.processing.results[0].runner.runtimeTarget, 'webcontainer');
  assert.equal(ingested.payload.processing.results[0].runner.executionId, executionId);
  assert.equal(ingested.payload.processing.results[0].runner.success, true);
  assert.equal(ingested.payload.processing.results[0].runner.result.stdoutPreview, 'browser-terminal');
  assert.equal(ingested.payload.processing.results[0].runner.result.stdout, undefined);
  assert.equal(ingested.payload.activity.terminalExecution.executionId, executionId);
  assert.equal(ingested.payload.activity.terminalExecution.state, 'completed');
  assert.match(ingested.payload.delivery.text, /status: success/);
  assert.match(ingested.payload.delivery.text, /browser-terminal/);
  assert.deepEqual(ingested.payload.delivery.files, []);
  assert.equal(runnerCalls, 0);

  const operations = await runtime.store.listRecords('itera-core', 'runtime_operation');
  assert.equal(operations.length, 1);
  assert.equal(operations[0].id, `process:${executionId}`);
  assert.equal(operations[0].status, 'completed');
  assert.equal(operations[0].attempt, 1);
  assert.equal(operations[0].claimedBy, 'browser-owner-test');
  assert.equal(operations[0].result.stdout, undefined);
  assert.equal(operations[0].result.stderr, undefined);
  assert.equal(operations[0].result.stdoutPreview, 'browser-terminal');
  assert.equal(
    fs.readFileSync(
      path.join(runtime.store.dataDir, 'terminal-output', 'webcontainer', 'itera-core', executionId, 'stdout.log'),
      'utf8'
    ),
    'browser-terminal\n'
  );

  const terminalEvents = runtime.store.events.filter((event) => event.type.startsWith('terminal.exec.'));
  assert.deepEqual(terminalEvents.map((event) => event.type), [
    'terminal.exec.started',
    'terminal.exec.finished'
  ]);
  assert.equal(terminalEvents[0].payload.runtimeTarget, 'webcontainer');
  assert.equal(terminalEvents[1].payload.runtimeTarget, 'webcontainer');
  assert.equal(terminalEvents[1].payload.success, true);
  assert.equal(terminalEvents[1].payload.result.stdout, undefined);
  assert.equal(terminalEvents[1].payload.result.stdoutPreview, 'browser-terminal');
});

test('v2 context command creates a text attachment delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-context-attachment',
      kind: 'context',
      action: 'request',
      payload: {
        paths: ['server/src/server.js']
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.delivery.files.length, 1);
  const attachment = ingested.payload.delivery.files[0];
  assert.equal(attachment.fileName, 'itera-context-response-v2-context-attachment.txt');
  // The response body is a server-owned file reference, never inlined into the record.
  assert.equal(attachment.encoding, 'server-file');
  assert.equal(attachment.content, undefined);
  assert.match(attachment.serverFile, /^attachments\/context\//);
  const attachmentText = fs.readFileSync(
    path.join(runtime.store.dataDir, attachment.serverFile),
    'utf8'
  );
  assert.match(attachmentText, /FILE server\/src\/server\.js/);
  assert.match(attachmentText, /content:server\/src\/server\.js/);
  assert.match(attachmentText, /SECTION task_queue/);
  assert.match(attachmentText, /<<<ITERA_SECTION_BEGIN:task_queue>>>/);
  assert.match(attachmentText, /"nextPriorityTasks"/);
  assert.match(attachmentText, /"id": "task-1"/);
  assert.match(attachmentText, /"title": "First task"/);
  assert.match(ingested.payload.delivery.text, new RegExp(['ITERA', 'CONTEXT', 'ATTACHMENT', 'V1'].join('_')));

  const eventTypes = runtime.store.events.map((event) => event.type);
  assert.equal(eventTypes.includes('context.requested'), true);
  assert.equal(eventTypes.includes('context.responded'), true);
});

test('v2 context attach persists original workspace bytes and hydrates them on delivery claim', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff]);
  runtime.runnerClient.fileReadBinary = async (_workspace, filePath, options = {}) => {
    assert.equal(filePath, 'assets/sample.pdf');
    assert.equal(options.maxBytes, 1024 * 1024);
    return {
      path: filePath,
      exists: true,
      contentBase64: bytes.toString('base64'),
      bytes: bytes.length
    };
  };

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-context-original-pdf',
      kind: 'context',
      action: 'attach',
      payload: {
        paths: ['assets/sample.pdf']
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.delivery.files.length, 1);

  const reference = ingested.payload.delivery.files[0];
  assert.equal(reference.fileName, 'sample.pdf');
  assert.equal(reference.mimeType, 'application/pdf');
  assert.equal(reference.encoding, 'server-file');
  assert.equal(reference.contentBase64, undefined);
  assert.equal(reference.size, bytes.length);
  assert.match(reference.serverFile, /^attachments\/context\//);
  assert.deepEqual(fs.readFileSync(path.join(runtime.store.dataDir, reference.serverFile)), bytes);
  assert.match(ingested.payload.delivery.text, /original file attachments/);

  const stored = (await runtime.store.listRecords('itera-core', 'activity'))
    .find((record) => record.commandId === 'v2-context-original-pdf');
  assert.ok(stored);
  const storedAttach = await storedDelivery(runtime, stored.id);
  assert.equal(storedAttach.files[0].encoding, 'server-file');
  assert.equal(storedAttach.files[0].contentBase64, undefined);

  await heartbeat(runtime, 'context-attachment-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'context-attachment-controller'
  }));

  assert.equal(claimed.response.statusCode, 200);
  assert.equal(claimed.payload.claimed, true);
  assert.equal(claimed.payload.delivery.files.length, 1);
  const hydrated = claimed.payload.delivery.files[0];
  assert.equal(hydrated.fileName, 'sample.pdf');
  assert.equal(hydrated.mimeType, 'application/pdf');
  assert.equal(hydrated.encoding, 'base64');
  assert.equal(hydrated.contentBase64, bytes.toString('base64'));
  assert.equal(hydrated.size, bytes.length);
  assert.equal(hydrated.originalBytes, bytes.length);
  assert.equal(hydrated.serverFile, undefined);
});

test('v2 task_queue-only context works without file paths or runner context fetch', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  runtime.runnerClient.fetchContext = async () => {
    throw new Error('runner context fetch must not run for task_queue-only context');
  };

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-task-queue-only-context',
      kind: 'context',
      action: 'request',
      payload: {
        include: ['task_queue']
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.equal(ingested.payload.delivery.files.length, 1);

  const content = fs.readFileSync(
    path.join(runtime.store.dataDir, ingested.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(content, /SECTION task_queue/);
  assert.match(content, /<<<ITERA_SECTION_BEGIN:task_queue>>>/);
  assert.match(content, /"total": 1/);
  assert.match(content, /"activeCount": 1/);
  assert.match(content, /"nextPriorityTasks"/);
  assert.match(content, /"id": "task-1"/);
  assert.match(content, /"title": "First task"/);
  assert.match(content, /"sections": \[/);
  assert.doesNotMatch(content, /^FILE /m);
});

test('v2 deep context includes work without file paths or runner context fetch', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  runtime.runnerClient.fetchContext = async () => {
    throw new Error('runner context fetch must not run for include-only context');
  };

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-deep-include-only-context',
      kind: 'context',
      action: 'request',
      payload: {
        include: ['agent_instruction', 'environment'],
        depth: 3
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.equal(ingested.payload.delivery.files.length, 1);

  const content = fs.readFileSync(
    path.join(runtime.store.dataDir, ingested.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(content, /SECTION agent_instruction/);
  assert.match(content, /<<<ITERA_SECTION_BEGIN:agent_instruction>>>/);
  assert.match(content, /Ты — агент проекта/);
  assert.match(content, /SECTION environment/);
  assert.match(content, /<<<ITERA_SECTION_BEGIN:environment>>>/);
  assert.match(content, /Server\/Gate is source of truth/);
  assert.match(content, /runner: container/);
  assert.match(content, /"agent_instruction"/);
  assert.match(content, /"environment"/);
  assert.doesNotMatch(content, /^FILE /m);
});

test('v2 context rejects unknown include names explicitly', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [start, JSON.stringify({
    id: 'v2-unknown-context-include',
    kind: 'context',
    action: 'request',
    payload: { include: ['mystery_layer'] }
  }), end].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.equal(ingested.payload.processing.failedCount, 1);
  assert.match(ingested.payload.delivery.text, /Unsupported context include: mystery_layer/);
  assert.match(ingested.payload.delivery.text, /Supported includes: task_queue, project_state, observability, terminal_output, environment, file_tree, agent_instruction/);
});

test('v2 context envelope executes nested payload paths', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-context-nested-envelope',
      kind: 'context',
      action: 'request',
      payload: {
        paths: ['AGENTS.md']
      }
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.equal(ingested.payload.delivery.files.length, 1);
  const envelopeText = fs.readFileSync(
    path.join(runtime.store.dataDir, ingested.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(envelopeText, /FILE AGENTS\.md/);
  assert.match(envelopeText, /content:AGENTS\.md/);
});

test('v2 snapshot command preserves runner zip and index attachments', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    start,
    JSON.stringify({
      id: 'v2-snapshot-attachment',
      kind: 'snapshot',
      action: 'snapshot'
    }),
    end
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.deepEqual(
    ingested.payload.delivery.files.map((file) => file.fileName),
    [
      'itera-snapshot-test.zip',
      'itera-snapshot-test-index.txt',
      'itera-context-task-queue-v2-snapshot-attachment.txt'
    ]
  );
  assert.equal(ingested.payload.delivery.files[0].mimeType, 'application/zip');
  // Snapshot bytes and the task-queue section are server-owned files, never inlined.
  assert.equal(ingested.payload.delivery.files[0].encoding, 'server-file');
  assert.equal(ingested.payload.delivery.files[2].encoding, 'server-file');
  const snapshotQueueText = fs.readFileSync(
    path.join(runtime.store.dataDir, ingested.payload.delivery.files[2].serverFile),
    'utf8'
  );
  assert.match(snapshotQueueText, /SECTION task_queue/);
  assert.match(snapshotQueueText, /"nextPriorityTasks"/);
  assert.match(snapshotQueueText, /"id": "task-1"/);
  assert.match(ingested.payload.delivery.text, /file1: itera-snapshot-test\.zip/);
  assert.match(ingested.payload.delivery.text, /file2: itera-snapshot-test-index\.txt/);
  assert.match(ingested.payload.delivery.text, /file3: itera-context-task-queue-v2-snapshot-attachment\.txt/);
});

test('command ingest returns a delivered failure for every recognized legacy marker', async () => {
  const cases = [
    ['ITERA_TERMINAL_V1', 'END_ITERA_TERMINAL', '{"id":"legacy-terminal","command":"node"}'],
    ['ITERA_CONTEXT_REQUEST_V1', 'END_ITERA_CONTEXT_REQUEST', 'id: legacy-context'],
    ['ITERA_EDIT_V1', 'END_ITERA_EDIT', '{"id":"legacy-edit"}'],
    ['ITERA_UPDATE_V1', 'END_ITERA_UPDATE', '{"id":"legacy-update"}'],
    ['ITERA_TASKS_UPDATE_V1', 'END_ITERA_TASKS_UPDATE', '{"id":"legacy-tasks"}']
  ];

  for (const [index, [marker, endMarker, body]] of cases.entries()) {
    const runtime = makeRuntime();
    const existing = await runtime.store.listRecords('itera-core', 'activity');
    await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });
    const tasksBefore = await runtime.store.listRecords('itera-core', 'task');
    const ideasBefore = await runtime.store.listRecords('itera-core', 'idea');
    const rawText = [marker, body, endMarker].join('\n');

    const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      rawText,
      source: {
        type: 'assistant-code-block',
        role: 'assistant',
        messageId: `legacy-message-${index}`,
        messageIndex: index,
        codeIndex: 0,
        blockIndex: 0,
        offset: 0,
        codeTextLength: rawText.length,
        tabId: 1,
        providerId: 'chatgpt',
        sessionKey: 'chat-1'
      }
    }));

    assert.equal(ingested.response.statusCode, 201, marker);
    assert.equal(ingested.payload.activity.executionStatus, 'failed', marker);
    assert.equal(ingested.payload.deliveryStatus, 'pending', marker);
    assert.equal(ingested.payload.processing.failedCount, 1, marker);
    assert.match(ingested.payload.delivery.text, /ITERA_V2_REPORT/, marker);
    assert.match(ingested.payload.delivery.text, /status: failed/, marker);
    assert.match(ingested.payload.delivery.text, new RegExp(marker), marker);
    assert.match(ingested.payload.delivery.text, /Use ITERA_V2_COMMAND/, marker);
    assert.match(ingested.payload.delivery.text, /code: V2_COMMAND_LEGACY_FORMAT_UNSUPPORTED/, marker);

    const activities = await runtime.store.listRecords('itera-core', 'activity');
    assert.equal(activities.length, 1, marker);
    assert.equal(activities[0].marker, marker);
    assert.deepEqual(await runtime.store.listRecords('itera-core', 'task'), tasksBefore, marker);
    assert.deepEqual(await runtime.store.listRecords('itera-core', 'idea'), ideasBefore, marker);
    assert.equal(runtime.changes.size, 0, marker);
    assert.equal(runtime.store.events.some((event) => event.type === 'activity.v2.command.ingested'), true, marker);
    assert.equal(runtime.store.events.some((event) => event.type.startsWith('terminal.exec.')), false, marker);
    assert.equal(runtime.store.events.some((event) => event.type.startsWith('context.')), false, marker);
  }
});

test('v2 edit command applies through ChangeEngine and creates edit report delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-edit-mutation',
      kind: 'edit',
      action: 'apply',
      payload: {
        id: 'v2-edit-mutation',
        path: 'server/src/example.js',
        summary: 'Apply V2 edit',
        ops: [
          {
            op: 'replace_text',
            old: 'const before = true;\n',
            new: 'const after = true;\n'
          }
        ]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.failedCount, 0);
  assert.equal(ingested.payload.processing.results[0].mutation.kind, 'edit');
  assert.equal(ingested.payload.processing.results[0].mutation.applied, true);
  assert.equal(ingested.payload.processing.results[0].mutation.edit.path, 'server/src/example.js');
  assert.match(ingested.payload.delivery.text, /ITERA_EDIT_REPORT_V1/);
  assert.match(ingested.payload.delivery.text, /id: v2-edit-mutation/);
  assert.match(ingested.payload.delivery.text, /status: applied/);
});

// Отчёт брал из ошибки только message, хотя editor-tools уже посчитал hint и
// похожие строки файла. Без них повтор той же правки был вслепую. Разбор
// ошибки (pack error) раньше никогда не доходил до агента: расширение просит
// только pack=boot, поэтому Gate встраивает его прямо в failure-отчёт.
test('failed edit report carries the hint, nearby file lines, and the error explanation', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-edit-missing-anchor',
      kind: 'edit',
      action: 'apply',
      payload: {
        id: 'v2-edit-missing-anchor',
        path: 'server/src/example.js',
        summary: 'Edit text that is not in the file',
        // Двойной пробел: точного совпадения нет, но строка узнаваемо похожа.
        ops: [{ op: 'replace_text', old: 'const  before = true;\n', new: 'const after = true;\n' }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  const text = ingested.payload.delivery.text;

  assert.match(text, /ITERA_EDIT_REPORT_V1/);
  assert.match(text, /code: OLD_STRING_NOT_FOUND/);
  assert.match(text, /failedOp: payload\.ops\[0\]/);
  assert.match(text, /field: old/);
  assert.match(text, /hint: Edit operations use exact text matching/);
  assert.match(text, /nearby \(строки текущего файла\):/);
  assert.match(text, /^ {2}1: const before = true;$/m);

  // Разбор ошибки идёт после end-маркера: структура отчёта не меняется.
  assert.match(text, /END_ITERA_EDIT_REPORT\n\nКоманда не применена: /);
  assert.match(text, /Правильный шаблон ITERA_V2_COMMAND:/);
  assert.match(text, /"kind": "edit"/);
  assert.match(text, /Отправь исправленную команду с НОВЫМ id\./);
});

test('unparsable command failure still explains the envelope contract', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: ['ITERA_V2_COMMAND', '{"id":"broken",', 'END_ITERA_V2_COMMAND'].join('\n')
  }));

  const text = ingested.payload.delivery.text;
  assert.match(text, /status: failed/);
  assert.match(text, /END_ITERA_V2_REPORT\n\nКоманда не применена: /);
  assert.match(text, /Отправь исправленную команду с НОВЫМ id\./);
});

test('v2 extension edit keeps reload deploy plan until a later delivery claim', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-extension-reload',
      kind: 'edit',
      action: 'apply',
      payload: {
        id: 'v2-extension-reload',
        path: 'extension-next/sidepanel.js',
        summary: 'Apply extension edit',
        ops: [{
          op: 'replace_text',
          old: 'const before = true;\n',
          new: 'const after = true;\n'
        }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.deepEqual(ingested.payload.delivery.deployPlan, [{
    action: 'reload-extension',
    files: ['extension-next/sidepanel.js']
  }]);

  await heartbeat(runtime, 'extension-controller');
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'extension-controller',
    leaseMs: 30000
  }));

  assert.equal(claimed.payload.claimed, true);
  assert.deepEqual(claimed.payload.delivery.deployPlan, [{
    action: 'reload-extension',
    files: ['extension-next/sidepanel.js']
  }]);
});

test('v2 update command applies an itera.change.v1 envelope and creates apply report delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-update-mutation',
      kind: 'update',
      action: 'apply',
      payload: {
        changePackage: {
          schema: 'itera.change.v1',
          payloadId: 'v2-update-mutation',
          summary: 'Apply V2 update',
          changes: [
            {
              path: 'server/src/example.js',
              mode: 'write',
              content: 'module.exports = true;\n'
            }
          ]
        }
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.results[0].mutation.kind, 'update');
  assert.equal(ingested.payload.processing.results[0].mutation.applied, true);
  assert.equal(ingested.payload.processing.results[0].mutation.change.payloadId, 'v2-update-mutation');
  assert.match(ingested.payload.delivery.text, /ITERA_APPLY_REPORT_V1/);
  assert.match(ingested.payload.delivery.text, /payloadId: v2-update-mutation/);
  assert.match(ingested.payload.delivery.text, /status: applied/);
});

// payloadId — дубликат id команды, который агент просто забывал повторить.
// Отказ стоил лишнего круга ни за что: id команды уже уникален.
test('a change package without payloadId falls back to the command id', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: '042-update-without-payload-id',
      kind: 'update',
      action: 'apply',
      payload: {
        id: '042-update-without-payload-id',
        changePackage: {
          schema: 'itera.change.v1',
          summary: 'Apply V2 update without payloadId',
          changes: [{ path: 'server/src/example.js', mode: 'write', content: 'module.exports = true;\n' }]
        }
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'done', ingested.payload.delivery?.text);
  assert.equal(ingested.payload.processing.results[0].mutation.change.payloadId, '042-update-without-payload-id');
  assert.match(ingested.payload.delivery.text, /payloadId: 042-update-without-payload-id/);
  // Неверный формат по-прежнему падает — это проверяет engine.test.js на
  // настоящем валидаторе (здесь ChangeEngine подменён).
});

test('Idea message arriving after reminder claim remains pending after an addressed reply', async () => {
  const runtime = makeRuntime();
  const existingActivity = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existingActivity.map((record) => record.id)
  });
  await runtime.store.setRecords('itera-core', 'idea', [{
    id: 'idea-race',
    title: 'Idea race',
    text: 'Race regression',
    messages: [{
      id: 'message-a',
      role: 'user',
      text: 'First question',
      createdAt: '2026-07-13T18:18:42.000Z',
      updatedAt: '2026-07-13T18:18:42.000Z'
    }],
    createdAt: '2026-07-13T18:18:42.000Z',
    updatedAt: '2026-07-13T18:18:42.000Z'
  }]);

  const queued = await json(runtime, makeRequest('POST', '/api/v2/user-messages', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    id: 'delivery-before-idea-race',
    text: 'Trigger the reminder snapshot.',
    files: []
  }));
  await heartbeat(runtime, 'idea-race-controller');
  const firstClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'idea-race-controller',
    leaseMs: 60_000
  }));

  assert.equal(firstClaim.payload.claimed, true);
  assert.match(firstClaim.payload.projectReminder, /idea-race \/ message-a — Idea race: First question/);
  assert.match(firstClaim.payload.projectReminder, /replyToMessageId: message-a/);

  const secondMessage = await json(runtime, makeRequest('POST', '/api/v2/ideas', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    ops: [{
      op: 'message',
      id: 'idea-race',
      messageId: 'message-b',
      text: 'Second question'
    }]
  }));
  assert.equal(secondMessage.response.statusCode, 200);
  assert.equal(secondMessage.payload.appliedCount, 1);

  const commandId = 'idea-race-reply-a';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'ideas',
      action: 'update',
      payload: {
        summary: 'Reply only to the claimed Idea message',
        id: commandId,
        ops: [{
          op: 'reply',
          id: 'idea-race',
          replyToMessageId: 'message-a',
          text: 'First answer'
        }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const replied = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(replied.response.statusCode, 201);
  assert.equal(replied.payload.activity.executionStatus, 'done');
  assert.equal(replied.payload.processing.failedCount, 0);
  assert.equal(replied.payload.processing.results[0].mutation.results[0].replyToMessageId, 'message-a');

  const [storedIdea] = await runtime.store.listRecords('itera-core', 'idea');
  const agentReply = storedIdea.messages.find((message) => message.role === 'agent');
  assert.equal(agentReply.replyToMessageId, 'message-a');
  assert.equal(storedIdea.messages.some((message) => message.id === 'message-b' && message.role === 'user'), true);

  await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(queued.payload.deliveryId)}`,
    {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));

  const nextClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'idea-race-controller',
    leaseMs: 60_000
  }));

  assert.equal(nextClaim.payload.claimed, true);
  assert.match(nextClaim.payload.projectReminder, /idea-race \/ message-b — Idea race: Second question/);
  assert.match(nextClaim.payload.projectReminder, /replyToMessageId: message-b/);
  assert.doesNotMatch(nextClaim.payload.projectReminder, /replyToMessageId: message-a/);
});

test('v2 task command mutates server records and creates task report delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((item) => item.id) });

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-task-mutation',
      kind: 'tasks',
      action: 'update',
      payload: {
        id: 'v2-task-mutation',
        ops: [
          {
            op: 'start',
            id: 'task-1',
            appendAgentNotes: 'Started by V2.'
          }
        ]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'done');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.results[0].mutation.kind, 'tasks');
  assert.equal(ingested.payload.processing.results[0].mutation.appliedCount, 1);
  const tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks[0].status, 'doing');
  assert.equal(tasks[0].origin, 'agent');
  assert.equal(tasks[0].userNotes, '');
  assert.equal(tasks[0].agentNotes, 'Existing agent note.\n\nStarted by V2.');
  assert.equal(Object.prototype.hasOwnProperty.call(tasks[0], 'notes'), false);
  assert.match(ingested.payload.delivery.text, /ITERA_TASKS_REPORT_V1/);
  assert.match(ingested.payload.delivery.text, /commandId: v2-task-mutation/);
  assert.match(ingested.payload.delivery.text, /currentTaskId: task-1/);
});

test('Gate owns task creator provenance at each mutation boundary', async () => {
  const runtime = makeRuntime();
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');

  const agentCreated = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [
      start,
      JSON.stringify({
        id: 'v2-agent-created-task',
        kind: 'tasks',
        action: 'update',
        payload: {
          ops: [{
            op: 'create',
            title: 'Created through an agent command',
            origin: 'user',
            status: 'todo'
          }]
        }
      }),
      end
    ].join('\n')
  }));

  assert.equal(agentCreated.response.statusCode, 201);
  assert.equal(agentCreated.payload.processing.failedCount, 0);
  let tasks = await runtime.store.listRecords('itera-core', 'task');
  const agentTask = tasks.find((task) => task.title === 'Created through an agent command');
  assert.ok(agentTask);
  assert.equal(agentTask.origin, 'agent');
  assert.equal(agentTask.seenAt, null);

  const userCreated = await json(runtime, makeRequest('POST', '/api/v2/tasks', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    ops: [{
      op: 'create',
      title: 'Created through the user Tasks API',
      origin: 'agent',
      status: 'todo'
    }]
  }));

  assert.equal(userCreated.response.statusCode, 200);
  tasks = await runtime.store.listRecords('itera-core', 'task');
  const userTask = tasks.find((task) => task.title === 'Created through the user Tasks API');
  assert.ok(userTask);
  assert.equal(userTask.origin, 'user');
  assert.ok(userTask.seenAt);
});

test('Gate task queues create, move, assign, and scope task reads to the provider session', async () => {
  const runtime = makeRuntime();

  const initial = await json(runtime, makeRequest(
    'GET',
    '/api/records?providerId=chatgpt&sessionKey=chat-1&kind=task'
  ));
  assert.equal(initial.response.statusCode, 200);
  assert.equal(initial.payload.taskQueueId, 'main');
  assert.equal(initial.payload.total, 1);
  assert.equal(initial.payload.items[0].id, 'task-1');

  const created = await json(runtime, makeRequest('POST', '/api/v2/task-queues', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    name: 'Focus'
  }));
  assert.equal(created.response.statusCode, 201);
  assert.equal(created.payload.ok, true);
  assert.equal(created.payload.queue.id, 'focus');
  assert.equal(created.payload.taskQueueId, 'main');
  assert.equal(created.payload.queues.some((queue) => queue.id === 'focus'), true);

  // A digit-leading name must still allocate a usable id. normalizeTaskQueueId
  // maps anything not starting with a letter onto the main queue id, so this
  // used to spin the suffix search forever and block the whole Gate event loop.
  const digitLed = await json(runtime, makeRequest('POST', '/api/v2/task-queues', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    name: '2024 tasks'
  }));
  assert.equal(digitLed.response.statusCode, 201);
  assert.notEqual(digitLed.payload.queue.id, 'main');
  assert.match(digitLed.payload.queue.id, /^[a-z]/);

  // Colliding with the reserved main queue must fall through to a free suffix.
  const collidesWithMain = await json(runtime, makeRequest('POST', '/api/v2/task-queues', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    name: 'Main'
  }));
  assert.equal(collidesWithMain.response.statusCode, 201);
  assert.notEqual(collidesWithMain.payload.queue.id, 'main');

  const moved = await json(runtime, makeRequest('POST', '/api/v2/task-queues/move-task', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    taskId: 'task-1',
    taskQueueId: 'focus'
  }));
  assert.equal(moved.response.statusCode, 200);
  assert.equal(moved.payload.taskQueueId, 'main');
  assert.equal(moved.payload.targetQueueId, 'focus');
  assert.equal(moved.payload.total, 0);
  assert.deepEqual(moved.payload.items, []);

  const assigned = await json(runtime, makeRequest('POST', '/api/session-bindings/set-task-queue', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    taskQueueId: 'focus'
  }));
  assert.equal(assigned.response.statusCode, 200);
  assert.equal(assigned.payload.binding.taskQueueId, 'focus');

  const focused = await json(runtime, makeRequest(
    'GET',
    '/api/records?providerId=chatgpt&sessionKey=chat-1&kind=task'
  ));
  assert.equal(focused.response.statusCode, 200);
  assert.equal(focused.payload.taskQueueId, 'focus');
  assert.equal(focused.payload.total, 1);
  assert.equal(focused.payload.items[0].id, 'task-1');
  assert.equal(focused.payload.items[0].queueId, 'focus');
  assert.equal(focused.payload.queues.find((queue) => queue.id === 'focus').taskCount, 1);

  await runtime.store.setRecords('itera-core', 'task', [
    ...focused.payload.items,
    {
      id: 'task-main-only',
      title: 'Main-only task',
      status: 'todo',
      origin: 'agent',
      queueId: 'main',
      createdAt: '2026-07-10T17:12:00.000Z',
      updatedAt: '2026-07-10T17:12:00.000Z'
    }
  ]);

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const scopedContext = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [
      start,
      JSON.stringify({
        id: 'task-queue-focus-context',
        kind: 'context',
        action: 'request',
        payload: { include: ['task_queue'] }
      }),
      end
    ].join('\n')
  }));
  assert.equal(scopedContext.response.statusCode, 201);
  assert.equal(scopedContext.payload.processing.failedCount, 0);
  const contextText = fs.readFileSync(
    path.join(runtime.store.dataDir, scopedContext.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(contextText, /First task/);
  assert.doesNotMatch(contextText, /Main-only task/);
});

test('v2 task attachments persist as scoped Gate files, hydrate exact bytes, and delete with the reference', async () => {
  const runtime = makeRuntime();
  const bytes = Buffer.from([0, 7, 10, 13, 42, 128, 255]);

  const uploaded = await json(runtime, makeRequest('POST', '/api/v2/tasks', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    ops: [{
      op: 'update',
      id: 'task-1',
      addAttachments: [{
        fileName: '../task-sample.bin',
        mimeType: 'application/octet-stream',
        contentBase64: bytes.toString('base64')
      }]
    }]
  }));

  assert.equal(uploaded.response.statusCode, 200);
  assert.equal(uploaded.payload.ok, true);
  assert.equal(uploaded.payload.appliedCount, 1);
  const task = uploaded.payload.items.find((item) => item.id === 'task-1');
  assert.ok(task);
  assert.equal(task.attachments.length, 1);
  const reference = task.attachments[0];
  assert.equal(reference.fileName, 'task-sample.bin');
  assert.equal(reference.mimeType, 'application/octet-stream');
  assert.equal(reference.encoding, 'server-file');
  assert.equal(reference.contentBase64, undefined);
  assert.equal(reference.size, bytes.length);
  assert.match(reference.serverFile, /^attachments\/task\//);
  const diskPath = path.join(runtime.store.dataDir, reference.serverFile);
  assert.equal(fs.existsSync(diskPath), true);
  assert.deepEqual(fs.readFileSync(diskPath), bytes);

  await assert.rejects(
    () => json(runtime, makeRequest('POST', '/api/v2/tasks', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      ops: [{
        op: 'update',
        id: 'task-1',
        attachments: [{
          ...reference,
          serverFile: 'attachments/task/guessed-foreign-file.bin'
        }]
      }]
    })),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.code, 'TASK_ATTACHMENT_REFERENCE_FORBIDDEN');
      return true;
    }
  );

  let stored = (await runtime.store.listRecords('itera-core', 'task'))
    .find((item) => item.id === 'task-1');
  assert.equal(stored.attachments.length, 1);
  assert.equal(stored.attachments[0].serverFile, reference.serverFile);
  assert.equal(fs.existsSync(diskPath), true);

  const read = await json(runtime, makeRequest('POST', '/api/v2/tasks/attachment', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    taskId: 'task-1',
    serverFile: reference.serverFile
  }));

  assert.equal(read.response.statusCode, 200);
  assert.equal(read.payload.ok, true);
  assert.equal(read.payload.workspaceId, 'itera-core');
  assert.equal(read.payload.taskId, 'task-1');
  assert.equal(read.payload.attachment.fileName, 'task-sample.bin');
  assert.equal(read.payload.attachment.mimeType, 'application/octet-stream');
  assert.equal(read.payload.attachment.encoding, 'base64');
  assert.equal(read.payload.attachment.contentBase64, bytes.toString('base64'));
  assert.equal(read.payload.attachment.serverFile, undefined);

  const removed = await json(runtime, makeRequest('POST', '/api/v2/tasks', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    ops: [{ op: 'update', id: 'task-1', attachments: [] }]
  }));

  assert.equal(removed.response.statusCode, 200);
  stored = removed.payload.items.find((item) => item.id === 'task-1');
  assert.deepEqual(stored.attachments, []);
  assert.equal(fs.existsSync(diskPath), false);
});

test('v2 context request reads canonical task attachment serverFile and rejects guessed task paths', async () => {
  const runtime = makeRuntime();
  const html = '<!doctype html><html><body><h1>Canonical task attachment</h1></body></html>';

  const uploaded = await json(runtime, makeRequest('POST', '/api/v2/tasks', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    ops: [{
      op: 'update',
      id: 'task-1',
      addAttachments: [{
        fileName: 'reference.html',
        mimeType: 'text/html;charset=utf-8',
        contentBase64: Buffer.from(html, 'utf8').toString('base64')
      }]
    }]
  }));

  const task = uploaded.payload.items.find((item) => item.id === 'task-1');
  const reference = task.attachments[0];
  assert.match(reference.serverFile, /^attachments\/task\//);

  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const requestContext = async (id, requestedPath) => json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [
      start,
      JSON.stringify({
        id,
        kind: 'context',
        action: 'request',
        payload: { paths: [requestedPath] }
      }),
      end
    ].join('\n')
  }));

  const context = await requestContext('task-attachment-context', reference.serverFile);
  assert.equal(context.response.statusCode, 201);
  assert.equal(context.payload.activity.executionStatus, 'done');
  assert.equal(context.payload.processing.failedCount, 0);
  const contextText = fs.readFileSync(
    path.join(runtime.store.dataDir, context.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(contextText, new RegExp(`FILE ${reference.serverFile.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}`));
  assert.match(contextText, /Canonical task attachment/);

  const guessed = await requestContext('guessed-task-attachment-context', 'attachments/task/guessed-foreign-file.html');
  assert.equal(guessed.response.statusCode, 201);
  assert.equal(guessed.payload.activity.executionStatus, 'done');
  assert.equal(guessed.payload.processing.failedCount, 0);
  const guessedText = fs.readFileSync(
    path.join(runtime.store.dataDir, guessed.payload.delivery.files[0].serverFile),
    'utf8'
  );
  assert.match(guessedText, /Task attachment not found: attachments\/task\/guessed-foreign-file\.html/);
  assert.doesNotMatch(guessedText, /File not found: attachments\/task\/guessed-foreign-file\.html/);
});

test('v2 Artifact library persists exact bytes, scopes reads, and deletes the physical file', async () => {
  const runtime = makeRuntime();
  const bytes = Buffer.from([0, 3, 7, 10, 13, 42, 128, 255]);

  const created = await json(runtime, makeRequest('POST', '/api/v2/artifacts', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    action: 'create',
    title: 'Binary reference',
    sourceUrl: 'https://example.com/source?id=7',
    files: [{
      fileName: '../artifact-sample.bin',
      mimeType: 'application/octet-stream',
      contentBase64: bytes.toString('base64')
    }]
  }));

  assert.equal(created.response.statusCode, 201);
  assert.equal(created.payload.ok, true);
  assert.equal(created.payload.items.length, 1);
  const artifact = created.payload.artifact;
  assert.ok(artifact.id);
  assert.equal(artifact.title, 'Binary reference');
  assert.equal(artifact.fileName, 'artifact-sample.bin');
  assert.equal(artifact.mimeType, 'application/octet-stream');
  assert.equal(artifact.encoding, 'server-file');
  assert.equal(artifact.size, bytes.length);
  assert.equal(artifact.originalBytes, bytes.length);
  assert.equal(artifact.sourceUrl, 'https://example.com/source?id=7');
  assert.equal(artifact.contentBase64, undefined);
  assert.match(artifact.serverFile, /^attachments\/artifact\//);

  const diskPath = path.join(runtime.store.dataDir, artifact.serverFile);
  assert.equal(fs.existsSync(diskPath), true);
  assert.deepEqual(fs.readFileSync(diskPath), bytes);

  const listed = await json(runtime, makeRequest(
    'GET',
    '/api/v2/artifacts?providerId=chatgpt&sessionKey=chat-1'
  ));
  assert.equal(listed.response.statusCode, 200);
  assert.equal(listed.payload.ok, true);
  assert.equal(listed.payload.total, 1);
  assert.equal(listed.payload.items[0].id, artifact.id);
  assert.equal(listed.payload.items[0].serverFile, artifact.serverFile);

  const read = await json(runtime, makeRequest('POST', '/api/v2/artifacts/file', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    artifactId: artifact.id,
    serverFile: artifact.serverFile
  }));

  assert.equal(read.response.statusCode, 200);
  assert.equal(read.payload.ok, true);
  assert.equal(read.payload.workspaceId, 'itera-core');
  assert.equal(read.payload.artifactId, artifact.id);
  assert.equal(read.payload.file.fileName, 'artifact-sample.bin');
  assert.equal(read.payload.file.mimeType, 'application/octet-stream');
  assert.equal(read.payload.file.encoding, 'base64');
  assert.equal(read.payload.file.contentBase64, bytes.toString('base64'));
  assert.equal(read.payload.file.originalBytes, bytes.length);
  assert.equal(read.payload.file.serverFile, undefined);

  await assert.rejects(
    () => json(runtime, makeRequest('POST', '/api/v2/artifacts/file', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      artifactId: artifact.id,
      serverFile: 'attachments/artifact/guessed-foreign-file.bin'
    })),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.code, 'ARTIFACT_FILE_NOT_FOUND');
      return true;
    }
  );

  await assert.rejects(
    () => json(runtime, makeRequest(
      'GET',
      '/api/records?providerId=chatgpt&sessionKey=chat-1&kind=artifact'
    )),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'ARTIFACT_READ_REQUIRES_V2');
      return true;
    }
  );

  for (const request of [
    makeRequest('POST', '/api/records', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      kind: 'artifact',
      items: []
    }),
    makeRequest('POST', '/api/records/patch', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      kind: 'artifact',
      upsert: [],
      removeIds: []
    })
  ]) {
    await assert.rejects(
      () => json(runtime, request),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'ARTIFACT_MUTATION_REQUIRES_V2');
        return true;
      }
    );
  }

  assert.equal((await runtime.store.listRecords('itera-core', 'artifact')).length, 1);
  assert.equal(fs.existsSync(diskPath), true);

  const removed = await json(runtime, makeRequest('POST', '/api/v2/artifacts', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    action: 'delete',
    artifactId: artifact.id
  }));

  assert.equal(removed.response.statusCode, 200);
  assert.equal(removed.payload.ok, true);
  assert.equal(removed.payload.artifactId, artifact.id);
  assert.deepEqual(removed.payload.items, []);
  assert.equal(fs.existsSync(diskPath), false);
  assert.deepEqual(await runtime.store.listRecords('itera-core', 'artifact'), []);
});

test('invalid v2 task operations fail atomically without changing server records', async () => {
  const runtime = makeRuntime();
  const existingActivity = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existingActivity.map((item) => item.id) });
  const before = await runtime.store.listRecords('itera-core', 'task');

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'v2-task-atomic-failure',
      kind: 'tasks',
      action: 'update',
      payload: {
        id: 'v2-task-atomic-failure',
        ops: [
          { op: 'start', id: 'task-1' },
          { op: 'complete', id: 'missing-task' }
        ]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.failedCount, 1);
  assert.deepEqual(await runtime.store.listRecords('itera-core', 'task'), before);
  assert.match(ingested.payload.delivery.text, /status: failed/);
  assert.match(ingested.payload.delivery.text, /TASK_OPERATION_FAILED/);
});

test('v2 task commands reject unknown op fields before mutation', async () => {
  const runtime = makeRuntime();
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [start, JSON.stringify({
    id: 'v2-task-unknown-position',
    kind: 'tasks',
    action: 'update',
    payload: { ops: [{ op: 'start', id: 'task-1', position: 1 }] }
  }), end].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.equal(ingested.payload.processing.failedCount, 1);
  assert.match(ingested.payload.delivery.text, /unsupported field: position/);
  assert.match(ingested.payload.delivery.text, /Supported fields: .*attachments, addAttachments/);
  const tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks[0].status, 'todo');
  assert.equal(runtime.changes.size, 0);
});

test('v2 task commands ignore client creator on create and reject later creator changes', async () => {
  const runtime = makeRuntime();
  const existingActivity = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existingActivity.map((item) => item.id) });
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');

  const created = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [start, JSON.stringify({
      id: 'v2-task-create-human',
      kind: 'tasks',
      action: 'update',
      payload: { ops: [{ op: 'create', id: 'ignored-client-id', title: 'Human task', origin: 'user', userNotes: 'User context.' }] }
    }), end].join('\n')
  }));

  assert.equal(created.payload.activity.executionStatus, 'done');
  let tasks = await runtime.store.listRecords('itera-core', 'task');
  const humanTask = tasks.find((task) => task.title === 'Human task');
  assert.equal(humanTask.id, 'IT-001');
  assert.equal(tasks.some((task) => task.id === 'ignored-client-id'), false);
  assert.equal(humanTask.origin, 'agent');
  assert.equal(humanTask.userNotes, 'User context.');
  assert.equal(humanTask.agentNotes, '');

  const changed = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [start, JSON.stringify({
      id: 'v2-task-change-creator',
      kind: 'tasks',
      action: 'update',
      payload: { ops: [{ op: 'update', id: 'IT-001', origin: 'agent' }] }
    }), end].join('\n')
  }));

  assert.equal(changed.payload.activity.executionStatus, 'failed');
  assert.match(changed.payload.delivery.text, /origin may only be set when creating a task/);
  tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks.find((task) => task.id === 'IT-001').origin, 'agent');
});

test('v2 validation rejects unknown fields for the envelope and every canonical kind before execution', async () => {
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const v2 = (command) => [start, JSON.stringify(command), end].join('\n');
  const cases = [
    {
      name: 'envelope',
      field: 'workspace',
      rawText: v2({ id: 'unknown-envelope', workspace: 'itera-core', kind: 'smoke', action: 'noop', payload: {} })
    },
    {
      // Список полей приходит из editor-tools, поэтому валидатор и исполнитель
      // не могут разойтись: алиас old_string отклоняется здесь, а не на apply.
      name: 'edit op',
      field: 'old_string',
      rawText: v2({
        id: 'unknown-edit-op-field',
        kind: 'edit',
        action: 'apply',
        payload: {
          path: 'server/src/example.js',
          ops: [{ op: 'replace_text', old_string: 'a', new: 'b' }]
        }
      })
    },
    {
      name: 'update changePackage',
      field: 'projectId',
      rawText: v2({
        id: 'unknown-update-project',
        kind: 'update',
        action: 'apply',
        payload: {
          changePackage: {
            schema: 'itera.change.v1',
            payloadId: 'unknown-update-project',
            projectId: 'itera',
            summary: 'Reject client-owned project id',
            changes: []
          }
        }
      })
    },
    ...[
      ['terminal', 'exec', { command: 'node', args: [] }],
      ['context', 'request', { paths: ['server/src/server.js'] }],
      ['snapshot', 'snapshot', { include: ['file_tree'] }],
      ['edit', 'apply', { path: 'server/src/example.js', ops: [] }],
      ['update', 'apply', { changePackage: { schema: 'itera.change.v1', payloadId: 'unknown-update', summary: 'Validate update payload', changes: [] } }],
      ['tasks', 'update', { ops: [] }],
      ['ideas', 'update', { ops: [] }],
      ['threads', 'reply', { threadId: 'thread-1', replyToMessageId: 'message-1', text: 'Reply.' }],
      ['smoke', 'noop', {}],
      ['noop', 'noop', {}]
    ].map(([kind, action, payload]) => ({
      name: kind,
      field: 'unexpected',
      rawText: v2({ id: `unknown-${kind}`, kind, action, payload: { ...payload, unexpected: true } })
    }))
  ];

  for (const item of cases) {
    const runtime = makeRuntime();
    const existing = await runtime.store.listRecords('itera-core', 'activity');
    await runtime.store.patchRecords('itera-core', 'activity', { removeIds: existing.map((record) => record.id) });
    const tasksBefore = await runtime.store.listRecords('itera-core', 'task');
    const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      providerId: 'chatgpt', sessionKey: 'chat-1', rawText: item.rawText
    }));

    assert.equal(ingested.payload.activity.executionStatus, 'failed', item.name);
    assert.equal(ingested.payload.processing.failedCount, 1, item.name);
    assert.ok(ingested.payload.delivery.text.includes(`unsupported field: ${item.field}`), item.name);
    assert.ok(ingested.payload.delivery.text.includes('Supported fields:'), item.name);
    assert.deepEqual(await runtime.store.listRecords('itera-core', 'task'), tasksBefore, item.name);
    assert.equal(runtime.changes.size, 0, item.name);
    assert.equal(runtime.store.events.some((event) => event.type.startsWith('terminal.exec.')), false, item.name);
    assert.equal(runtime.store.events.some((event) => event.type.startsWith('context.')), false, item.name);
  }
});

// "project": "itera" — протокольный namespace из CONSTITUTION, который агенты
// принимают за поле конверта. Оно инертно (целевой воркспейс решает привязка
// сессии), поэтому принимается молча и не рекламируется в списке полей.
test('envelope project field is accepted, ignored, and never advertised', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const commandId = 'envelope-project-is-ignored';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      project: 'itera',
      kind: 'tasks',
      action: 'update',
      payload: {
        summary: 'Start the seeded task',
        id: commandId,
        ops: [{ op: 'start', id: 'task-1' }]
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.payload.activity.executionStatus, 'done', JSON.stringify(ingested.payload.delivery || {}));
  assert.doesNotMatch(String(ingested.payload.delivery?.text || ''), /unsupported field/);

  const tasks = await runtime.store.listRecords('itera-core', 'task');
  assert.equal(tasks.find((task) => task.id === 'task-1').status, 'doing');

  // Принимаем, но не учим: подсказка по-прежнему называет только канонические поля.
  const unknown = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText: [
      'ITERA_V2_COMMAND',
      JSON.stringify({ id: 'envelope-field-hint', workspace: 'itera-core', kind: 'smoke', action: 'noop', payload: {} }),
      'END_ITERA_V2_COMMAND'
    ].join('\n')
  }));
  assert.match(unknown.payload.delivery.text, /Supported fields: id, kind, action, payload\./);
  assert.doesNotMatch(unknown.payload.delivery.text, /Supported fields:[^.]*project/);
});

test('v2 validation rejects noncanonical aliases and HTTP-only kinds', async () => {
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');

  // 'task' здесь больше нет: это единственный алиас, который нормализуется на
  // входе в 'tasks' (см. отдельный тест выше). Остальные написания по-прежнему
  // падают явно, чтобы не расползались вторые имена одного kind.
  for (const kind of ['idea', 'thread', 'agents', 'skill', 'attach', 'artifact', 'thread_message']) {
    const runtime = makeRuntime();
    const rawText = [start, JSON.stringify({
      id: `singular-${kind}`,
      kind,
      action: kind === 'thread' ? 'reply' : 'update',
      payload: {}
    }), end].join('\n');
    const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      providerId: 'chatgpt', sessionKey: 'chat-1', rawText
    }));

    assert.equal(ingested.payload.activity.executionStatus, 'failed', kind);
    assert.match(ingested.payload.delivery.text, new RegExp(`Unsupported command kind: ${kind}\\b`), kind);
    assert.match(ingested.payload.delivery.text, /V2_COMMAND_KIND_UNSUPPORTED/, kind);
  }
});

test('malformed v2 command JSON produces a pending failure delivery', async () => {
  const runtime = makeRuntime();
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: existing.map((item) => item.id)
  });

  const rawText = [
    'ITERA_V2_COMMAND',
    '{"id":"broken",',
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingested = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(ingested.response.statusCode, 201);
  assert.equal(ingested.payload.activity.executionStatus, 'failed');
  assert.equal(ingested.payload.deliveryStatus, 'pending');
  assert.equal(ingested.payload.processing.failedCount, 1);
  assert.match(ingested.payload.delivery.text, /status: failed/);
  assert.match(ingested.payload.delivery.text, /Could not parse command JSON/);
});

test('v2 execution update turns a done command report into pending delivery', async () => {
  const runtime = makeRuntime();

  const running = await json(runtime, makeRequest('POST', '/api/v2/commands/001/execution', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'running'
  }));

  assert.equal(running.response.statusCode, 200);
  assert.equal(running.payload.ok, true);
  assert.equal(running.payload.activity.commandId, '001');
  assert.equal(running.payload.activity.executionStatus, 'running');
  assert.equal(running.payload.delivery, null);
  assert.equal(await storedDelivery(runtime, running.payload.activity.id), null);

  const done = await json(runtime, makeRequest('POST', '/api/v2/commands/001/execution', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'done',
    report: {
      text: 'ITERA_V2_REPORT\nexecution done\nEND_ITERA_V2_REPORT',
      files: [{
        fileName: 'report.txt',
        mimeType: 'text/plain',
        encoding: 'server-file',
        serverFile: 'attachments/context/report.txt',
        size: 42
      }],
      confirmNeedles: ['execution done']
    }
  }));

  assert.equal(done.response.statusCode, 200);
  assert.equal(done.payload.ok, true);
  assert.equal(done.payload.activity.id, running.payload.activity.id);
  assert.equal(done.payload.activity.executionStatus, 'done');
  assert.equal((await storedDelivery(runtime, done.payload.activity.id)).status, 'pending');
  assert.equal(done.payload.delivery.text, 'ITERA_V2_REPORT\nexecution done\nEND_ITERA_V2_REPORT');
  assert.deepEqual(done.payload.delivery.confirmNeedles, ['execution done']);
  assert.deepEqual(done.payload.delivery.files, [{
    fileName: 'report.txt',
    mimeType: 'text/plain',
    encoding: 'server-file',
    serverFile: 'attachments/context/report.txt',
    size: 42
  }]);

  const pending = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  assert.equal(pending.response.statusCode, 200);
  assert.equal(pending.payload.deliveryCount, 1);
  assert.equal(pending.payload.deliveries[0].activityId, done.payload.activity.id);
  assert.equal(pending.payload.deliveries[0].text, 'ITERA_V2_REPORT\nexecution done\nEND_ITERA_V2_REPORT');

  const eventTypes = runtime.store.events.map((event) => event.type);
  assert.deepEqual(
    eventTypes.filter((type) => type !== 'activity.v2.record.saved'),
    ['activity.v2.command.running', 'activity.v2.command.done']
  );

  const savedEvents = runtime.store.events.filter((event) => event.type === 'activity.v2.record.saved');
  assert.equal(savedEvents.length, 2);
  assert.deepEqual(savedEvents.map((event) => event.payload.activity.executionStatus), ['running', 'done']);
  // Delivery state is not mirrored on the Activity: only the second save carries a deliveryId.
  assert.deepEqual(
    savedEvents.map((event) => Boolean(event.payload.deliveryId)),
    [false, true]
  );
});

test('v2 terminal workspace write refreshes preview without mutating Git', async () => {
  const runtime = makeRuntime();
  const calls = [];
  const snapshots = [
    { ok: true, head: 'h1', branch: 'task', fingerprint: 'before', dirty: false, paths: [], entries: {} },
    { ok: true, head: 'h1', branch: 'task', fingerprint: 'dirty', dirty: true, paths: ['generated.txt'], entries: { 'generated.txt': 'v1' } }
  ];
  runtime.workspaceLifecycleAdapterForWorkspace = async () => ({
    git: {
      async snapshot() { calls.push('snapshot'); return snapshots.shift(); },
      async preflight() { throw new Error('terminal lifecycle must not preflight'); },
      async commit() { throw new Error('terminal lifecycle must not commit'); },
      async publish() { throw new Error('terminal lifecycle must not publish'); }
    }
  });
  runtime.runtimeOrchestrator.afterApply = async () => { calls.push('preview'); return { state: 'ready' }; };

  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'terminal-write-lifecycle',
      kind: 'terminal',
      action: 'exec',
      payload: { command: 'node', args: ['-e', "process.stdout.write('ok')"] }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const result = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(result.response.statusCode, 201);
  assert.equal(result.payload.activity.executionStatus, 'done');
  // workspaceChange is payload state, not compact Activity: read it back the way production does.
  const storedRecord = await runtime.store.getRecord('itera-core', 'activity', result.payload.activity.id);
  assert.equal(storedRecord.workspaceChange.changed, true);
  assert.deepEqual(storedRecord.workspaceChange.paths, ['generated.txt']);
  assert.deepEqual(calls, ['snapshot', 'snapshot', 'preview']);
});

test('runner timeout while finalizing the workspace keeps the finished terminal report', async () => {
  const runtime = makeRuntime();
  let snapshotCalls = 0;
  runtime.workspaceLifecycleAdapterForWorkspace = async () => ({
    git: {
      // First snapshot opens the command window; the second one runs after the
      // command already produced its report. A slow runner failing there is
      // bookkeeping noise, not an execution failure.
      async snapshot() {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return { ok: true, head: 'h1', branch: 'task', fingerprint: 'before', dirty: false, paths: [], entries: {} };
        }
        const error = new Error('Runner request timed out after 1500ms.');
        error.code = 'RUNNER_REQUEST_TIMEOUT';
        throw error;
      },
      async preflight() { throw new Error('must not preflight'); },
      async commit() { throw new Error('must not commit'); },
      async publish() { throw new Error('must not publish'); }
    }
  });

  const commandId = 'terminal-finalize-timeout';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'terminal',
      action: 'exec',
      payload: { id: commandId, command: 'node', args: ['-e', "process.stdout.write('ok')"] }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const result = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(result.response.statusCode, 201);
  assert.equal(snapshotCalls, 2);
  assert.equal(result.payload.activity.executionStatus, 'done', JSON.stringify({
    error: result.payload.activity.error,
    executionError: result.payload.activity.executionError,
    results: result.payload.processing?.results
  }));
  assert.equal(result.payload.activity.error, null);
  const timeoutRecord = await runtime.store.getRecord('itera-core', 'activity', result.payload.activity.id);
  assert.equal(timeoutRecord.workspaceChange.finalized, false);
  assert.match(timeoutRecord.workspaceChange.error, /timed out after 1500ms/);
  assert.match(result.payload.delivery.text, /status: success/);
  assert.doesNotMatch(result.payload.delivery.text, /Runner request timed out/);
});

test('v2 terminal writing invalid Gate JavaScript finishes failed with parser details and skips preview restart', async () => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-terminal-invalid-gate-'));
  fs.mkdirSync(path.join(root, 'server/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server/src/server.js'), 'const broken = ;\n');
  runtime.gateRuntimeRoot = root;

  const snapshots = [
    { ok: true, head: 'h1', branch: 'task', fingerprint: 'before', dirty: false, paths: [], entries: {} },
    {
      ok: true,
      head: 'h1',
      branch: 'task',
      fingerprint: 'after',
      dirty: true,
      paths: ['server/src/server.js'],
      entries: { 'server/src/server.js': 'broken' }
    }
  ];
  runtime.workspaceLifecycleAdapterForWorkspace = async () => ({
    git: {
      async snapshot() { return snapshots.shift(); },
      async preflight() { throw new Error('invalid terminal write must not preflight'); },
      async commit() { throw new Error('invalid terminal write must not commit'); },
      async publish() { throw new Error('invalid terminal write must not publish'); }
    }
  });
  let previewCalls = 0;
  runtime.runtimeOrchestrator.afterApply = async () => {
    previewCalls += 1;
    return { state: 'ready' };
  };

  const commandId = 'terminal-invalid-gate-source';
  const rawText = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: commandId,
      kind: 'terminal',
      action: 'exec',
      payload: { id: commandId, command: 'node', args: ['-e', "process.stdout.write('ok')"] }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const result = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    rawText
  }));

  assert.equal(result.response.statusCode, 201);
  assert.equal(result.payload.activity.executionStatus, 'failed');
  assert.equal(previewCalls, 0);
  assert.match(result.payload.delivery.text, /status: failed/);
  assert.match(result.payload.delivery.text, /server\/src\/server\.js/);
  assert.match(result.payload.delivery.text, /Unexpected token|syntax error/i);
});
