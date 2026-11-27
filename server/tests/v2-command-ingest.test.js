'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const { sha256 } = require('../src/util');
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
  const commandIngest = pathname === '/api/v2/commands/ingest' && body;
  const rawText = commandIngest ? String(body.rawText || body.raw || '').trim() : '';
  const requestBody = commandIngest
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
          providerId: body.providerId,
          sessionKey: body.sessionKey,
          ...(body.source || {})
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

function makeRuntime() {
  const records = new Map();
  const activityStore = memoryActivityStore(records);
  const events = [];
  const terminalRequests = new Map();
  const bindings = [
    { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' },
    { providerId: 'chatgpt', sessionKey: 'chat-2', workspaceId: 'gta-7' }
  ];

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      listPublic: () => [{ id: 'itera-core' }, { id: 'gta-7' }],
      get: (workspaceId) => ({
        id: workspaceId,
        workspaceId,
        runner: {
          mode: 'container',
          http: { url: 'http://runner.test' }
        }
      }),
      registryForWorkspace: (workspaceId) => ({
        get: () => ({ id: 'itera', workspaceId })
      })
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
      }
    },
    sessionBindings: {
      list: () => bindings,
      resolve: ({ provider, providerId, sessionKey }) => {
        const key = `${provider || providerId}:${sessionKey}`;
        return bindings.find((binding) => `${binding.providerId}:${binding.sessionKey}` === key) || null;
      }
    },
    store: {
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'itera-v2-command-ingest-')),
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
      async listActivityRecordsForSession(workspaceId, sessionScopeKey, providerId, sessionKey) {
        return (records.get(`${workspaceId}:activity`) || []).filter((record) => (
          record.sessionScopeKey === sessionScopeKey ||
          (record.providerId === providerId && record.sessionKey === sessionKey)
        ));
      },
      async getActivityRecordByCommandId(workspaceId, sessionScopeKey, commandId) {
        const wanted = String(commandId || '').trim();
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey && (
            record.id === wanted ||
            record.activityId === wanted ||
            record.commandId === wanted ||
            `v2-command:${record.commandId}` === wanted
          )
        )) || null;
      },
      async getActivityRecordByDeliveryId(workspaceId, sessionScopeKey, deliveryId) {
        const wanted = String(deliveryId || '').trim();
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey && (
            record.id === wanted ||
            record.activityId === wanted ||
            record.delivery?.id === wanted ||
            record.deliveryId === wanted ||
            `delivery:${record.activityId}` === wanted
          )
        )) || null;
      },
      async getActivityRecordByIdentity(workspaceId, sessionScopeKey, activityId) {
        const wanted = String(activityId || '').trim();
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.sessionScopeKey === sessionScopeKey && (
            record.id === wanted ||
            record.activityId === wanted ||
            `activity:${sessionScopeKey}:${record.activityId}` === wanted
          )
        )) || null;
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
      async insertRecordIfAbsent(workspaceId, kind, record) {
        const key = `${workspaceId}:${kind}`;
        const items = records.get(key) || [];
        const existing = items.find((item) => item.id === record.id) || null;
        if (existing) return { inserted: false, record: existing };
        records.set(key, [...items, record]);
        return { inserted: true, record };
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
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null, at: new Date().toISOString() };
        events.push(event);
        return event;
      },
      async eventsAfter(after = 0, { workspaceId, before, limit } = {}) {
        const threshold = Math.max(0, Number(after) || 0);
        const beforeId = Math.max(0, Number(before) || 0);
        const safeLimit = Math.min(Math.max(Number(limit) || 120, 1), 500);
        let rows = events.filter((event) => !workspaceId || event.workspaceId === workspaceId || event.payload?.workspaceId === workspaceId);
        if (beforeId > 0) rows = rows.filter((event) => Number(event.id) < beforeId).sort((a, b) => Number(b.id) - Number(a.id));
        else if (threshold > 0) rows = rows.filter((event) => Number(event.id) > threshold).sort((a, b) => Number(a.id) - Number(b.id));
        else rows = rows.slice().sort((a, b) => Number(b.id) - Number(a.id));
        const pageRows = rows.slice(0, safeLimit);
        return {
          events: beforeId > 0 || threshold === 0 ? pageRows.slice().reverse() : pageRows,
          hasMore: rows.length > safeLimit
        };
      }
    },
    engine: {},
    events
  };
}


