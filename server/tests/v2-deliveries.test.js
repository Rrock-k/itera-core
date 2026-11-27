'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { handleRequest } = require('../src/server');
const {
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryPayload,
  deliveryRecord,
  deliveryWithStatus
} = require('../src/delivery-storage');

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
  const request = new Readable({
    read() {
      if (body === undefined) this.push(null);
      else {
        this.push(JSON.stringify(body));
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

function makeActivity(scopeKey, commandId, reportText, updatedAtMs, sessionKey = 'chat-1', options = {}) {
  const at = new Date(updatedAtMs).toISOString();
  const activityId = options.recordId || `activity:${scopeKey}:${options.activityType || 'v2-command'}:${commandId}`;
  const deliveryId = deliveryIdForActivity(activityId);
  const body = deliveryBodyRecord(reportText, {
    workspaceId: 'itera-core',
    position: updatedAtMs,
    createdAt: at,
    updatedAt: at
  });
  const activity = {
    id: activityId,
    activityId: options.activityId || `v2-command:${commandId}`,
    activityType: options.activityType || 'v2-command',
    providerId: 'chatgpt',
    sessionKey,
    sessionScopeKey: scopeKey,
    ...(options.commandId === null ? {} : { commandId: options.commandId || commandId }),
    executionStatus: options.executionStatus || 'done',
    status: options.status || 'done',
    deliveryId,
    ...(options.threadStatus ? { threadStatus: options.threadStatus } : {}),
    ...(options.unread !== undefined ? { unread: options.unread } : {}),
    ...(options.source ? { source: options.source } : {}),
    createdAt: at,
    createdAtMs: updatedAtMs,
    updatedAt: at,
    updatedAtMs
  };
  const delivery = deliveryRecord({
    id: deliveryId,
    activityId: activity.id,
    workspaceId: 'itera-core',
    sessionScopeKey: scopeKey,
    status: options.initialDeliveryStatus || 'pending',
    bodyId: body.id,
    files: options.files || [],
    confirmNeedles: options.confirmNeedles || ['ITERA_V2_REPORT'],
    deployPlan: options.deployPlan || null,
    attempt: options.attempt || 0,
    claimedBy: null,
    claimUntilMs: null,
    retryAtMs: null,
    retryCode: null,
    code: null,
    error: null,
    activityType: activity.activityType,
    priority: options.priority || 0,
    position: updatedAtMs,
    createdAt: at,
    updatedAt: at
  });
  return { activity, body, delivery };
}

function testRunnerClient() {
  function cleanPath(value = '') {
    let result = String(value || '');
    while (result.startsWith('/')) result = result.slice(1);
    return result;
  }

  function absolutePath(workspace = {}, relativePath = '') {
    return path.resolve(String(workspace.root || process.cwd()), cleanPath(relativePath));
  }

  return {
    async fileStat(workspace, relativePath) {
      const filePath = absolutePath(workspace, relativePath);
      if (!fs.existsSync(filePath)) {
        return { path: cleanPath(relativePath), exists: false, type: null, bytes: 0, hash: null };
      }
      const stat = fs.statSync(filePath);
      return {
        path: cleanPath(relativePath),
        exists: true,
        type: stat.isDirectory() ? 'dir' : 'file',
        bytes: stat.isFile() ? stat.size : 0,
        hash: null
      };
    },
    async fileRead(workspace, relativePath) {
      const filePath = absolutePath(workspace, relativePath);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return { path: cleanPath(relativePath), exists: false, content: '', bytes: 0, hash: null };
      }
      const content = fs.readFileSync(filePath, 'utf8');
      return {
        path: cleanPath(relativePath),
        exists: true,
        content: content,
        bytes: Buffer.byteLength(content, 'utf8'),
        hash: null
      };
    },
    async fileList(workspace) {
      const entries = [];
      const skillsRoot = absolutePath(workspace, 'skills');
      if (fs.existsSync(skillsRoot)) {
        for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const relativePath = 'skills/' + entry.name + '/SKILL.md';
          if (fs.existsSync(absolutePath(workspace, relativePath))) {
            entries.push({ path: relativePath, type: 'file' });
          }
        }
      }
      return { entries: entries, unavailable: false, truncated: false };
    }
  };
}

function makeRuntime() {
  const bindings = new Map([
    ['chatgpt:chat-1', { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core', auto: true }],
    ['chatgpt:chat-2', { providerId: 'chatgpt', sessionKey: 'chat-2', workspaceId: 'itera-core', auto: true }]
  ]);
  const records = new Map();
  const threadMessages = new Map();
  const events = [];
  const promptDeliveries = [];
  const scopeKey = sessionScopeKey('chatgpt', 'chat-1');
  const secondScopeKey = sessionScopeKey('chatgpt', 'chat-2');

  const seededFixtures = [
    makeActivity(scopeKey, '001', 'ITERA_V2_REPORT\none\nEND_ITERA_V2_REPORT', 10),
    makeActivity(scopeKey, '002', 'ITERA_V2_REPORT\ntwo\nEND_ITERA_V2_REPORT', 20),
    makeActivity(
      secondScopeKey,
      '101',
      'ITERA_V2_REPORT\nsecond-session\nEND_ITERA_V2_REPORT',
      15,
      'chat-2'
    )
  ];
  records.set('itera-core:activity', [
    ...seededFixtures.map((fixture) => fixture.activity),
    {
      id: `activity:${scopeKey}:v2-command:003`,
      activityId: 'v2-command:003',
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: scopeKey,
      commandId: '003',
      executionStatus: 'running',
      status: 'running',
      createdAt: new Date(30).toISOString(),
      createdAtMs: 30,
      updatedAt: new Date(30).toISOString(),
      updatedAtMs: 30
    }
  ]);
  records.set('itera-core:delivery', seededFixtures.map((fixture) => fixture.delivery));
  records.set('itera-core:delivery_body', Array.from(
    new Map(seededFixtures.map((fixture) => [fixture.body.id, fixture.body])).values()
  ));

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    registry: { listPublic: () => [] },
    workspaceRegistry: {
      get: (workspaceId) => ({ id: workspaceId, workspaceId, root: process.cwd(), runner: { mode: 'container' } }),
      listPublic: () => [{ id: 'itera-core' }]
    },
    runnerClient: testRunnerClient(),
    sessionBindings: {
      list: () => Array.from(bindings.values()),
      resolve: ({ provider, providerId, sessionKey }) => bindings.get(`${provider || providerId}:${sessionKey}`) || null,
      async setAuto({ provider, providerId, sessionKey, auto }) {
        const key = `${provider || providerId}:${sessionKey}`;
        const binding = bindings.get(key);
        const next = {
          ...binding,
          auto: auto === true,
          updatedAt: new Date().toISOString()
        };
        bindings.set(key, next);
        return next;
      }
    },
    store: {
      async listRecords(workspaceId, kind) {
        return records.get(`${workspaceId}:${kind}`) || [];
      },
      async getRecord(workspaceId, kind, id) {
        return (records.get(`${workspaceId}:${kind}`) || [])
          .find((record) => record.id === id) || null;
      },
      async saveActivityWithDelivery(workspaceId, rawActivity = {}, rawDelivery = {}, body = {}) {
        const activityKey = `${workspaceId}:activity`;
        const activities = records.get(activityKey) || [];
        const existingActivity = activities.find((record) => record.id === rawActivity.id) || null;
        const activity = {
          ...(existingActivity || {}),
          ...rawActivity,
          workspaceId,
          kind: 'activity',
          deliveryId: rawDelivery.id,
          position: existingActivity?.position ?? Number(rawActivity.position || 0),
          createdAt: rawActivity.createdAt || existingActivity?.createdAt || new Date().toISOString(),
          updatedAt: rawActivity.updatedAt || new Date().toISOString()
        };
        records.set(activityKey, [
          ...activities.filter((record) => record.id !== activity.id),
          activity
        ]);

        const bodyKey = `${workspaceId}:delivery_body`;
        const bodies = records.get(bodyKey) || [];
        const existingBody = bodies.find((record) => record.id === body.id) || null;
        if (existingBody && (existingBody.hash !== body.hash || existingBody.text !== body.text)) {
          throw new Error('Immutable Delivery body changed.');
        }
        const storedBody = existingBody || { ...body, workspaceId, kind: 'delivery_body' };
        if (!existingBody) records.set(bodyKey, [...bodies, storedBody]);

        const deliveryKey = `${workspaceId}:delivery`;
        const deliveries = records.get(deliveryKey) || [];
        const existingDelivery = deliveries.find((record) => record.id === rawDelivery.id) || null;
        const delivery = deliveryRecord({
          ...(existingDelivery || {}),
          ...rawDelivery,
          workspaceId,
          activityId: activity.id,
          bodyId: storedBody.id,
          position: existingDelivery?.position ?? Number(rawDelivery.position || activity.position || 0),
          createdAt: rawDelivery.createdAt || existingDelivery?.createdAt || activity.createdAt,
          updatedAt: rawDelivery.updatedAt || activity.updatedAt
        });
        records.set(deliveryKey, [
          ...deliveries.filter((record) => record.id !== delivery.id),
          delivery
        ]);
        return { activity, delivery, body: storedBody };
      },
      async getDelivery(workspaceId, deliveryId) {
        const record = (records.get(`${workspaceId}:delivery`) || [])
          .find((delivery) => delivery.id === deliveryId) || null;
        return record ? deliveryRecord(record) : null;
      },
      async getDeliveryByActivityId(workspaceId, activityId) {
        const record = (records.get(`${workspaceId}:delivery`) || [])
          .find((delivery) => delivery.activityId === activityId) || null;
        return record ? deliveryRecord(record) : null;
      },
      async getDeliveryPayload(workspaceId, deliveryId) {
        const delivery = await this.getDelivery(workspaceId, deliveryId);
        if (!delivery) return null;
        const body = await this.getRecord(workspaceId, 'delivery_body', delivery.bodyId);
        return { delivery, body, payload: deliveryPayload(delivery, body) };
      },
      async listDeliveriesByStatus(workspaceId, sessionScopeKey, statuses = []) {
        const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses]);
        return (records.get(`${workspaceId}:delivery`) || [])
          .filter((delivery) => (
            delivery.sessionScopeKey === sessionScopeKey &&
            (!wanted.size || wanted.has(delivery.status))
          ))
          .map((delivery) => deliveryRecord(delivery))
          .sort((left, right) => (
            Number(left.position || 0) - Number(right.position || 0) ||
            String(left.id).localeCompare(String(right.id))
          ));
      },
      async updateDelivery(workspaceId, deliveryId, expectedStatus, rawDelivery = {}) {
        const key = `${workspaceId}:delivery`;
        const deliveries = records.get(key) || [];
        const index = deliveries.findIndex((delivery) => delivery.id === deliveryId);
        if (index < 0 || (expectedStatus && deliveries[index].status !== expectedStatus)) return null;
        const current = deliveryRecord(deliveries[index]);
        const next = deliveryRecord({
          ...current,
          ...rawDelivery,
          id: current.id,
          workspaceId,
          activityId: current.activityId,
          bodyId: current.bodyId,
          position: current.position,
          createdAt: current.createdAt
        });
        deliveries[index] = next;
        records.set(key, deliveries);
        return next;
      },
      async recoverExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
        const key = `${workspaceId}:delivery`;
        const deliveries = records.get(key) || [];
        const recovered = [];
        const next = deliveries.map((rawDelivery) => {
          const delivery = deliveryRecord(rawDelivery);
          if (delivery.status !== 'sending' || Number(delivery.claimUntilMs || 0) > nowMs) return delivery;
          const pending = deliveryWithStatus(delivery, 'pending', {
            nowMs,
            retryCode: 'DELIVERY_CLAIM_EXPIRED'
          });
          recovered.push(pending);
          return pending;
        });
        records.set(key, next);
        return recovered;
      },
      async claimNextDelivery(workspaceId, sessionScopeKey, options = {}) {
        const key = `${workspaceId}:delivery`;
        const deliveries = records.get(key) || [];
        const nowMs = Number(options.nowMs || Date.now());
        const candidates = deliveries
          .map((delivery, index) => ({ delivery: deliveryRecord(delivery), index }))
          .filter(({ delivery }) => (
            delivery.sessionScopeKey === sessionScopeKey && (
              (delivery.status === 'pending' && (!delivery.retryAtMs || delivery.retryAtMs <= nowMs)) ||
              (delivery.status === 'blocked' && delivery.retryRequested === true)
            )
          ))
          .sort((left, right) => (
            Number(left.delivery.priority || 100) - Number(right.delivery.priority || 100) ||
            Number(left.delivery.position || 0) - Number(right.delivery.position || 0) ||
            String(left.delivery.id).localeCompare(String(right.delivery.id))
          ));
        const winner = candidates[0] || null;
        if (!winner) return null;
        const claimUntilMs = Number(options.claimUntilMs || 0) ||
          nowMs + Math.max(5000, Number(options.leaseMs || 30000));
        const claimed = deliveryWithStatus(winner.delivery, 'sending', {
          claimedBy: options.claimedBy || null,
          claimUntilMs,
          retryingBlocked: winner.delivery.status === 'blocked'
        });
        deliveries[winner.index] = claimed;
        records.set(key, deliveries);
        const body = await this.getRecord(workspaceId, 'delivery_body', claimed.bodyId);
        return { delivery: claimed, body, payload: deliveryPayload(claimed, body) };
      },
      async confirmCanonicalThreadDelivery(
        workspaceId,
        messageId,
        deliveryId,
        expectedStatus,
        rawDelivery = {},
        deliveredAt = null
      ) {
        const message = threadMessages.get(messageId);
        if (!message || !['queued', 'delivered', 'answered'].includes(message.state)) {
          const error = new Error('Thread message cannot be confirmed.');
          error.code = 'THREAD_MESSAGE_DELIVERY_CONFLICT';
          throw error;
        }
        const delivery = await this.updateDelivery(
          workspaceId,
          deliveryId,
          expectedStatus,
          rawDelivery
        );
        if (!delivery) {
          const error = new Error('Thread Delivery status changed.');
          error.code = 'THREAD_DELIVERY_STATUS_CONFLICT';
          throw error;
        }
        const at = deliveredAt || new Date().toISOString();
        const nextMessage = message.state === 'queued'
          ? { ...message, state: 'delivered', deliveredAt: at, updatedAt: at }
          : message;
        threadMessages.set(messageId, nextMessage);
        return { delivery, message: nextMessage };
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
      async getThreadActivityRecord(workspaceId, threadId, messageId) {
        return (records.get(`${workspaceId}:activity`) || []).find((record) => (
          record.activityType === 'thread-message' &&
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
          .sort((left, right) => Number(left.updatedAtMs || 0) - Number(right.updatedAtMs || 0))
          .slice(0, limit);
      },
      async listProjectIdleReminderIds(workspaceId, sessionScopeKey) {
        return (records.get(`${workspaceId}:activity`) || [])
          .filter((record) => (
            record.sessionScopeKey === sessionScopeKey &&
            record.activityType === 'project-idle-reminder'
          ))
          .map((record) => record.id);
      },
      async listUnfinishedV2CommandRecords(workspaceId) {
        return (records.get(`${workspaceId}:activity`) || [])
          .filter((record) => (
            record.activityType === 'v2-command' &&
            ['queued', 'running'].includes(record.executionStatus)
          ))
          .sort((left, right) => Number(left.updatedAtMs || 0) - Number(right.updatedAtMs || 0));
      },
      async activityClaimSummary(workspaceId, sessionScopeKey) {
        const workspaceActivities = records.get(`${workspaceId}:activity`) || [];
        const activities = workspaceActivities.filter((record) => (
          record.sessionScopeKey === sessionScopeKey
        ));
        const latestActivityMs = activities
          .filter((record) => record.activityType !== 'project-idle-reminder')
          .reduce((latest, record) => Math.max(
            latest,
            Number(record.updatedAtMs || 0) || Date.parse(String(record.updatedAt || '')) || 0
          ), 0);
        const activeExecutionCount = workspaceActivities.filter((record) => (
          record.activityType === 'v2-command' &&
          ['queued', 'running'].includes(String(record.executionStatus || ''))
        )).length;
        const activeCommands = workspaceActivities
          .filter((record) => (
            record.activityType === 'v2-command' &&
            ['queued', 'running'].includes(String(record.executionStatus || ''))
          ))
          .sort((left, right) => Number(left.updatedAtMs || 0) - Number(right.updatedAtMs || 0))
          .map((record) => ({ id: record.commandId, status: record.executionStatus }));
        const previousClaims = (records.get(`${workspaceId}:delivery`) || []).filter((delivery) => (
          delivery.sessionScopeKey === sessionScopeKey &&
          ['sending', 'sent', 'confirmed', 'failed'].includes(String(delivery.status || ''))
        )).length;
        const lastProcessed = activities
          .filter((record) => (
            record.activityType === 'v2-command' &&
            ['done', 'failed'].includes(String(record.executionStatus || ''))
          ))
          .sort((left, right) => (
            Number(right.updatedAtMs || 0) - Number(left.updatedAtMs || 0)
          ))[0] || null;
        return {
          latestActivityMs,
          activeExecutionCount,
          activeCommands,
          previousClaims,
          lastProcessedCommand: lastProcessed
            ? { id: lastProcessed.commandId, status: lastProcessed.executionStatus }
            : null
        };
      },
      async upsertRecord(workspaceId, kind, record) {
        const key = `${workspaceId}:${kind}`;
        const items = records.get(key) || [];
        const existing = items.find((item) => item.id === record.id) || null;
        const saved = existing ? { ...existing, ...record } : record;
        records.set(key, [...items.filter((item) => item.id !== record.id), saved]);
        return saved;
      },
      async patchRecords(workspaceId, kind, patch = {}) {
        const key = `${workspaceId}:${kind}`;
        const existing = records.get(key) || [];
        const removeIds = new Set(Array.isArray(patch.removeIds) ? patch.removeIds : []);
        const next = existing.filter((item) => !removeIds.has(item.id));
        for (const item of Array.isArray(patch.upsert) ? patch.upsert : []) {
          const index = next.findIndex((record) => record.id === item.id);
          if (index >= 0) next[index] = { ...next[index], ...item };
          else next.push(item);
        }
        records.set(key, next);
        return next;
      },
      async insertRecordIfAbsent(workspaceId, kind, item = {}) {
        const bucketKey = `${workspaceId}:${kind}`;
        const existing = records.get(bucketKey) || [];
        const winner = existing.find((record) => record.id === item.id) || null;
        if (winner) return { inserted: false, record: winner };
        const record = { ...item };
        records.set(bucketKey, [...existing, record]);
        return { inserted: true, record };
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
      threadMessages,
      async getThreadMessage(_workspaceId, messageId) {
        return threadMessages.get(messageId) || null;
      },
      async latestPromptDeliveryDetail() {
        return null;
      },
      async latestPromptContractVersion() {
        return null;
      },
      async recordPromptDelivery(entry) {
        promptDeliveries.push(entry);
        return entry;
      },
      async emit(type, payload) {
        const event = { id: `evt-${events.length + 1}`, type, payload };
        events.push(event);
        return event;
      },
      events,
      promptDeliveries
    },
    engine: {}
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

async function saveDeliveryFixtures(runtime, fixtures = []) {
  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: fixtures.map((fixture) => fixture.activity)
  });
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: fixtures.map((fixture) => fixture.delivery)
  });
  await runtime.store.patchRecords('itera-core', 'delivery_body', {
    upsert: Array.from(new Map(fixtures.map((fixture) => [fixture.body.id, fixture.body])).values())
  });
}

async function heartbeat(runtime, controllerId, identity = {}) {
  return json(runtime, makeRequest('POST', '/api/v2/controllers/heartbeat', {
    providerId: identity.providerId || 'chatgpt',
    sessionKey: identity.sessionKey || 'chat-1',
    controllerId,
    tabId: identity.tabId || 1,
    ttlMs: 60_000,
    ...(typeof identity.generating === 'boolean' ? { generating: identity.generating } : {})
  }));
}

async function removeActivityFixtures(runtime, predicate = () => true) {
  const workspaceId = 'itera-core';
  const activities = await runtime.store.listRecords(workspaceId, 'activity');
  const removedActivities = activities.filter(predicate);
  const activityIds = new Set(removedActivities.map((record) => record.id));
  const deliveryIds = new Set(removedActivities.map((record) => record.deliveryId).filter(Boolean));
  const deliveries = await runtime.store.listRecords(workspaceId, 'delivery');
  const removedDeliveries = deliveries.filter((delivery) => (
    activityIds.has(delivery.activityId) || deliveryIds.has(delivery.id)
  ));

  await runtime.store.patchRecords(workspaceId, 'activity', {
    removeIds: [...activityIds]
  });
  await runtime.store.patchRecords(workspaceId, 'delivery', {
    removeIds: removedDeliveries.map((delivery) => delivery.id)
  });

  const liveDeliveries = await runtime.store.listRecords(workspaceId, 'delivery');
  const liveBodyIds = new Set(liveDeliveries.map((delivery) => delivery.bodyId));
  await runtime.store.patchRecords(workspaceId, 'delivery_body', {
    removeIds: removedDeliveries
      .map((delivery) => delivery.bodyId)
      .filter((bodyId) => bodyId && !liveBodyIds.has(bodyId))
  });

  return removedActivities;
}

test('Gate reuses fresh unchanged controller presence without another store write', async () => {
  const runtime = makeRuntime();
  const patchRecords = runtime.store.patchRecords.bind(runtime.store);
  let presenceWriteCount = 0;
  runtime.store.patchRecords = async (workspaceId, kind, patch) => {
    if (kind === 'controller_presence') presenceWriteCount += 1;
    return patchRecords(workspaceId, kind, patch);
  };

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1', tabId: 1 };
  const first = await heartbeat(runtime, 'dedupe-controller', { ...identity, generating: false });
  const repeated = await heartbeat(runtime, 'dedupe-controller', { ...identity, generating: false });

  assert.equal(first.response.statusCode, 200);
  assert.equal(repeated.response.statusCode, 200);
  assert.equal(presenceWriteCount, 1);
  assert.equal(repeated.payload.controller.updatedAtMs, first.payload.controller.updatedAtMs);
  assert.equal(repeated.payload.controller.generating, false);

  const changed = await heartbeat(runtime, 'dedupe-controller', { ...identity, generating: true });
  assert.equal(changed.response.statusCode, 200);
  assert.equal(changed.payload.controller.generating, true);
  assert.equal(presenceWriteCount, 2);
});

test('Gate keeps an upload-limited delivery blocked until explicit retry succeeds', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'blocked-controller', identity);
  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'blocked-controller',
    leaseMs: 30_000
  }));
  assert.equal(claimed.payload.claimed, true);

  const activityId = claimed.payload.activity.id;
  const deliveryId = claimed.payload.delivery.deliveryId;
  const blocker = 'Unable to upload image.png. Max 0 uploads at a time';
  const blocked = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'blocked',
      error: blocker,
      code: 'DELIVERY_UPLOAD_LIMIT_BLOCKED'
    }
  ));

  assert.equal(blocked.response.statusCode, 200);
  assert.equal(blocked.payload.activity.id, activityId);
  assert.equal(blocked.payload.delivery.status, 'blocked');
  assert.equal(blocked.payload.delivery.error, blocker);
  assert.equal(blocked.payload.delivery.code, 'DELIVERY_UPLOAD_LIMIT_BLOCKED');
  assert.equal((await runtime.store.getDelivery('itera-core', blocked.payload.delivery.deliveryId)).retryRequested, false);

  const pendingWhileBlocked = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', identity));
  assert.equal(pendingWhileBlocked.payload.deliveryCount, 0);

  const automaticClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'blocked-controller',
    leaseMs: 30_000
  }));
  assert.equal(automaticClaim.payload.claimed, false);
  assert.equal(automaticClaim.payload.reason, 'delivery-blocked');

  const retry = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'manual-send-again' }
  ));
  assert.equal(retry.response.statusCode, 200);
  assert.equal(retry.payload.activity.id, activityId);
  assert.equal(retry.payload.delivery.deliveryId, deliveryId);
  assert.equal(retry.payload.delivery.status, 'blocked');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).retryRequested, true);
  assert.equal(retry.payload.delivery.error, blocker);

  const retryClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'blocked-controller',
    leaseMs: 30_000
  }));
  assert.equal(retryClaim.payload.claimed, true);
  assert.equal(retryClaim.payload.activity.id, activityId);
  assert.equal(retryClaim.payload.delivery.deliveryId, deliveryId);
  const retryClaimState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(retryClaimState.status, 'sending');
  assert.equal(retryClaimState.retryingBlocked, true);
  assert.equal(retryClaimState.error, blocker);

  const confirmed = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));
  assert.equal(confirmed.payload.activity.id, activityId);
  assert.equal(confirmed.payload.delivery.status, 'confirmed');
  assert.equal(confirmed.payload.delivery.error, null);
  assert.equal(confirmed.payload.delivery.code, null);
  const confirmedState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(confirmedState.retryRequested, false);
  assert.equal(confirmedState.retryingBlocked, false);

  const finalRecords = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(finalRecords.filter((record) => record.id === activityId).length, 1);
});

