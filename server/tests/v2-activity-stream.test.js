'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { WebSocket } = require('ws');
const { attachActivityStreamConnection } = require('../src/server');

const TEST_SCOPE_KEY = crypto.createHash('sha256').update('chatgpt\nchat-1').digest('hex').slice(0, 16);

class FakeWebSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.sent = [];
  }

  send(text) {
    this.sent.push(JSON.parse(text));
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

function makeRuntime() {
  const store = new EventEmitter();
  let activityRecords = [
    {
      id: 'activity:scope:v2-command:001',
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: TEST_SCOPE_KEY,
      commandId: '001',
      status: 'queued'
    }
  ];

  store.eventsAfter = async () => ({
    lastEventId: 1,
    events: [
      { id: 1, type: 'activity.v2.command.ingested', payload: { workspaceId: 'itera-core' } },
      { id: 2, type: 'records.activity.patch', payload: { workspaceId: 'itera-core' } }
    ]
  });

  store.listRecords = async (_workspaceId, kind) => (kind === 'activity' ? activityRecords : []);

  store.listRecordsPage = async (_workspaceId, kind, options = {}) => {
    const limit = Math.max(1, Number(options.limit || 40) || 40);
    const items = kind === 'activity'
      ? activityRecords.filter((record) => !options.sessionScopeKey || record.sessionScopeKey === options.sessionScopeKey)
      : [];
    const pageItems = items.slice(0, limit);
    return {
      items: pageItems,
      total: items.length,
      count: pageItems.length,
      limit,
      hasMore: items.length > pageItems.length,
      nextBefore: null
    };
  };

  store.replaceActivityRecords = (records) => {
    activityRecords = records;
  };

  return { store };
}

test('v2 activity stream sends a bounded snapshot and item-only scoped updates', async () => {
  const runtime = makeRuntime();
  const ws = new FakeWebSocket();
  const route = {
    workspaceId: 'itera-core',
    session: { providerId: 'chatgpt', sessionKey: 'chat-1' }
  };

  await attachActivityStreamConnection(runtime, ws, route);

  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'activity.snapshot');
  assert.equal(ws.sent[0].workspaceId, 'itera-core');
  assert.equal(ws.sent[0].activityRecordCount, 1);
  assert.equal(ws.sent[0].pageCount, 1);
  assert.equal(ws.sent[0].limit, 40);
  assert.equal(ws.sent[0].hasMore, false);
  assert.equal(ws.sent[0].nextCursor, null);
  assert.equal(ws.sent[0].events.length, 1);
  assert.equal(ws.sent[0].events[0].type, 'activity.v2.command.ingested');

  runtime.store.replaceActivityRecords([
    {
      id: 'activity:scope:v2-command:001',
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: TEST_SCOPE_KEY,
      commandId: '001',
      status: 'running'
    }
  ]);

  runtime.store.emit('event', {
    id: 3,
    type: 'activity.v2.record.saved',
    at: '2026-07-12T12:00:00.000Z',
    payload: {
      workspaceId: 'itera-core',
      activityId: 'activity:scope:v2-command:001',
      activity: {
        id: 'activity:scope:v2-command:001',
        activityType: 'v2-command',
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        sessionScopeKey: TEST_SCOPE_KEY,
        commandId: '001',
        status: 'running'
      }
    }
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[1].type, 'activity.updated');
  assert.equal(ws.sent[1].workspaceId, 'itera-core');
  assert.equal(ws.sent[1].item.status, 'running');
  assert.equal(ws.sent[1].event.type, 'activity.v2.record.saved');
  assert.equal(Object.hasOwn(ws.sent[1], 'activityRecords'), false);
  assert.equal(Object.hasOwn(ws.sent[1], 'activityRecordCount'), false);

  runtime.store.emit('event', {
    id: 4,
    type: 'activity.v2.record.saved',
    payload: {
      workspaceId: 'other-workspace',
      activityId: 'activity:scope:v2-command:001',
      activity: {
        id: 'activity:scope:v2-command:001',
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        sessionScopeKey: TEST_SCOPE_KEY,
        status: 'done'
      }
    }
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.sent.length, 2);

  ws.close();

  runtime.store.emit('event', {
    id: 5,
    type: 'activity.v2.record.saved',
    payload: {
      workspaceId: 'itera-core',
      activityId: 'activity:scope:v2-command:001',
      activity: {
        id: 'activity:scope:v2-command:001',
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        sessionScopeKey: TEST_SCOPE_KEY,
        status: 'done'
      }
    }
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.sent.length, 2);
});

test('v2 activity stream replays a completed update emitted while the initial snapshot is loading', async () => {
  const runtime = makeRuntime();
  const ws = new FakeWebSocket();
  const route = {
    workspaceId: 'itera-core',
    session: { providerId: 'chatgpt', sessionKey: 'chat-1' }
  };

  let releaseSnapshot;
  let markSnapshotStarted;
  const snapshotStarted = new Promise((resolve) => {
    markSnapshotStarted = resolve;
  });
  const snapshotGate = new Promise((resolve) => {
    releaseSnapshot = resolve;
  });

  runtime.store.listRecordsPage = async () => {
    markSnapshotStarted();
    await snapshotGate;
    return {
      items: [{
        id: 'activity:scope:v2-command:context-race',
        activityType: 'v2-command',
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        sessionScopeKey: TEST_SCOPE_KEY,
        commandId: 'context-race',
        executionStatus: 'running',
        deliveryStatus: 'pending',
        status: 'running',
        updatedAtMs: 10
      }],
      total: 1,
      count: 1,
      limit: 40,
      hasMore: false,
      nextBefore: null
    };
  };

  const attaching = attachActivityStreamConnection(runtime, ws, route);
  await snapshotStarted;

  runtime.store.emit('event', {
    id: 6,
    type: 'activity.v2.record.saved',
    at: '2026-07-13T01:00:00.000Z',
    payload: {
      workspaceId: 'itera-core',
      activityId: 'activity:scope:v2-command:context-race',
      activity: {
        id: 'activity:scope:v2-command:context-race',
        activityType: 'v2-command',
        providerId: 'chatgpt',
        sessionKey: 'chat-1',
        sessionScopeKey: TEST_SCOPE_KEY,
        commandId: 'context-race',
        executionStatus: 'done',
        deliveryStatus: 'confirmed',
        status: 'done',
        updatedAtMs: 20
      }
    }
  });

  releaseSnapshot();
  await attaching;

  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[0].type, 'activity.snapshot');
  assert.equal(ws.sent[0].activityRecords[0].executionStatus, 'running');
  assert.equal(ws.sent[1].type, 'activity.updated');
  assert.equal(ws.sent[1].item.executionStatus, 'done');
  assert.equal(ws.sent[1].item.deliveryStatus, 'confirmed');

  ws.close();
});