async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

// The record is saved at every pipeline step that adds durable bookkeeping —
// workspaceLifecycle capture before execution, each observed runner job state,
// and workspaceChange attachment after it. Several of those steps share an
// executionStatus, so the invariant is a non-regressing queued -> running ->
// done progression, not one save per status.
const EXECUTION_STATUS_ORDER = ['queued', 'running', 'done'];

function assertMonotonicExecutionStatuses(statuses) {
  assert.equal(statuses.at(0), 'queued');
  assert.equal(statuses.at(-1), 'done');
  const ranks = statuses.map((status) => {
    const rank = EXECUTION_STATUS_ORDER.indexOf(status);
    assert.notEqual(rank, -1, `Unexpected executionStatus: ${status}`);
    return rank;
  });
  assert.deepEqual(ranks, ranks.slice().sort((left, right) => left - right));
  assert.deepEqual([...new Set(statuses)], EXECUTION_STATUS_ORDER);
}

test('v2 command ingest stores and processes smoke command as one scoped activity record', async () => {
  const runtime = makeRuntime();
  const rawText = [
    'ITERA_V2_COMMAND',
    '{',
    '  "id": "001-example",',
    '  "kind": "smoke",',
    '  "action": "noop"',
    '}',
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const result = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    id: '001-example',
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    source: {
      type: 'assistant-code-block',
      role: 'assistant',
      messageId: 'assistant-example-message',
      messageIndex: 0,
      codeIndex: 0,
      blockIndex: 0,
      providerId: 'chatgpt',
      url: 'https://chatgpt.com/c/example',
      detectedAt: '2026-07-08T20:00:00.000Z'
    }
  }));
  assert.equal(result.response.statusCode, 201);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.workspaceId, 'itera-core');
  assert.match(result.payload.activityId, /^activity:[0-9a-f]{16}:v2-command:001-example$/);
  assert.equal(result.payload.commandId, '001-example');
  assert.equal(result.payload.status, 'done');
  assert.equal(result.payload.executionStatus, 'done');
  assert.equal(result.payload.deliveryStatus, 'pending');
  assert.equal(result.payload.processing.processedCount, 1);
  assert.equal(result.payload.processing.failedCount, 0);
  assert.match(result.payload.delivery.text, /001-example/);

  const activity = result.payload.activity;
  assert.equal(activity.activityType, 'v2-command');
  assert.equal(activity.protocol, 'ITERA_V2');
  assert.equal(activity.marker, 'ITERA_V2_COMMAND');
  assert.equal(activity.rawText, rawText);
  assert.equal(activity.rawHash, sha256(Buffer.from(rawText)));
  assert.equal(activity.providerId, 'chatgpt');
  assert.equal(activity.sessionKey, 'chat-1');
  assert.equal(activity.workspaceId, 'itera-core');
  assert.equal(activity.sessionScopeKey.length, 16);
  const timelineStages = activity.timeline.map((item) => item.stage);
  assert.equal(timelineStages[0], 'ingested');
  assert.equal(timelineStages.at(-1), 'execution.done');
  assert.equal(timelineStages.slice(1, -1).every((stage) => stage === 'execution.running'), true);

  const savedEvents = runtime.events.filter((event) => event.type === 'activity.v2.record.saved');
  assertMonotonicExecutionStatuses(savedEvents.map((event) => event.payload.activity.executionStatus));
  assert.equal(savedEvents[0].payload.activity.rawText, rawText);
  const savedDeliveryId = savedEvents.at(-1).payload.deliveryId;
  const savedJoin = await runtime.store.getDeliveryPayload('itera-core', savedDeliveryId);
  assert.match(savedJoin.payload.text, /001-example/);
});