test('Gate retries transient attachment rejection after durable backoff and confirms the same delivery', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'retry-controller', identity);
  const firstClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'retry-controller',
    leaseMs: 30_000
  }));
  assert.equal(firstClaim.payload.claimed, true);
  assert.equal((await runtime.store.getDelivery('itera-core', firstClaim.payload.delivery.deliveryId)).attempt, 1);

  const activityId = firstClaim.payload.activity.id;
  const deliveryId = firstClaim.payload.delivery.deliveryId;
  const rejected = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'retry',
      error: 'Attachment was not accepted by the composer.',
      code: 'DELIVERY_ATTACHMENT_REJECTED'
    }
  ));
  assert.equal(rejected.response.statusCode, 200);
  assert.equal(rejected.payload.activity.id, activityId);
  assert.equal(rejected.payload.delivery.status, 'pending');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).attempt, 1);
  assert.equal(rejected.payload.delivery.retryCode, 'DELIVERY_ATTACHMENT_REJECTED');
  assert.ok(rejected.payload.delivery.retryAtMs > Date.now());

  const duringBackoff = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'retry-controller',
    leaseMs: 30_000
  }));
  assert.equal(duringBackoff.payload.claimed, false);
  assert.equal(duringBackoff.payload.reason, 'delivery-retry-backoff');
  assert.equal(duringBackoff.payload.retryAtMs, rejected.payload.delivery.retryAtMs);

  const retryState = await runtime.store.getDelivery('itera-core', deliveryId);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{ ...retryState, retryAtMs: Date.now() - 1 }]
  });
  const retryClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'retry-controller',
    leaseMs: 30_000
  }));
  assert.equal(retryClaim.payload.claimed, true);
  assert.equal(retryClaim.payload.activity.id, activityId);
  assert.equal(retryClaim.payload.delivery.deliveryId, deliveryId);
  const retryClaimState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(retryClaimState.status, 'sending');
  assert.equal(retryClaimState.attempt, 2);
  assert.equal(retryClaimState.retryAtMs, null);
  assert.equal(retryClaimState.retryCode, null);

  const confirmed = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));
  assert.equal(confirmed.payload.delivery.status, 'confirmed');

  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).status, 'confirmed');
});


