'use strict';

const { EventEmitter } = require('node:events');

const {
  NodeStore,
  recordWorkspaceId,
} = require('../../packages/adapter-node/src/index.js');
const { PostgresEventStore, loadPostgresEventConfig } = require('./postgres-event-store');
const { PostgresPromptStore, loadPostgresPromptConfig } = require('./postgres-prompt-store');
const {
  PostgresStateStore,
} = require('./postgres-state-store');
const { normalizeTasks, taskId, taskIdNumber } = require('./task-operations');
const { normalizeIdeas } = require('./idea-operations');
const {
  normalizeThread,
  normalizeThreadMessage
} = require('./thread-operations');
const {
  assertRecordBatch,
  assertRecordPayload,
  compactEventPayload,
} = require('./payload-limits');

class Store extends EventEmitter {
  constructor(dataDir, { eventStore = null, stateStore = null, promptStore = null } = {}) {
    super();
    this.dataDir = dataDir;
    this.nodeStore = new NodeStore(dataDir);
    this.eventStore = eventStore;
    this.stateStore = stateStore;
    this.promptStore = promptStore;
    this.ownsEventStore = !eventStore;
    this.ownsStateStore = !stateStore;
    this.ownsPromptStore = !promptStore;
  }

  async init() {
    await this.nodeStore.init();
    const postgresConfig = loadPostgresEventConfig(this.dataDir);

    if (!this.stateStore) {
      this.stateStore = new PostgresStateStore(postgresConfig);
    }
    await this.stateStore.init();

    if (!this.promptStore) {
      this.promptStore = new PostgresPromptStore(
        loadPostgresPromptConfig(this.dataDir)
      );
    }
    await this.promptStore.init();

    if (!this.eventStore) {
      this.eventStore = new PostgresEventStore(postgresConfig);
    }
    await this.eventStore.init();
    return this;
  }

  async close() {
    try {
      if (this.eventStore && typeof this.eventStore.close === 'function') {
        await this.eventStore.close();
      }
    } finally {
      try {
        if (this.promptStore && typeof this.promptStore.close === 'function') {
          await this.promptStore.close();
        }
      } finally {
        if (this.stateStore && typeof this.stateStore.close === 'function') {
          await this.stateStore.close();
        }
      }
    }
  }

  get changesDir() { return this.nodeStore.changesDir; }
  get backupsDir() { return this.nodeStore.backupsDir; }
  get runtimeStatePath() { return this.nodeStore.runtimeStatePath; }

  changeDir(...args) { return this.nodeStore.changeDir(...args); }
  changeRecordPath(...args) { return this.nodeStore.changeRecordPath(...args); }
  packagePath(...args) { return this.nodeStore.packagePath(...args); }
  sourcePath(...args) { return this.nodeStore.sourcePath(...args); }
  snapshotPath(...args) { return this.nodeStore.snapshotPath(...args); }
  backupDir(...args) { return this.nodeStore.backupDir(...args); }

  createChange(record, envelopeOrPackage, sourcesArg, artifactsArg) {
    const pkg = envelopeOrPackage && typeof envelopeOrPackage === 'object' && (
      Object.prototype.hasOwnProperty.call(envelopeOrPackage, 'envelope') ||
      Object.prototype.hasOwnProperty.call(envelopeOrPackage, 'sources') ||
      Object.prototype.hasOwnProperty.call(envelopeOrPackage, 'artifacts')
    )
      ? envelopeOrPackage
      : { envelope: envelopeOrPackage, sources: sourcesArg, artifacts: artifactsArg };
    return this.nodeStore.createChange(record, pkg);
  }

  saveChange(...args) { return this.nodeStore.saveChange(...args); }
  getChange(...args) { return this.nodeStore.getChange(...args); }
  readPackage(...args) { return this.nodeStore.readPackage(...args); }
  requireChange(...args) { return this.nodeStore.requireChange(...args); }
  findByPayloadId(...args) { return this.nodeStore.findByPayloadId(...args); }
  findByProjectPayloadId(...args) { return this.nodeStore.findByProjectPayloadId(...args); }
  findByProjectWorkspacePayloadId(...args) { return this.nodeStore.findByProjectWorkspacePayloadId(...args); }
  readRuntimeState(...args) { return this.nodeStore.readRuntimeState(...args); }
  writeRuntimeState(...args) { return this.nodeStore.writeRuntimeState(...args); }
  appliedUpdateFromRecord(...args) { return this.nodeStore.appliedUpdateFromRecord(...args); }
  recordAppliedUpdate(...args) { return this.nodeStore.recordAppliedUpdate(...args); }
  getRuntimeState(...args) { return this.nodeStore.getRuntimeState(...args); }
  listChanges(...args) { return this.nodeStore.listChanges(...args); }
  readSnapshot(...args) { return this.nodeStore.readSnapshot(...args); }
  createBackup(...args) { return this.nodeStore.createBackup(...args); }
  getBackup(...args) { return this.nodeStore.getBackup(...args); }
  readBackupFile(...args) { return this.nodeStore.readBackupFile(...args); }
  listBackups(...args) { return this.nodeStore.listBackups(...args); }