test('v2 command ingest returns the existing processed activity for duplicate raw command', async () => {
  const runtime = makeRuntime();
  const rawText = [
    'ITERA_V2_COMMAND',
    '{',
    '  "id": "001-example",',
    '  "kind": "smoke",',
    '  "action": "noop"',
    '}',
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const body = {
    id: '001-example',
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  };

  const first = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', body));
  const second = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', body));

  assert.equal(first.response.statusCode, 201);
  assert.equal(first.payload.duplicate, false);
  assert.equal(first.payload.executionStatus, 'done');
  assert.equal(first.payload.deliveryStatus, 'pending');
  assert.equal(second.response.statusCode, 200);
  assert.equal(second.payload.duplicate, true);
  assert.equal(second.payload.activityId, first.payload.activityId);
  assert.equal(second.payload.commandId, first.payload.commandId);
  assert.equal(second.payload.activity.rawHash, first.payload.activity.rawHash);
  assert.equal(second.payload.executionStatus, 'done');
  assert.equal(second.payload.deliveryStatus, 'pending');
  assert.equal(second.payload.processing.processedCount, 0);
  const timelineStages = second.payload.activity.timeline.map((item) => item.stage);
  assert.equal(timelineStages[0], 'ingested');
  assert.equal(timelineStages.at(-1), 'execution.done');
  assert.equal(timelineStages.slice(1, -1).every((stage) => stage === 'execution.running'), true);
});


test('v2 command ingest ignores the same browser DOM source after SPA navigation binds it to another project', async () => {
  const runtime = makeRuntime();
  const rawText = [
    'ITERA_V2_COMMAND',
    '{',
    '  "id": "spa-source-command",',
    '  "kind": "smoke",',
    '  "action": "noop"',
    '}',
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const source = {
    pageInstanceId: 'page-instance-1',
    messageId: 'conversation-turn-142',
    messageIndex: 0,
    codeIndex: 0,
    blockIndex: 0,
    tabId: 552952872
  };

  const original = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    source
  }));
  const leaked = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-2',
    source
  }));

  assert.equal(original.response.statusCode, 201);
  assert.equal(original.payload.workspaceId, 'itera-core');
  assert.equal(leaked.response.statusCode, 200);
  assert.equal(leaked.payload.workspaceId, 'gta-7');
  assert.equal(leaked.payload.ignored, true);
  assert.equal(leaked.payload.reason, 'assistant-code-block-already-claimed');
  assert.equal(leaked.payload.activity, null);
  assert.equal(leaked.payload.processing.processedCount, 0);
  assert.equal((await runtime.store.listRecords('gta-7', 'activity')).length, 0);
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).length, 1);
});