test('Gate blocks exhausted attachment rejection and explicitly retries the same delivery', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'exhausted-controller', identity);
  let claim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'exhausted-controller',
    leaseMs: 30_000
  }));
  const activityId = claim.payload.activity.id;
  const deliveryId = claim.payload.delivery.deliveryId;

  for (let attempt = 1; attempt < 5; attempt += 1) {
    const retry = await json(runtime, makeRequest(
      'POST',
      `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
      {
        ...identity,
        status: 'retry',
        error: `Transient attachment rejection ${attempt}.`,
        code: 'DELIVERY_ATTACHMENT_REJECTED'
      }
    ));
    assert.equal(retry.payload.delivery.status, 'pending');
    assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).attempt, attempt);
    assert.equal(retry.payload.delivery.retryCode, 'DELIVERY_ATTACHMENT_REJECTED');

    const retryState = await runtime.store.getDelivery('itera-core', deliveryId);
    await runtime.store.patchRecords('itera-core', 'delivery', {
      upsert: [{ ...retryState, retryAtMs: Date.now() - 1 }]
    });
    claim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
      ...identity,
      claimedBy: 'exhausted-controller',
      leaseMs: 30_000
    }));
    assert.equal(claim.payload.claimed, true);
    assert.equal(claim.payload.activity.id, activityId);
    assert.equal(claim.payload.delivery.deliveryId, deliveryId);
    assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).attempt, attempt + 1);
  }

  const exhausted = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'retry',
      error: 'Attachment retry budget exhausted.',
      code: 'DELIVERY_ATTACHMENT_REJECTED'
    }
  ));
  assert.equal(exhausted.response.statusCode, 200);
  assert.equal(exhausted.payload.activity.id, activityId);
  assert.equal(exhausted.payload.delivery.deliveryId, deliveryId);
  assert.equal(exhausted.payload.delivery.status, 'blocked');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).attempt, 5);
  assert.equal(exhausted.payload.delivery.code, 'DELIVERY_ATTACHMENT_REJECTED');
  assert.equal(exhausted.payload.delivery.error, 'Attachment retry budget exhausted.');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).retryRequested, false);

  const automaticClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'exhausted-controller',
    leaseMs: 30_000
  }));
  assert.equal(automaticClaim.payload.claimed, false);
  assert.equal(automaticClaim.payload.reason, 'delivery-blocked');

  const resend = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'limits-restored' }
  ));
  assert.equal(resend.response.statusCode, 200);
  assert.equal(resend.payload.activity.id, activityId);
  assert.equal(resend.payload.delivery.deliveryId, deliveryId);
  assert.equal(resend.payload.delivery.status, 'blocked');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).retryRequested, true);

  const retryClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'exhausted-controller',
    leaseMs: 30_000
  }));
  assert.equal(retryClaim.payload.claimed, true);
  assert.equal(retryClaim.payload.activity.id, activityId);
  assert.equal(retryClaim.payload.delivery.deliveryId, deliveryId);
  const retryClaimState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(retryClaimState.status, 'sending');
  assert.equal(retryClaimState.retryingBlocked, true);

  const confirmed = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    {
      ...identity,
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));
  assert.equal(confirmed.payload.activity.id, activityId);
  assert.equal(confirmed.payload.delivery.deliveryId, deliveryId);
  assert.equal(confirmed.payload.delivery.status, 'confirmed');

  const finalRecords = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(finalRecords.filter((record) => record.id === activityId).length, 1);
  assert.equal(finalRecords.filter((record) => record.deliveryId === deliveryId).length, 1);
});

test('claim defers a delivery whose file hydration fails and keeps the queue moving', async () => {
  const runtime = makeRuntime();
  const records = await runtime.store.listRecords('itera-core', 'activity');
  const broken = records.find((record) => record.commandId === '001');
  const brokenDelivery = await runtime.store.getDeliveryByActivityId('itera-core', broken.id);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{
      ...brokenDelivery,
      files: [{
        fileName: 'itera-terminal-output-terminal-x.txt',
        encoding: 'terminal-output',
        executionId: 'terminal-x',
        mimeType: 'text/plain;charset=utf-8'
      }]
    }]
  });

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'controller-a', identity);
  const body = { ...identity, claimedBy: 'controller-a', leaseMs: 30_000 };

  const deferred = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', body));
  assert.equal(deferred.response.statusCode, 200);
  assert.equal(deferred.payload.claimed, false);
  assert.equal(deferred.payload.reason, 'delivery-deferred');
  assert.equal(deferred.payload.code, 'DELIVERY_FILE_HYDRATION_FAILED');
  assert.ok(deferred.payload.retryAtMs > Date.now());
  assert.ok(runtime.store.events.some((event) => event.type === 'activity.v2.delivery.deferred'));

  const parked = await runtime.store.getDelivery('itera-core', brokenDelivery.id);
  assert.equal(parked.status, 'pending');
  assert.equal(parked.retryCode, 'DELIVERY_FILE_HYDRATION_FAILED');
  assert.ok(parked.retryAtMs > Date.now());

  const next = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', body));
  assert.equal(next.payload.claimed, true);
  assert.equal(next.payload.activity.commandId, '002');
  assert.equal(next.payload.delivery.text, 'ITERA_V2_REPORT\ntwo\nEND_ITERA_V2_REPORT');
});

test('v2 manual resend requeues the same canonical delivery', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'resend-controller', identity);

  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'resend-controller',
    leaseMs: 30_000
  }));
  assert.equal(claimed.payload.claimed, true);
  const activityId = claimed.payload.activity.id;
  const deliveryId = claimed.payload.delivery.deliveryId;

  const confirmed = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    { ...identity, status: 'confirmed', submitted: true, sent: true, confirmed: true }
  ));
  assert.equal(confirmed.response.statusCode, 200);
  assert.equal(confirmed.payload.delivery.status, 'confirmed');

  const resend = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'manual-send-again' }
  ));
  assert.equal(resend.response.statusCode, 200);
  assert.equal(resend.payload.ok, true);
  assert.equal(resend.payload.reused, true);
  assert.equal(resend.payload.requeued, true);
  assert.equal(resend.payload.activity.id, activityId);
  assert.equal(resend.payload.delivery.deliveryId, deliveryId);

  const stored = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(stored.status, 'pending');
  const activities = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(activities.filter((record) => record.id === activityId).length, 1);
});

test('concurrent manual resends reuse the same canonical delivery', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'resend-controller', identity);

  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'resend-controller',
    leaseMs: 30_000
  }));
  const activityId = claimed.payload.activity.id;
  const deliveryId = claimed.payload.delivery.deliveryId;
  await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
    { ...identity, status: 'confirmed', confirmed: true }
  ));

  const results = await Promise.all(Array.from({ length: 6 }, () => json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'manual-send-again' }
  ))));

  assert.equal(results.every((result) => result.response.statusCode === 200), true);
  assert.equal(results.every((result) => result.payload.ok === true), true);
  assert.deepEqual(new Set(results.map((result) => result.payload.activity.id)), new Set([activityId]));
  assert.deepEqual(new Set(results.map((result) => result.payload.delivery.deliveryId)), new Set([deliveryId]));
  const deliveries = await runtime.store.listRecords('itera-core', 'delivery');
  assert.equal(deliveries.filter((delivery) => delivery.id === deliveryId).length, 1);
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).status, 'pending');
});

test('v2 manual resend requeues an expired canonical lease', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'expired-resend-controller', identity);

  const claimed = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'expired-resend-controller',
    leaseMs: 30_000
  }));
  assert.equal(claimed.payload.claimed, true);
  const activityId = claimed.payload.activity.id;
  const deliveryId = claimed.payload.delivery.deliveryId;
  const sending = await runtime.store.getDelivery('itera-core', deliveryId);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{ ...sending, claimUntilMs: Date.now() - 1 }]
  });

  const resend = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'manual-send-again' }
  ));
  assert.equal(resend.response.statusCode, 200);
  assert.equal(resend.payload.reused, true);
  assert.equal(resend.payload.requeued, true);
  assert.equal(resend.payload.activity.id, activityId);
  assert.equal(resend.payload.delivery.deliveryId, deliveryId);
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).status, 'pending');
});

test('v2 delivery claim recovers and reclaims an expired canonical lease', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await heartbeat(runtime, 'controller-a', identity);
  await heartbeat(runtime, 'controller-b', identity);

  const first = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a',
    leaseMs: 5000
  }));
  assert.equal(first.payload.claimed, true);
  const deliveryId = first.payload.delivery.deliveryId;
  const sending = await runtime.store.getDelivery('itera-core', deliveryId);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{ ...sending, claimUntilMs: Date.now() - 1 }]
  });

  const second = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-b',
    leaseMs: 5000
  }));
  assert.equal(second.response.statusCode, 200);
  assert.equal(second.payload.claimed, true);
  assert.equal(second.payload.delivery.deliveryId, deliveryId);
  const reclaimed = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(reclaimed.status, 'sending');
  assert.equal(reclaimed.claimedBy, 'controller-b');
  assert.equal(reclaimed.attempt, 2);
});

test('v2 delivery recovery returns another session lease to pending without cross-session claim', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const firstIdentity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const secondIdentity = { providerId: 'chatgpt', sessionKey: 'chat-2' };
  await heartbeat(runtime, 'controller-a', firstIdentity);
  await heartbeat(runtime, 'controller-b', secondIdentity);

  const first = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...firstIdentity,
    claimedBy: 'controller-a',
    leaseMs: 5000
  }));
  assert.equal(first.payload.claimed, true);
  const deliveryId = first.payload.delivery.deliveryId;
  const sending = await runtime.store.getDelivery('itera-core', deliveryId);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{ ...sending, claimUntilMs: Date.now() - 1 }]
  });

  const second = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...secondIdentity,
    claimedBy: 'controller-b',
    leaseMs: 5000
  }));
  assert.equal(second.response.statusCode, 200);
  assert.equal(second.payload.claimed, true);
  assert.notEqual(second.payload.delivery.deliveryId, deliveryId);
  const recovered = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(recovered.status, 'pending');
  assert.equal(recovered.claimedBy, null);
  assert.equal(recovered.retryCode, 'DELIVERY_CLAIM_EXPIRED');
});

test('Gate atomically claims Thread delivery, expands only its target skill, recovers an expired lease, and forbids generic resend', async (t) => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-thread-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillRoot = path.join(root, 'skills', 'thread-skill');
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot, 'SKILL.md'),
    '---\nname: thread-skill\ndescription: Thread delivery instructions\n---\n\n# Thread\n\nApply only to the addressed Thread message.\n',
    'utf8'
  );
  runtime.workspaceRegistry.get = (workspaceId) => ({ id: workspaceId, workspaceId, root });
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  const messageId = 'thread-message-http';
  runtime.workspaceRegistry.get = (workspaceId) => ({
    id: workspaceId,
    workspaceId,
    root,
    runner: { mode: 'container' }
  });
  const activityId = `activity:${scopeKey}:thread-message:${messageId}`;
  const deliveryId = deliveryIdForActivity(activityId);
  await removeActivityFixtures(runtime);
  const fixture = makeActivity(
    scopeKey,
    messageId,
    `ITERA_THREAD_MESSAGE_V1\nmessageId: ${messageId}\nEND_ITERA_THREAD_MESSAGE`,
    10,
    identity.sessionKey,
    {
      recordId: activityId,
      activityId: `thread-message:${messageId}`,
      activityType: 'thread-message',
      commandId: null,
      deliveryId,
      confirmNeedles: [messageId],
      threadStatus: 'queued',
      unread: false,
      source: { type: 'thread-message', threadId: 'thread-http', threadMessageId: messageId }
    }
  );
  await saveDeliveryFixtures(runtime, [fixture]);
  runtime.store.threadMessages.set(messageId, {
    id: messageId,
    threadId: 'thread-http',
    role: 'user',
    state: 'queued',
    text: '/thread-skill Answer this Thread.',
    createdAt: '2026-07-15T18:00:00.000Z',
    updatedAt: '2026-07-15T18:00:00.000Z'
  });

  await heartbeat(runtime, 'thread-controller-a', identity);
  const first = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'thread-controller-a',
    leaseMs: 5000
  }));
  assert.equal(first.payload.claimed, true);
  assert.equal(first.payload.activity.id, activityId);
  const firstState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(firstState.status, 'sending');
  assert.equal(firstState.attempt, 1);
  assert.equal(first.payload.projectReminder, null);
  assert.equal(runtime.store.threadMessages.get(messageId).state, 'queued');
  assert.match(first.payload.delivery.text, /ITERA_PROJECT_SKILLS_V1/);
  assert.match(first.payload.delivery.text, /skill: \/thread-skill/);
  assert.match(first.payload.delivery.text, /Apply only to the addressed Thread message\./);
  assert.match(first.payload.delivery.text, /END_ITERA_PROJECT_SKILLS\nEND_ITERA_THREAD_MESSAGE$/);

  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{ ...firstState, claimUntilMs: Date.now() - 1 }]
  });
  await heartbeat(runtime, 'thread-controller-b', identity);
  const second = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'thread-controller-b',
    leaseMs: 5000
  }));
  assert.equal(second.payload.claimed, true);
  assert.equal(second.payload.activity.id, activityId);
  assert.equal(second.payload.delivery.deliveryId, deliveryId);
  const secondState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(secondState.status, 'sending');
  assert.equal(secondState.attempt, 2);
  assert.equal(secondState.claimedBy, 'thread-controller-b');
  assert.equal(runtime.store.threadMessages.get(messageId).state, 'queued');
  assert.equal(runtime.store.events.some((event) => event.type === 'activity.v2.delivery.requeued'), false);

  await assert.rejects(
    () => json(runtime, makeRequest(
      'POST',
      `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
      { ...identity, reason: 'manual-send-again' }
    )),
    (error) => error?.code === 'THREAD_DELIVERY_RESEND_FORBIDDEN'
  );
  await assert.rejects(
    () => json(runtime, makeRequest(
      'POST',
      `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`,
      { ...identity, status: 'pending', reason: 'manual-send-again' }
    )),
    (error) => error?.code === 'THREAD_DELIVERY_REQUEUE_FORBIDDEN'
  );
});