  recordWorkspaceId(record) {
    return recordWorkspaceId(record);
  }

  eventWorkspaceId(event) {
    return recordWorkspaceId({ workspaceId: event?.payload?.workspaceId || event?.workspaceId });
  }

  async emit(type, payload) {
    const workspaceId = this.eventWorkspaceId({ payload });
    const safePayload = compactEventPayload(type, payload);
    const event = await this.eventStore.appendEvent(type, safePayload, workspaceId);
    super.emit('event', event);
    return event;
  }

  async eventsAfter(after = 0, { workspaceId, before, limit } = {}) {
    return this.eventStore.eventsAfter(after, { workspaceId, before, limit });
  }

  async listEventsMatchingActivityIds(workspaceId, ids = [], options = {}) {
    return this.eventStore.listEventsMatchingActivityIds(workspaceId, ids, options);
  }

  async listUnfinishedV2CommandRecords(workspaceId) {
    return this.stateStore.listUnfinishedV2CommandRecords(workspaceId);
  }

  async canonicalTasks(workspaceId, items = []) {
    const normalized = normalizeTasks(items);
    const sequenceName = 'task_v2';

    if (await this.stateStore.sequenceValue(workspaceId, sequenceName) === null) {
      await this.stateStore.reserveSequence(
        workspaceId,
        sequenceName,
        0,
        normalized.length
      );
      return normalized.map((item, index) => ({
        ...item,
        id: taskId(workspaceId, index + 1)
      }));
    }

    const opaqueCount = normalized.filter(
      (item) => taskIdNumber(item.id, workspaceId) === null
    ).length;
    const allocated = opaqueCount
      ? await this.stateStore.reserveSequence(
          workspaceId,
          sequenceName,
          opaqueCount
        )
      : [];
    let cursor = 0;
    return normalized.map((item) => (
      taskIdNumber(item.id, workspaceId) === null
        ? { ...item, id: taskId(workspaceId, allocated[cursor++]) }
        : item
    ));
  }

  canonicalIdeas(items = []) {
    return normalizeIdeas(items);
  }

  async reserveTaskIds(workspaceId, count = 1) {
    const numbers = await this.stateStore.reserveSequence(
      workspaceId,
      'task_v2',
      count
    );
    return numbers.map((number) => taskId(workspaceId, number));
  }

  async listRecords(workspaceId, kind) {
    const items = await this.stateStore.listRecords(workspaceId, kind);
    const normalized = kind === 'task'
      ? await this.canonicalTasks(workspaceId, items)
      : kind === 'idea'
        ? this.canonicalIdeas(items)
        : items;

    if (normalized === items) return normalized;

    if (JSON.stringify(normalized) !== JSON.stringify(items)) {
      assertRecordBatch(normalized, { workspaceId, kind });
      return this.stateStore.setRecords(workspaceId, kind, normalized);
    }
    return normalized;
  }

  async getRecord(workspaceId, kind, id) {
    return this.stateStore.getRecord(workspaceId, kind, id);
  }

  async createDelivery(workspaceId, delivery = {}, body = {}) {
    return this.stateStore.createDelivery(workspaceId, delivery, body);
  }

  async saveActivityWithDelivery(workspaceId, activity = {}, delivery = {}, body = {}) {
    assertRecordPayload(activity, {
      workspaceId,
      kind: 'activity',
      id: activity.id
    });
    return this.stateStore.saveActivityWithDelivery(
      workspaceId,
      activity,
      delivery,
      body
    );
  }

  async getDelivery(workspaceId, deliveryId) {
    return this.stateStore.getDelivery(workspaceId, deliveryId);
  }

  async getDeliveryByActivityId(workspaceId, activityId) {
    return this.stateStore.getDeliveryByActivityId(workspaceId, activityId);
  }

  async getDeliveryPayload(workspaceId, deliveryId) {
    return this.stateStore.getDeliveryPayload(workspaceId, deliveryId);
  }

  async listDeliveriesByStatus(workspaceId, sessionScopeKey, statuses = []) {
    return this.stateStore.listDeliveriesByStatus(
      workspaceId,
      sessionScopeKey,
      statuses
    );
  }

  async updateDelivery(workspaceId, deliveryId, expectedStatus, delivery = {}) {
    return this.stateStore.updateDelivery(
      workspaceId,
      deliveryId,
      expectedStatus,
      delivery
    );
  }