test('v2 command inspect returns current activity with append-only audit events', async () => {
  const runtime = makeRuntime();
  const rawText = [
    'ITERA_V2_COMMAND',
    '{',
    '  "id": "001-example",',
    '  "kind": "smoke",',
    '  "action": "noop"',
    '}',
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    id: '001-example',
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  const inspect = await json(runtime, makeRequest('GET', '/api/v2/commands/001-example/inspect?providerId=chatgpt&sessionKey=chat-1'));

  assert.equal(inspect.response.statusCode, 200);
  assert.equal(inspect.payload.ok, true);
  assert.equal(inspect.payload.commandId, '001-example');
  assert.equal(inspect.payload.activity.executionStatus, 'done');
  assert.equal(inspect.payload.activity.deliveryStatus, 'pending');
  assert.match(inspect.payload.delivery.text, /001-example/);
  const eventTypes = inspect.payload.events.map((event) => event.type);
  assert.equal(eventTypes[0], 'activity.v2.record.saved');
  assert.equal(eventTypes[1], 'activity.v2.command.ingested');
  assert.equal(eventTypes.filter((type) => type === 'activity.v2.command.running').length, 1);
  assert.equal(eventTypes.filter((type) => type === 'activity.v2.command.done').length, 1);
  // The final workspaceChange bookkeeping save lands after command.done, so the
  // lifecycle event is the last non-save event rather than the last event.
  assert.equal(
    eventTypes.filter((type) => type !== 'activity.v2.record.saved').at(-1),
    'activity.v2.command.done'
  );
  assert.ok(
    eventTypes.indexOf('activity.v2.command.running') < eventTypes.indexOf('activity.v2.command.done')
  );
  assert.equal(eventTypes.slice(2).every((type) => [
    'activity.v2.record.saved',
    'activity.v2.command.running',
    'activity.v2.command.done'
  ].includes(type)), true);

  assertMonotonicExecutionStatuses(
    inspect.payload.events
      .filter((event) => event.type === 'activity.v2.record.saved')
      .map((event) => event.payload.activity.executionStatus)
  );
});

test('v2 generic inspect resolves the same audit trail by command, activity, and delivery ids', async () => {
  const runtime = makeRuntime();
  const rawText = [
    'ITERA_V2_COMMAND',
    '{',
    '  "id": "001-example",',
    '  "kind": "smoke",',
    '  "action": "noop"',
    '}',
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  const ingest = await json(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
    id: '001-example',
    rawText,
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  const commandInspect = await json(runtime, makeRequest('GET', '/api/v2/inspect?providerId=chatgpt&sessionKey=chat-1&commandId=001-example'));
  const activityInspect = await json(runtime, makeRequest('GET', `/api/v2/inspect?providerId=chatgpt&sessionKey=chat-1&activityId=${encodeURIComponent(ingest.payload.activityId)}`));
  const deliveryInspect = await json(runtime, makeRequest('GET', `/api/v2/inspect?providerId=chatgpt&sessionKey=chat-1&deliveryId=${encodeURIComponent(ingest.payload.delivery.deliveryId)}`));

  assert.equal(commandInspect.response.statusCode, 200);
  assert.equal(activityInspect.response.statusCode, 200);
  assert.equal(deliveryInspect.response.statusCode, 200);
  assert.equal(commandInspect.payload.activityId, ingest.payload.activityId);
  assert.equal(activityInspect.payload.activityId, ingest.payload.activityId);
  assert.equal(deliveryInspect.payload.activityId, ingest.payload.activityId);
  assert.deepEqual(commandInspect.payload.events.map((event) => event.type), activityInspect.payload.events.map((event) => event.type));
  assert.deepEqual(commandInspect.payload.events.map((event) => event.type), deliveryInspect.payload.events.map((event) => event.type));
});

test('v2 command ingest rejects text without top-level assistant code-block provenance', async () => {
  const runtime = makeRuntime();
  const response = new MockResponse();
  const commandStart = ['ITERA', 'V2', 'COMMAND'].join('_');
  const commandEnd = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const rawText = [
    commandStart,
    JSON.stringify({ id: 'quoted-command', kind: 'smoke', action: 'noop' }),
    commandEnd
  ].join('\n');

  await assert.rejects(
    () => handleRequest(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      rawText,
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      source: {
        type: 'sidepanel-user-message',
        role: 'user',
        messageId: 'user-note-with-quoted-command',
        messageIndex: 4,
        codeIndex: 0,
        blockIndex: 0
      }
    }), response),
    (error) => {
      assert.equal(error.code, 'V2_COMMAND_PROVENANCE_REQUIRED');
      assert.equal(error.status, 400);
      return true;
    }
  );

  assert.deepEqual(await runtime.store.listRecords('itera-core', 'activity'), []);
  assert.equal(runtime.events.length, 0);
});

test('v2 command ingest rejects unbound source sessions', async () => {
  const runtime = makeRuntime();
  const response = new MockResponse();

  await assert.rejects(
    () => handleRequest(runtime, makeRequest('POST', '/api/v2/commands/ingest', {
      rawText: 'ITERA_V2_COMMAND\n{}\nEND_ITERA_V2_COMMAND',
      providerId: 'chatgpt',
      sessionKey: 'missing-chat'
    }), response),
    (error) => {
      assert.equal(error.code, 'SOURCE_SESSION_UNBOUND');
      assert.equal(error.status, 403);
      return true;
    }
  );
});