test('unknown Thread skill blocks the same delivery until the canonical skill appears and explicit retry succeeds', async (t) => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-thread-late-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  runtime.workspaceRegistry.get = (workspaceId) => ({ id: workspaceId, workspaceId, root });

  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  runtime.workspaceRegistry.get = (workspaceId) => ({
    id: workspaceId,
    workspaceId,
    root,
    runner: { mode: 'container' }
  });
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  const messageId = 'thread-message-late-skill';
  const activityId = `activity:${scopeKey}:thread-message:${messageId}`;
  const deliveryId = deliveryIdForActivity(activityId);
  const envelope = `ITERA_THREAD_MESSAGE_V1\nmessageId: ${messageId}\nEND_ITERA_THREAD_MESSAGE`;
  await removeActivityFixtures(runtime);
  const fixture = makeActivity(scopeKey, messageId, envelope, 10, identity.sessionKey, {
    recordId: activityId,
    activityId: `thread-message:${messageId}`,
    activityType: 'thread-message',
    commandId: null,
    deliveryId,
    confirmNeedles: [messageId],
    threadStatus: 'queued',
    unread: false,
    source: { type: 'thread-message', threadId: 'thread-late-skill', threadMessageId: messageId }
  });
  await saveDeliveryFixtures(runtime, [fixture]);
  runtime.store.threadMessages.set(messageId, {
    id: messageId,
    threadId: 'thread-late-skill',
    role: 'user',
    state: 'queued',
    text: '/late-skill Answer after the skill exists.',
    createdAt: '2026-07-15T18:00:00.000Z',
    updatedAt: '2026-07-15T18:00:00.000Z'
  });

  await heartbeat(runtime, 'thread-late-controller', identity);
  const blocked = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'thread-late-controller',
    leaseMs: 5000
  }));
  assert.equal(blocked.payload.claimed, false);
  assert.equal(blocked.payload.reason, 'delivery-blocked');
  assert.equal(blocked.payload.code, 'PROJECT_SKILL_NOT_FOUND');
  assert.equal(blocked.payload.activity.id, activityId);
  assert.equal(blocked.payload.activity.deliveryId, deliveryId);
  assert.equal(blocked.payload.delivery, null);
  assert.equal(blocked.payload.activityId, activityId);
  assert.equal(blocked.payload.deliveryId, deliveryId);
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).status, 'blocked');
  assert.equal(runtime.store.threadMessages.get(messageId).state, 'queued');

  const skillRoot = path.join(root, 'skills', 'late-skill');
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot, 'SKILL.md'),
    '---\nname: late-skill\ndescription: Late Thread instructions\n---\n\n# Late Thread\n\nApply after explicit retry.\n',
    'utf8'
  );

  const retry = await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(deliveryId)}/resend`,
    { ...identity, reason: 'skill-created' }
  ));
  assert.equal(retry.response.statusCode, 200);
  assert.equal(retry.payload.activity.id, activityId);
  assert.equal(retry.payload.delivery.deliveryId, deliveryId);
  assert.equal(retry.payload.delivery.status, 'blocked');
  assert.equal((await runtime.store.getDelivery('itera-core', deliveryId)).retryRequested, true);

  const recovered = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'thread-late-controller',
    leaseMs: 5000
  }));
  assert.equal(recovered.payload.claimed, true);
  assert.equal(recovered.payload.activity.id, activityId);
  assert.equal(recovered.payload.delivery.deliveryId, deliveryId);
  const recoveredState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(recoveredState.status, 'sending');
  assert.equal(recoveredState.retryingBlocked, true);
  assert.equal(runtime.store.threadMessages.get(messageId).state, 'queued');
  assert.match(recovered.payload.delivery.text, /skill: \/late-skill/);
  assert.match(recovered.payload.delivery.text, /Apply after explicit retry\./);
  assert.match(recovered.payload.delivery.text, /ITERA_PROJECT_SKILLS_V1/);
  assert.match(recovered.payload.delivery.text, /END_ITERA_PROJECT_SKILLS/);

  const finalRecords = await runtime.store.listRecords('itera-core', 'activity');
  assert.equal(finalRecords.filter((record) => record.id === activityId).length, 1);
  assert.equal(finalRecords.filter((record) => record.deliveryId === deliveryId).length, 1);
});

test('v2 delivery claim grants the oldest pending delivery to only one claimant', async () => {
  const runtime = makeRuntime();
  await removeActivityFixtures(runtime, (record) => record.commandId === '002');
  const body = {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    claimedBy: 'controller-a',
    leaseMs: 45000
  };

  await Promise.all([
    heartbeat(runtime, 'controller-a', body),
    heartbeat(runtime, 'controller-b', body)
  ]);

  const [first, second] = await Promise.all([
    json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', body)),
    json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', { ...body, claimedBy: 'controller-b' }))
  ]);

  const claimed = [first.payload, second.payload].filter((payload) => payload.claimed === true);
  const skipped = [first.payload, second.payload].filter((payload) => payload.claimed === false);
  assert.equal(claimed.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(claimed[0].delivery.text, 'ITERA_V2_REPORT\none\nEND_ITERA_V2_REPORT');
  const claimedDelivery = await runtime.store.getDelivery('itera-core', claimed[0].delivery.deliveryId);
  assert.equal(claimedDelivery.status, 'sending');
  assert.match(claimedDelivery.claimedBy, /^controller-/);

  const pending = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(pending.payload.deliveryCount, 0);
  assert.deepEqual(pending.payload.deliveries, []);
});

test('independent live controllers claim only deliveries from their exact sessions', async () => {
  const runtime = makeRuntime();
  const firstSession = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const secondSession = { providerId: 'chatgpt', sessionKey: 'chat-2' };

  await Promise.all([
    heartbeat(runtime, 'browser-profile-a', firstSession),
    heartbeat(runtime, 'browser-profile-b', secondSession)
  ]);

  await assert.rejects(
    () => json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
      ...secondSession,
      claimedBy: 'browser-profile-a',
      leaseMs: 45_000
    })),
    (error) => error?.code === 'CONTROLLER_NOT_LIVE'
  );

  const [first, second] = await Promise.all([
    json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
      ...firstSession,
      claimedBy: 'browser-profile-a',
      leaseMs: 45_000
    })),
    json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
      ...secondSession,
      claimedBy: 'browser-profile-b',
      leaseMs: 45_000
    }))
  ]);

  assert.equal(first.payload.claimed, true);
  assert.equal(second.payload.claimed, true);
  assert.match(first.payload.delivery.text, /\none\n/);
  assert.match(second.payload.delivery.text, /\nsecond-session\n/);
  assert.equal(first.payload.activity.sessionKey, 'chat-1');
  assert.equal(second.payload.activity.sessionKey, 'chat-2');
  assert.equal((await runtime.store.getDelivery('itera-core', first.payload.delivery.deliveryId)).claimedBy, 'browser-profile-a');
  assert.equal((await runtime.store.getDelivery('itera-core', second.payload.delivery.deliveryId)).claimedBy, 'browser-profile-b');

  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  assert.equal(presence.length, 2);
  assert.deepEqual(
    presence.map((item) => `${item.controllerId}:${item.sessionKey}`).sort(),
    ['browser-profile-a:chat-1', 'browser-profile-b:chat-2']
  );
});

test('v2 delivery claims include pending Idea messages, current Task skills, and full project context periodically', async (t) => {
  const runtime = makeRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-task-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [id, description, body] of [
    ['current-skill', 'Current Task instructions', 'Apply the current Task contract.'],
    ['background-skill', 'Background Task instructions', 'Do not activate the background Task contract.']
  ]) {
    const skillRoot = path.join(root, 'skills', id);
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(
      path.join(skillRoot, 'SKILL.md'),
      `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\n${body}\n`,
      'utf8'
    );
  }
  runtime.workspaceRegistry.get = (workspaceId) => ({ id: workspaceId, workspaceId, root });
  const scopeKey = sessionScopeKey('chatgpt', 'chat-1');
  const existing = await runtime.store.listRecords('itera-core', 'activity');
  runtime.workspaceRegistry.get = (workspaceId) => ({
    id: workspaceId,
    workspaceId,
    root,
    runner: { mode: 'container' }
  });
  const fixtures = Array.from({ length: 8 }, (_, index) => makeActivity(
    scopeKey,
    String(index + 1).padStart(3, '0'),
    `ITERA_V2_REPORT\nreport-${index + 1}\nEND_ITERA_V2_REPORT`,
    index + 1
  ));
  await removeActivityFixtures(runtime);
  await saveDeliveryFixtures(runtime, fixtures);
  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:command-running`,
      activityId: 'v2-command:command-running',
      activityType: 'v2-command',
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      sessionScopeKey: scopeKey,
      commandId: 'command-running',
      executionStatus: 'running',
      status: 'running',
      createdAt: new Date(9).toISOString(),
      createdAtMs: 9,
      updatedAt: new Date(9).toISOString(),
      updatedAtMs: 9
    }]
  });
  await runtime.store.patchRecords('itera-core', 'project_context', {
    upsert: [{
      id: 'project-context',
      instruction: 'Keep one Gate-owned source of truth.',
      updatedAt: '2026-07-12T20:00:00.000Z'
    }]
  });
  await runtime.store.patchRecords('itera-core', 'idea', {
    upsert: [{
      id: 'idea-reminder',
      title: 'Reminder design',
      messages: [{
        id: 'message-reminder',
        role: 'user',
        text: 'Should pending Idea messages appear on every claim?'
      }]
    }]
  });
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [
      {
        id: 'task-reminder-current',
        title: 'Maintain current migration /current-skill',
        status: 'doing',
        origin: 'agent'
      },
      {
        id: 'task-reminder-background',
        title: 'Finish project reminders /background-skill',
        status: 'todo',
        origin: 'user'
      }
    ]
  });

  const reminders = [];
  for (let index = 0; index < 8; index += 1) {
    const controllerId = `controller-${index + 1}`;
    await heartbeat(runtime, controllerId);
    const claim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      claimedBy: controllerId,
      leaseMs: 60000
    }));
    assert.equal(claim.response.statusCode, 200);
    assert.equal(claim.payload.claimed, true);
    reminders.push(claim.payload.projectReminder);
  }

  const reminderTraces = runtime.store.promptDeliveries.filter((entry) => entry.trigger === 'command-report');
  assert.equal(reminderTraces.length, reminders.length);
  assert.deepEqual(reminderTraces.map((entry) => entry.text), reminders);

  for (const reminder of reminders) {
    assert.match(reminder, /^ITERA_PROJECT_REMINDER_V1/m);
    assert.match(reminder, /Новые сообщения Ideas/);
    assert.match(reminder, /idea-reminder \/ message-reminder — Reminder design: Should pending Idea messages appear on every claim\?/);
    assert.match(reminder, /На каждый ответь отдельной ideas\/update командой/);
    assert.match(reminder, /op: reply · id: idea-reminder · replyToMessageId: message-reminder/);
    assert.match(reminder, /Текущие задачи:/);
    assert.match(reminder, /task-reminder-current — Maintain current migration \/current-skill/);
    assert.match(reminder, /ITERA_PROJECT_SKILLS_V1/);
    assert.match(reminder, /skill: \/current-skill/);
    assert.match(reminder, /Apply the current Task contract\./);
    assert.doesNotMatch(reminder, /skill: \/background-skill/);
    assert.doesNotMatch(reminder, /Do not activate the background Task contract\./);
    assert.match(reminder, /Команды Gate в процессе:\n- command-running · running/);
    assert.match(reminder, /END_ITERA_PROJECT_REMINDER$/);
  }

  assert.doesNotMatch(reminders[0], /Keep one Gate-owned source of truth\./);
  assert.doesNotMatch(reminders[0], /task-reminder-background — Finish project reminders \/background-skill/);
  assert.doesNotMatch(reminders[1], /Keep one Gate-owned source of truth\./);
  assert.doesNotMatch(reminders[1], /Следующие задачи по очереди:/);
  assert.match(reminders[1], /task-reminder-current — Maintain current migration \/current-skill/);
  assert.match(reminders[6], /Keep one Gate-owned source of truth\./);
  assert.match(reminders[6], /task-reminder-background — Finish project reminders \/background-skill/);
  assert.doesNotMatch(reminders[7], /Keep one Gate-owned source of truth\./);
});