  async claimNextDelivery(workspaceId, sessionScopeKey, options = {}) {
    return this.stateStore.claimNextDelivery(
      workspaceId,
      sessionScopeKey,
      options
    );
  }

  async recoverExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
    return this.stateStore.recoverExpiredDeliveryClaims(workspaceId, nowMs);
  }

  async getActivityRecordByCommandId(workspaceId, sessionScopeKey, commandId) {
    return this.stateStore.getActivityRecordByCommandId(workspaceId, sessionScopeKey, commandId);
  }

  async getActivityRecordByIdentity(workspaceId, sessionScopeKey, activityId) {
    return this.stateStore.getActivityRecordByIdentity(workspaceId, sessionScopeKey, activityId);
  }

  async getThreadActivityRecord(workspaceId, threadId, messageId) {
    return this.stateStore.getThreadActivityRecord(workspaceId, threadId, messageId);
  }

  async listQueuedV2CommandRecords(workspaceId, sessionScopeKey, limit = 20) {
    return this.stateStore.listQueuedV2CommandRecords(workspaceId, sessionScopeKey, limit);
  }

  async listProjectIdleReminderIds(workspaceId, sessionScopeKey) {
    return this.stateStore.listProjectIdleReminderIds(workspaceId, sessionScopeKey);
  }

  async activityClaimSummary(workspaceId, sessionScopeKey) {
    return this.stateStore.activityClaimSummary(workspaceId, sessionScopeKey);
  }

  async listActivityRecordsForSession(workspaceId, sessionScopeKey, providerId, sessionKey) {
    return this.stateStore.listActivityRecordsForSession(workspaceId, sessionScopeKey, providerId, sessionKey);
  }

  async listRecordsPage(workspaceId, kind, options = {}) {
    return this.stateStore.listRecordsPage(workspaceId, kind, options);
  }

  async setRecords(workspaceId, kind, items = []) {
    const input = Array.isArray(items) ? items : [];
    const list = kind === 'task'
      ? await this.canonicalTasks(workspaceId, input)
      : kind === 'idea'
        ? this.canonicalIdeas(input)
        : input;
    assertRecordBatch(list, { workspaceId, kind });
    return this.stateStore.setRecords(workspaceId, kind, list);
  }

  async patchRecords(workspaceId, kind, patch = {}) {
    const upsert = Array.isArray(patch.upsert) ? patch.upsert : [];
    assertRecordBatch(upsert, { workspaceId, kind });
    const items = await this.stateStore.patchRecords(
      workspaceId,
      kind,
      patch
    );
    const normalized = kind === 'task'
      ? await this.canonicalTasks(workspaceId, items)
      : kind === 'idea'
        ? this.canonicalIdeas(items)
        : items;
    if (normalized === items) return items;

    assertRecordBatch(normalized, { workspaceId, kind });
    return this.stateStore.setRecords(workspaceId, kind, normalized);
  }

  async listThreads(workspaceId) {
    return this.stateStore.listThreads(workspaceId);
  }

  async getThread(workspaceId, threadId) {
    return this.stateStore.getThread(workspaceId, threadId);
  }

  async setThreadContextRef(workspaceId, threadId, contextRef = {}) {
    return this.stateStore.setThreadContextRef(workspaceId, threadId, contextRef);
  }

  async acceptThreadTask(workspaceId, threadId, taskInput = {}) {
    return this.stateStore.acceptThreadTask(
      workspaceId,
      threadId,
      taskInput
    );
  }

  async listThreadMessages(workspaceId, threadId = null) {
    return this.stateStore.listThreadMessages(workspaceId, threadId);
  }

  async getThreadMessage(workspaceId, messageId) {
    return this.stateStore.getThreadMessage(workspaceId, messageId);
  }

  normalizeThreadPair(workspaceId, thread = {}, message = {}) {
    const normalizedThread = normalizeThread({ ...thread, workspaceId });
    const normalizedMessage = normalizeThreadMessage({
      ...message,
      workspaceId,
      threadId: normalizedThread.id
    });
    return { thread: normalizedThread, message: normalizedMessage };
  }

  async createThread(workspaceId, thread = {}, message = {}) {
    const normalized = this.normalizeThreadPair(workspaceId, thread, message);
    return this.stateStore.createThread(normalized.thread, normalized.message);
  }

  async createThreadWithActivity(workspaceId, thread = {}, message = {}, activity = {}, delivery = {}, body = {}) {
    const normalized = this.normalizeThreadPair(workspaceId, thread, message);
    assertRecordPayload(activity, { workspaceId, kind: 'activity', id: activity.id });
    return this.stateStore.createThreadWithActivity(normalized.thread, normalized.message, activity, delivery, body);
  }

  async appendThreadUserMessage(workspaceId, thread = {}, message = {}) {
    const normalized = this.normalizeThreadPair(workspaceId, thread, message);
    return this.stateStore.appendThreadUserMessage(normalized.thread, normalized.message);
  }

  async appendThreadUserMessageWithActivity(workspaceId, thread = {}, message = {}, activity = {}, delivery = {}, body = {}) {
    const normalized = this.normalizeThreadPair(workspaceId, thread, message);
    assertRecordPayload(activity, { workspaceId, kind: 'activity', id: activity.id });
    return this.stateStore.appendThreadUserMessageWithActivity(normalized.thread, normalized.message, activity, delivery, body);
  }

  async markThreadMessageDelivered(workspaceId, messageId, deliveredAt = null) {
    return this.stateStore.markThreadMessageDelivered(workspaceId, messageId, deliveredAt);
  }


  async confirmCanonicalThreadDelivery(
    workspaceId,
    messageId,
    deliveryId,
    expectedStatus,
    delivery = {},
    deliveredAt = null
  ) {
    assertRecordPayload(delivery, {
      workspaceId,
      kind: 'delivery',
      id: deliveryId
    });
    return this.stateStore.confirmCanonicalThreadDelivery(
      workspaceId,
      messageId,
      deliveryId,
      expectedStatus,
      delivery,
      deliveredAt
    );
  }


  async cancelThreadMessage(workspaceId, messageId, canceledAt = null) {
    return this.stateStore.cancelThreadMessage(workspaceId, messageId, canceledAt);
  }

  async cancelThreadDelivery(workspaceId, messageId, activityId) {
    return this.stateStore.cancelThreadDelivery(workspaceId, messageId, activityId);
  }

  normalizeThreadReply(workspaceId, threadId, replyToMessageId, reply = {}) {
    return normalizeThreadMessage({
      ...reply,
      workspaceId,
      threadId,
      parentMessageId: replyToMessageId,
      role: 'agent'
    });
  }

  async replyToThreadMessage(workspaceId, threadId, replyToMessageId, reply = {}) {
    return this.stateStore.replyToThreadMessage(
      workspaceId,
      threadId,
      replyToMessageId,
      this.normalizeThreadReply(workspaceId, threadId, replyToMessageId, reply)
    );
  }

  async replyToThreadMessageWithActivity(
    workspaceId,
    threadId,
    replyToMessageId,
    reply = {},
    activityId,
    activity = {}
  ) {
    const normalizedReply = this.normalizeThreadReply(
      workspaceId,
      threadId,
      replyToMessageId,
      reply
    );
    assertRecordPayload(activity, {
      workspaceId,
      kind: 'activity',
      id: activityId
    });
    return this.stateStore.replyToThreadMessageWithActivity(
      workspaceId,
      threadId,
      replyToMessageId,
      normalizedReply,
      activityId,
      activity
    );
  }

  async markThreadMessageRead(workspaceId, messageId, readAt = null) {
    return this.stateStore.markThreadMessageRead(workspaceId, messageId, readAt);
  }

  async markThreadMessageReadWithActivity(
    workspaceId,
    messageId,
    activityId,
    activity = {},
    readAt = null
  ) {
    assertRecordPayload(activity, {
      workspaceId,
      kind: 'activity',
      id: activityId
    });
    return this.stateStore.markThreadMessageReadWithActivity(
      workspaceId,
      messageId,
      activityId,
      activity,
      readAt
    );
  }

  async recordPromptDelivery(entry = {}) {
    return this.promptStore.recordPromptDelivery(entry);
  }

  async listPromptDeliveries(options = {}) {
    return this.promptStore.listPromptDeliveries(options);
  }

  async getPromptBody(hash) {
    return this.promptStore.getPromptBody(hash);
  }

  async latestPromptDeliveryDetail(workspaceId, sessionKey, key) {
    return this.promptStore.latestPromptDeliveryDetail(workspaceId, sessionKey, key);
  }

  async latestPromptContractVersion(workspaceId, sessionKey) {
    return this.promptStore.latestPromptContractVersion(workspaceId, sessionKey);
  }

  async upsertRecord(workspaceId, kind, record = {}) {
    assertRecordPayload(record, { workspaceId, kind, id: record.id });
    return this.stateStore.upsertRecord(workspaceId, kind, record);
  }

  async insertRecordIfAbsent(workspaceId, kind, record = {}) {
    assertRecordPayload(record, { workspaceId, kind, id: record.id });
    return this.stateStore.insertRecordIfAbsent(workspaceId, kind, record);
  }

  async claimRecord(workspaceId, kind, id, options = {}) {
    if (options.record && typeof options.record === 'object' && !Array.isArray(options.record)) {
      assertRecordPayload(options.record, { workspaceId, kind, id });
    }
    return this.stateStore.claimRecord(workspaceId, kind, id, options);
  }
}

module.exports = { Store };