test('Gate skips the standalone idle nudge on an empty queue but still menus commands on a claim', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  const binding = runtime.sessionBindings.resolve(identity);
  binding.taskQueueId = 'focus';

  await removeActivityFixtures(runtime);

  const idleSinceMs = Date.now() - 5000;
  const idleSince = new Date(idleSinceMs).toISOString();
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [
      {
        id: 'task-main-active',
        title: 'Active task in another queue',
        status: 'doing',
        origin: 'user',
        queueId: 'main',
        createdAt: idleSince,
        updatedAt: idleSince,
        updatedAtMs: idleSinceMs
      },
      {
        id: 'task-focus-done',
        title: 'Completed task in assigned queue',
        status: 'done',
        origin: 'user',
        queueId: 'focus',
        createdAt: idleSince,
        updatedAt: idleSince,
        updatedAtMs: idleSinceMs
      }
    ]
  });

  await heartbeat(runtime, 'empty-queue-controller', { ...identity, generating: false });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs,
      idleSince
    }))
  });

  const idleClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'empty-queue-controller',
    leaseMs: 60_000
  }));
  assert.equal(idleClaim.response.statusCode, 200);
  assert.equal(idleClaim.payload.claimed, false);
  assert.equal(idleClaim.payload.reason, 'task-queue-empty');
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);

  const reportFixture = makeActivity(
    scopeKey,
    'empty-assigned-queue-report',
    'ITERA_V2_REPORT\ncompleted\nEND_ITERA_V2_REPORT',
    idleSinceMs + 1
  );
  await saveDeliveryFixtures(runtime, [reportFixture]);
  const reportClaim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'empty-queue-controller',
    leaseMs: 60_000
  }));
  assert.equal(reportClaim.response.statusCode, 200);
  assert.equal(reportClaim.payload.claimed, true);
  assert.equal(reportClaim.payload.activity.commandId, 'empty-assigned-queue-report');

  // An empty queue drops the project-state digest, not the whole reminder: the
  // command menu is exactly what the agent needs when it has nothing assigned.
  const reminder = String(reportClaim.payload.projectReminder || '');
  assert.match(reminder, /ITERA_PROJECT_REMINDER_V1/);
  assert.match(reminder, /^Команды: .*terminal\/exec/m);
  assert.match(reminder, /snapshot\/snapshot/);
  assert.doesNotMatch(reminder, /Текущие задачи:/);
  assert.doesNotMatch(reminder, /Active task in another queue/);
  assert.doesNotMatch(reminder, /Completed task in assigned queue/);
});

test('Gate queues one standalone project reminder per idle epoch and resets after a new command', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  await removeActivityFixtures(runtime);

  const heartbeatResult = await heartbeat(runtime, 'idle-controller', {
    ...identity,
    generating: false
  });
  assert.equal(heartbeatResult.payload.controller.generating, false);
  assert.ok(heartbeatResult.payload.controller.idleSinceMs);

  const firstEpochMs = Date.now() - 5000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-idle-reminder',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(firstEpochMs).toISOString(),
      updatedAt: new Date(firstEpochMs).toISOString(),
      updatedAtMs: firstEpochMs
    }]
  });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs: firstEpochMs,
      idleSince: new Date(firstEpochMs).toISOString()
    }))
  });

  const first = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));

  assert.equal(first.response.statusCode, 200);
  assert.equal(first.payload.claimed, true, JSON.stringify(first.payload));
  assert.equal(first.payload.activity.activityType, 'project-idle-reminder');
  assert.equal(first.payload.activity.title, 'Project reminder');
  assert.equal(first.payload.activity.source.type, 'gate-idle-reminder');
  assert.equal(first.payload.activity.source.idleEpochMs, firstEpochMs);
  assert.match(first.payload.delivery.text, /^ITERA_PROJECT_REMINDER_V1/m);
  assert.match(first.payload.delivery.text, /Текущие задачи:/);
  assert.match(first.payload.delivery.text, /END_ITERA_PROJECT_REMINDER$/);
  assert.doesNotMatch(String(first.payload.projectReminder || ''), /ITERA_PROJECT_REMINDER_V1/);

  await json(runtime, makeRequest(
    'POST',
    `/api/v2/deliveries/${encodeURIComponent(first.payload.delivery.deliveryId)}`,
    {
      ...identity,
      status: 'confirmed',
      submitted: true,
      sent: true,
      confirmed: true
    }
  ));

  const duplicate = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  assert.equal(duplicate.payload.claimed, false);

  const secondEpochMs = Date.now() - 2000;
  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:new-idle-epoch`,
      activityId: 'v2-command:new-idle-epoch',
      activityType: 'v2-command',
      providerId: identity.providerId,
      sessionKey: identity.sessionKey,
      sessionScopeKey: scopeKey,
      commandId: 'new-idle-epoch',
      executionStatus: 'done',
      deliveryStatus: 'none',
      status: 'done',
      createdAtMs: secondEpochMs,
      createdAt: new Date(secondEpochMs).toISOString(),
      updatedAtMs: secondEpochMs,
      updatedAt: new Date(secondEpochMs).toISOString()
    }]
  });

  const second = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  assert.equal(second.payload.claimed, true);
  assert.equal(second.payload.activity.activityType, 'project-idle-reminder');
  assert.equal(second.payload.activity.source.idleEpochMs, secondEpochMs);
  assert.notEqual(second.payload.activity.id, first.payload.activity.id);

  const queuedEvents = runtime.store.events.filter((event) => (
    event.type === 'activity.v2.project-reminder.queued'
  ));
  assert.equal(queuedEvents.length, 2);
  assert.deepEqual(
    queuedEvents.map((event) => event.payload.idleEpochMs),
    [firstEpochMs, secondEpochMs]
  );
});

test('Gate re-nudges at most three times during one idle episode', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  await removeActivityFixtures(runtime);
  await heartbeat(runtime, 'idle-controller', { ...identity, generating: false });

  const idleStartMs = Date.now() - 900_000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-renudge',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(idleStartMs).toISOString(),
      updatedAt: new Date(idleStartMs).toISOString(),
      updatedAtMs: idleStartMs
    }]
  });
  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:last-command-before-idle`,
      activityId: 'v2-command:last-command-before-idle',
      activityType: 'v2-command',
      providerId: identity.providerId,
      sessionKey: identity.sessionKey,
      sessionScopeKey: scopeKey,
      commandId: 'last-command-before-idle',
      executionStatus: 'done',
      deliveryStatus: 'none',
      status: 'done',
      createdAt: new Date(idleStartMs).toISOString(),
      createdAtMs: idleStartMs,
      updatedAt: new Date(idleStartMs).toISOString(),
      updatedAtMs: idleStartMs
    }]
  });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs: idleStartMs,
      idleSince: new Date(idleStartMs).toISOString()
    }))
  });

  const claim = () => json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  const confirm = (deliveryId) => json(runtime, makeRequest(
    'POST',
    '/api/v2/deliveries/' + encodeURIComponent(deliveryId),
    { ...identity, status: 'confirmed', submitted: true, sent: true, confirmed: true }
  ));

  const first = await claim();
  assert.equal(first.payload.claimed, true);
  assert.equal(first.payload.activity.activityType, 'project-idle-reminder');
  assert.equal(first.payload.activity.source.reminderOrdinal, 1);
  assert.match(first.payload.delivery.text, /Последняя обработанная Gate-команда: last-command-before-idle · done/);
  assert.match(first.payload.delivery.text, /extension сканирует только финальное сообщение assistant/);
  assert.doesNotMatch(first.payload.delivery.text, /переведи её через tasks\/update с op: block/);
  await confirm(first.payload.delivery.deliveryId);

  const second = await claim();
  assert.equal(second.payload.claimed, true, JSON.stringify(second.payload));
  assert.equal(second.payload.activity.source.reminderOrdinal, 2);
  assert.notEqual(second.payload.activity.id, first.payload.activity.id);
  assert.match(second.payload.delivery.text, /переведи её через tasks\/update с op: block в blocked/);
  assert.match(second.payload.delivery.text, /Для продолжения используй op: start/);
  await confirm(second.payload.delivery.deliveryId);

  const third = await claim();
  assert.equal(third.payload.claimed, true, JSON.stringify(third.payload));
  assert.equal(third.payload.activity.source.reminderOrdinal, 3);
  assert.notEqual(third.payload.activity.id, second.payload.activity.id);
  assert.match(third.payload.delivery.text, /переведи её через tasks\/update с op: block в blocked/);
  await confirm(third.payload.delivery.deliveryId);

  const exhausted = await claim();
  assert.equal(exhausted.payload.claimed, false);
  assert.equal(exhausted.payload.reason, 'reminder-limit');
  assert.equal(exhausted.payload.binding.auto, true);
  assert.equal(runtime.sessionBindings.resolve(identity).auto, true);

  const reminders = (await runtime.store.listRecords('itera-core', 'activity'))
    .filter((record) => record.activityType === 'project-idle-reminder');
  assert.equal(reminders.length, 3);
  assert.deepEqual(
    reminders.map((record) => record.source.reminderOrdinal).sort((a, b) => a - b),
    [1, 2, 3]
  );
});

// Delivering a reminder makes the agent start replying and stop, which re-stamps
// controller idleSinceMs to now. When that fed the idle epoch, every nudge came
// out as ordinal 1 of a fresh episode and the limit was unreachable: production
// ran 202 of them in one night while this suite stayed green, because the suite
// pins idleSinceMs once and never moves it.
test('re-nudge limit holds even though each delivered reminder resets controller idle time', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  await removeActivityFixtures(runtime);
  await heartbeat(runtime, 'idle-controller', { ...identity, generating: false });

  const idleStartMs = Date.now() - 900_000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-renudge-presence',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(idleStartMs).toISOString(),
      updatedAt: new Date(idleStartMs).toISOString(),
      updatedAtMs: idleStartMs
    }]
  });
  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:last-command-before-idle`,
      activityId: 'v2-command:last-command-before-idle',
      activityType: 'v2-command',
      providerId: identity.providerId,
      sessionKey: identity.sessionKey,
      sessionScopeKey: scopeKey,
      commandId: 'last-command-before-idle',
      executionStatus: 'done',
      deliveryStatus: 'none',
      status: 'done',
      createdAt: new Date(idleStartMs).toISOString(),
      createdAtMs: idleStartMs,
      updatedAt: new Date(idleStartMs).toISOString(),
      updatedAtMs: idleStartMs
    }]
  });

  // What the agent replying to a reminder does to controller presence: prose
  // answers like "already done" produce no durable activity, only this stamp.
  async function agentRepliedWithoutDoingWork() {
    const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
    await runtime.store.patchRecords('itera-core', 'controller_presence', {
      upsert: presence.map((record) => ({
        ...record,
        generating: false,
        idleSinceMs: Date.now(),
        idleSince: new Date().toISOString()
      }))
    });
  }

  const claim = () => json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  const confirm = (deliveryId) => json(runtime, makeRequest(
    'POST',
    '/api/v2/deliveries/' + encodeURIComponent(deliveryId),
    { ...identity, status: 'confirmed', submitted: true, sent: true, confirmed: true }
  ));

  const ordinals = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const claimed = await claim();
    assert.equal(claimed.payload.claimed, true, JSON.stringify(claimed.payload));
    ordinals.push(claimed.payload.activity.source.reminderOrdinal);
    await confirm(claimed.payload.delivery.deliveryId);
    await agentRepliedWithoutDoingWork();
  }

  assert.deepEqual(ordinals, [1, 2, 3], 'each nudge must advance the ordinal, not restart the episode');

  const exhausted = await claim();
  assert.equal(exhausted.payload.claimed, false, JSON.stringify(exhausted.payload));
  assert.equal(exhausted.payload.reason, 'reminder-limit');

  const reminders = (await runtime.store.listRecords('itera-core', 'activity'))
    .filter((record) => record.activityType === 'project-idle-reminder');
  assert.equal(reminders.length, 3);
});

test('Gate supersedes a stale pending idle reminder after newer durable activity', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  await removeActivityFixtures(runtime);

  await heartbeat(runtime, 'idle-controller', { ...identity, generating: false });
  const firstEpochMs = Date.now() - 5000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-stale-idle-reminder',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(firstEpochMs).toISOString(),
      updatedAt: new Date(firstEpochMs).toISOString(),
      updatedAtMs: firstEpochMs
    }]
  });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs: firstEpochMs,
      idleSince: new Date(firstEpochMs).toISOString()
    }))
  });

  const first = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  assert.equal(first.payload.claimed, true);
  assert.equal(first.payload.activity.activityType, 'project-idle-reminder');

  const firstDelivery = await runtime.store.getDelivery('itera-core', first.payload.delivery.deliveryId);
  await runtime.store.patchRecords('itera-core', 'delivery', {
    upsert: [{
      ...firstDelivery,
      status: 'pending',
      claimedBy: null,
      claimedAt: null,
      claimUntilMs: null,
      error: null
    }]
  });

  const secondEpochMs = Date.now() - 2000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-stale-idle-reminder',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(firstEpochMs).toISOString(),
      updatedAt: new Date(secondEpochMs).toISOString(),
      updatedAtMs: secondEpochMs
    }]
  });
  const currentPresence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: currentPresence.map((record) => ({
      ...record,
      idleSinceMs: secondEpochMs,
      idleSince: new Date(secondEpochMs).toISOString()
    }))
  });

  const second = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'idle-controller',
    leaseMs: 60_000
  }));
  assert.equal(second.payload.claimed, true);
  assert.equal(second.payload.activity.activityType, 'project-idle-reminder');
  assert.equal(second.payload.activity.source.idleEpochMs, secondEpochMs);
  assert.notEqual(second.payload.activity.id, first.payload.activity.id);

  const stale = await runtime.store.getDelivery('itera-core', first.payload.delivery.deliveryId);
  assert.equal(stale.status, 'failed');
  assert.match(stale.error, /superseded by newer session or project activity/i);
  const supersededEvents = runtime.store.events.filter((event) => (
    event.type === 'activity.v2.project-reminder.superseded'
  ));
  assert.equal(supersededEvents.length, 1);
  assert.equal(supersededEvents[0].payload.idleEpochMs, firstEpochMs);
  assert.equal(supersededEvents[0].payload.supersededByEpochMs, secondEpochMs);
});

test('Gate suppresses idle reminder during generation, command execution, runtime work, and mixed controller state', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const scopeKey = sessionScopeKey(identity.providerId, identity.sessionKey);
  await removeActivityFixtures(runtime);

  await heartbeat(runtime, 'controller-a', { ...identity, generating: false });
  let presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  const oldIdleMs = Date.now() - 5000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-idle-suppression',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(oldIdleMs).toISOString(),
      updatedAt: new Date(oldIdleMs).toISOString(),
      updatedAtMs: oldIdleMs
    }]
  });
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs: oldIdleMs,
      idleSince: new Date(oldIdleMs).toISOString()
    }))
  });

  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: `activity:${scopeKey}:v2-command:still-running`,
      activityId: 'v2-command:still-running',
      activityType: 'v2-command',
      providerId: identity.providerId,
      sessionKey: identity.sessionKey,
      sessionScopeKey: scopeKey,
      commandId: 'still-running',
      executionStatus: 'running',
      deliveryStatus: 'none',
      status: 'running',
      updatedAtMs: oldIdleMs,
      updatedAt: new Date(oldIdleMs).toISOString()
    }]
  });

  const duringCommand = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(duringCommand.payload.claimed, false);
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);

  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: [`activity:${scopeKey}:v2-command:still-running`]
  });

  await runtime.store.patchRecords('itera-core', 'activity', {
    upsert: [{
      id: 'activity:other-session:v2-command:workspace-running',
      activityId: 'v2-command:workspace-running',
      activityType: 'v2-command',
      providerId: identity.providerId,
      sessionKey: 'another-chat',
      sessionScopeKey: sessionScopeKey(identity.providerId, 'another-chat'),
      commandId: 'workspace-running',
      executionStatus: 'running',
      deliveryStatus: 'none',
      status: 'running',
      updatedAtMs: oldIdleMs,
      updatedAt: new Date(oldIdleMs).toISOString()
    }]
  });

  const duringOtherSessionCommand = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(duringOtherSessionCommand.payload.claimed, false);
  assert.equal(duringOtherSessionCommand.payload.reason, 'execution-active');
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);

  await runtime.store.patchRecords('itera-core', 'activity', {
    removeIds: ['activity:other-session:v2-command:workspace-running']
  });
  await runtime.store.patchRecords('itera-core', 'runtime_operation', {
    upsert: [{
      id: 'runtime-operation-running',
      type: 'process.exec',
      status: 'running',
      updatedAtMs: oldIdleMs,
      updatedAt: new Date(oldIdleMs).toISOString()
    }]
  });

  const duringRuntime = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(duringRuntime.payload.claimed, false);
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);

  await runtime.store.patchRecords('itera-core', 'runtime_operation', {
    removeIds: ['runtime-operation-running']
  });
  await heartbeat(runtime, 'controller-b', { ...identity, tabId: 2, generating: true });

  const whileOtherControllerGenerates = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(whileOtherControllerGenerates.payload.claimed, false);
  assert.equal(whileOtherControllerGenerates.payload.reason, 'agent-generating');

  await heartbeat(runtime, 'controller-b', { ...identity, tabId: 2, generating: false });
  presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      generating: false,
      idleSinceMs: oldIdleMs,
      idleSince: new Date(oldIdleMs).toISOString()
    }))
  });

  const afterAllControllersIdle = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(afterAllControllersIdle.payload.claimed, true, JSON.stringify(afterAllControllersIdle.payload));
  assert.equal(afterAllControllersIdle.payload.activity.activityType, 'project-idle-reminder');
  assert.equal(afterAllControllersIdle.payload.activity.source.idleEpochMs, oldIdleMs);
});

test('Gate keeps reminders suppressed throughout a long live generation', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await removeActivityFixtures(runtime);

  await heartbeat(runtime, 'controller-a', { ...identity, generating: true });
  const staleMs = Date.now() - 200_000;
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-pinned-generating',
      title: 'Continue current work',
      status: 'doing',
      origin: 'user',
      createdAt: new Date(staleMs).toISOString(),
      updatedAt: new Date(staleMs).toISOString(),
      updatedAtMs: staleMs
    }]
  });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');

  // Fresh generating episode: reminders stay suppressed.
  const whileFresh = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(whileFresh.payload.claimed, false);
  assert.equal(whileFresh.payload.reason, 'agent-generating');

  // A reply may legitimately stream longer than three minutes. The live
  // controller lease, not the age of the generating episode, is authoritative.
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      generating: true,
      generatingSinceMs: staleMs,
      idleSinceMs: null,
      expiresAtMs: Date.now() + 60_000
    }))
  });

  const whileLongGeneration = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'controller-a'
  }));
  assert.equal(whileLongGeneration.payload.claimed, false, JSON.stringify(whileLongGeneration.payload));
  assert.equal(whileLongGeneration.payload.reason, 'agent-generating');
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);
});

test('v2 pending deliveries returns a read-only batch and updates canonical Delivery records', async () => {
  const runtime = makeRuntime();

  const pending = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  assert.equal(pending.response.statusCode, 200);
  assert.equal(pending.payload.ok, true);
  assert.equal(pending.payload.deliveryCount, 2);
  assert.equal(pending.payload.activityCount, 2);
  assert.deepEqual(
    pending.payload.deliveries.map((delivery) => delivery.text),
    [
      'ITERA_V2_REPORT\none\nEND_ITERA_V2_REPORT',
      'ITERA_V2_REPORT\ntwo\nEND_ITERA_V2_REPORT'
    ]
  );

  const repeated = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(repeated.payload.deliveryCount, 2);

  const firstDeliveryId = pending.payload.deliveries[0].deliveryId;
  const firstSent = await json(runtime, makeRequest('POST', `/api/v2/deliveries/${encodeURIComponent(firstDeliveryId)}`, {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'sent',
    submitted: true
  }));

  assert.equal(firstSent.response.statusCode, 200);
  assert.equal(firstSent.payload.ok, true);
  assert.equal(firstSent.payload.delivery.deliveryId, firstDeliveryId);
  assert.equal(firstSent.payload.activity.id, pending.payload.activities[0].id);
  assert.equal(firstSent.payload.delivery.status, 'sent');
  const firstSentState = await runtime.store.getDelivery('itera-core', firstDeliveryId);
  assert.equal(firstSentState.status, 'sent');
  assert.equal(firstSentState.confirmedAt, null);

  const afterFirstSent = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  assert.equal(afterFirstSent.payload.deliveryCount, 1);
  assert.equal(afterFirstSent.payload.deliveries[0].text, 'ITERA_V2_REPORT\ntwo\nEND_ITERA_V2_REPORT');

  const secondDeliveryId = afterFirstSent.payload.deliveries[0].deliveryId;
  const secondConfirmed = await json(runtime, makeRequest('POST', `/api/v2/deliveries/${encodeURIComponent(secondDeliveryId)}`, {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'confirmed',
    confirmed: true
  }));

  assert.equal(secondConfirmed.response.statusCode, 200);
  assert.equal(secondConfirmed.payload.delivery.status, 'confirmed');
  const secondConfirmedState = await runtime.store.getDelivery('itera-core', secondDeliveryId);
  assert.equal(secondConfirmedState.status, 'confirmed');
  assert.ok(secondConfirmedState.confirmedAt);

  const empty = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  assert.equal(empty.response.statusCode, 200);
  assert.equal(empty.payload.ok, true);
  assert.equal(empty.payload.deliveryCount, 0);
  assert.deepEqual(empty.payload.deliveries, []);
  const eventTypes = runtime.store.events.map((event) => event.type);
  assert.deepEqual(
    eventTypes.filter((type) => type !== 'activity.v2.record.saved'),
    ['activity.v2.delivery.sent', 'activity.v2.delivery.confirmed']
  );

  const savedEvents = runtime.store.events.filter((event) => event.type === 'activity.v2.record.saved');
  assert.equal(savedEvents.length, 0);
});

test('requeueing a delivered v2 item clears completion flags and makes it pending again', async () => {
  const runtime = makeRuntime();
  const initial = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));
  const deliveryId = initial.payload.deliveries[0].deliveryId;

  const confirmed = await json(runtime, makeRequest('POST', `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`, {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'confirmed',
    confirmed: true
  }));

  assert.equal(confirmed.payload.delivery.status, 'confirmed');
  const confirmedState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(confirmedState.status, 'confirmed');
  assert.ok(confirmedState.confirmedAt);

  const requeued = await json(runtime, makeRequest('POST', `/api/v2/deliveries/${encodeURIComponent(deliveryId)}`, {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    status: 'pending',
    reason: 'manual-send-again'
  }));

  assert.equal(requeued.payload.delivery.status, 'pending');
  const requeuedState = await runtime.store.getDelivery('itera-core', deliveryId);
  assert.equal(requeuedState.status, 'pending');
  assert.equal(requeuedState.claimedBy, null);
  assert.equal(requeuedState.claimUntilMs, null);

  const pendingAgain = await json(runtime, makeRequest('POST', '/api/v2/deliveries/pending', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1'
  }));

  assert.equal(
    pendingAgain.payload.deliveries.some((delivery) => delivery.deliveryId === deliveryId),
    true
  );
});

test('Gate suppresses idle reminders when only blocked tasks remain', async () => {
  const runtime = makeRuntime();
  runtime.idleReminderMs = 1000;
  const identity = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  await removeActivityFixtures(runtime);

  const idleSinceMs = Date.now() - 5000;
  const idleSince = new Date(idleSinceMs).toISOString();
  await runtime.store.patchRecords('itera-core', 'task', {
    upsert: [{
      id: 'task-blocked-only',
      title: 'Waiting for user action',
      status: 'blocked',
      origin: 'agent',
      createdAt: idleSince,
      updatedAt: idleSince,
      updatedAtMs: idleSinceMs
    }]
  });

  await heartbeat(runtime, 'blocked-controller', { ...identity, generating: false });
  const presence = await runtime.store.listRecords('itera-core', 'controller_presence');
  await runtime.store.patchRecords('itera-core', 'controller_presence', {
    upsert: presence.map((record) => ({
      ...record,
      idleSinceMs,
      idleSince
    }))
  });

  const claim = await json(runtime, makeRequest('POST', '/api/v2/deliveries/claim', {
    ...identity,
    claimedBy: 'blocked-controller',
    leaseMs: 60_000
  }));

  assert.equal(claim.payload.claimed, false);
  assert.equal(claim.payload.reason, 'task-queue-empty');
  assert.equal((await runtime.store.listRecords('itera-core', 'activity')).some((record) => (
    record.activityType === 'project-idle-reminder'
  )), false);
});

// document.body for the banner scans below: elements under test hang off it, so
// the scanner's walk up to the body terminates the way it does in a real page.
const BANNER_ROOT = {};

// Loads the banner scanner straight out of the content script, so the DOM rules
// under test are the ones that actually ship rather than a copy.
function loadBannerDetectors(element) {
  const fs = require('node:fs');
  const providerDom = require('../../extension-next/provider-dom.js');
  const contentScript = fs.readFileSync('extension-next/content.js', 'utf8');
  const detectorStart = contentScript.indexOf('function chatGptBannerText(');
  const detectorEnd = contentScript.indexOf('function base64ToBytes', detectorStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);

  const detectorSource = contentScript.slice(detectorStart, detectorEnd);
  const makeDetectors = new Function(
    'currentProfile',
    'selectorElements',
    'elementVisible',
    'providerDomApi',
    'document',
    'NodeFilter',
    `${detectorSource}\nreturn { chatGptUploadBlockerText, chatGptCooldownBanner };`
  );
  return makeDetectors(
    () => ({ id: 'chatgpt' }),
    () => [],
    () => true,
    () => providerDom,
    {
      body: BANNER_ROOT,
      createTreeWalker() {
        let read = false;
        return {
          nextNode() {
            if (read) return null;
            read = true;
            return { parentElement: element };
          }
        };
      }
    },
    { SHOW_TEXT: 4 }
  );
}

test('ChatGPT upload-limit detector finds a visible non-transcript DOM message', () => {
  const detectorFor = (element) => loadBannerDetectors(element).chatGptUploadBlockerText;
  const legacyBlocker = {
    innerText: 'Unable to upload image.png. Max 0 uploads at a time',
    parentElement: BANNER_ROOT,
    closest: () => null
  };
  const currentBlocker = {
    innerText: 'You’re out of attachments for now. Upgrade your plan for more, or try again after 7:28 PM.',
    parentElement: BANNER_ROOT,
    closest: () => null
  };
  const transcriptBlocker = {
    ...currentBlocker,
    closest: () => ({})
  };

  assert.match(detectorFor(legacyBlocker)(), /Max 0 uploads at a time/);
  assert.match(detectorFor(currentBlocker)(), /out of attachments for now/);
  assert.equal(detectorFor(transcriptBlocker)(), '');
});

test('ChatGPT cooldown detector reads the throttle banner and its wait window', () => {
  const detectorFor = (element) => loadBannerDetectors(element).chatGptCooldownBanner;
  const throttleBanner = {
    innerText: "We're doing a quick check to keep ChatGPT reliable. Try again in 29 minutes.",
    parentElement: BANNER_ROOT,
    closest: () => null
  };

  const detected = detectorFor(throttleBanner)();
  assert.match(detected.text, /quick check to keep ChatGPT reliable/);
  assert.equal(detected.retryAfterMs, 29 * 60_000);

  // The same words quoted inside the conversation are an agent talking about
  // the throttle, not the throttle. Pausing on those would wedge the loop on
  // its own transcript.
  assert.equal(detectorFor({ ...throttleBanner, closest: () => ({}) })(), null);
  assert.equal(detectorFor({
    innerText: 'Regenerate response',
    parentElement: BANNER_ROOT,
    closest: () => null
  })(), null);
});

test('attachment upload limit blocks only delivery and does not change session Auto', () => {
  const fs = require('node:fs');
  const background = fs.readFileSync('extension-next/background.js', 'utf8');

  assert.doesNotMatch(background, /pauseSessionAutoForUploadLimit|autoLoopStateForDelivery|autoPaused|pauseReason|pauseError/);

  const deliveryStart = background.indexOf('async function deliverPendingBatch');
  const deliveryEnd = background.indexOf('async function sendUserMessage', deliveryStart);
  const deliverySource = background.slice(deliveryStart, deliveryEnd);

  const persistedStart = deliverySource.indexOf("if (claimStop?.reason === 'delivery-blocked')");
  const persistedEnd = deliverySource.indexOf('return { ok: true, delivered: false', persistedStart);
  const persistedBlockerBranch = deliverySource.slice(persistedStart, persistedEnd);
  assert.doesNotMatch(persistedBlockerBranch, /setSessionAuto|autoPaused|pauseReason/);

  const freshStart = deliverySource.indexOf('if (delivery?.blocked === true)');
  const freshEnd = deliverySource.indexOf('if (delivery?.fatal !== true)', freshStart);
  const freshBlockerBranch = deliverySource.slice(freshStart, freshEnd);
  assert.doesNotMatch(freshBlockerBranch, /setSessionAuto|autoPaused|pauseReason/);

  assert.match(background, /enabled: true,\s*paused: false,\s*reason: 'content-detected'/);
  assert.match(background, /enabled: true,\s*paused: false,\s*reason,\s*binding: delivery\?\.binding \|\| binding,\s*scanError/);
});
