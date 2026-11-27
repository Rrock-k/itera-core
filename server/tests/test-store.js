'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Store: ProductionStore } = require('../src/store');
const { SqliteTestStateStore } = require('./sqlite-test-state-store');
const { SqliteTestPromptStore } = require('./sqlite-test-prompt-store');

function cleanLimit(value, fallback = 120, maximum = 500) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), maximum));
}

function activityRefs(payload = {}) {
  return new Set([
    payload?.activityId,
    payload?.commandId,
    payload?.deliveryId,
    payload?.activity?.id,
    payload?.activity?.activityId,
    payload?.activity?.commandId,
    payload?.activity?.delivery?.id,
    payload?.activity?.deliveryId
  ].map((value) => String(value || '').trim()).filter(Boolean));
}

class TestEventStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'test-events.jsonl');
    this.events = [];
    this.nextId = 1;
  }

  async init() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (fs.existsSync(this.filePath)) {
      this.events = fs.readFileSync(this.filePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }
    this.nextId = this.events.reduce(
      (maximum, event) => Math.max(maximum, Number(event.id) || 0),
      0
    ) + 1;
    return this;
  }

  async appendEvent(type, payload = {}, workspaceId = null) {
    const event = {
      id: this.nextId++,
      type: String(type || 'event'),
      payload: payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {},
      workspaceId: workspaceId || null,
      at: new Date().toISOString()
    };
    this.events.push(event);
    fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    return event;
  }

  async eventsAfter(after = 0, { workspaceId, before, limit } = {}) {
    const threshold = Math.max(0, Number(after) || 0);
    const beforeId = Math.max(0, Number(before) || 0);
    const safeLimit = cleanLimit(limit);
    const scoped = Boolean(workspaceId);
    const source = this.events.filter(
      (event) => !scoped || event.workspaceId === workspaceId
    );
    let direction = 'recent';
    let rows;

    if (beforeId > 0) {
      direction = 'before';
      rows = source
        .filter((event) => event.id < beforeId)
        .sort((left, right) => right.id - left.id);
    } else if (threshold > 0) {
      direction = 'after';
      rows = source
        .filter((event) => event.id > threshold)
        .sort((left, right) => left.id - right.id);
    } else {
      rows = source.slice().sort((left, right) => right.id - left.id);
    }

    const hasMore = rows.length > safeLimit;
    const pageRows = rows.slice(0, safeLimit);
    const events = direction === 'after' ? pageRows : pageRows.reverse();
    const firstEvent = events[0] || null;
    const lastEvent = events[events.length - 1] || null;
    const lastEventId = this.events.reduce(
      (maximum, event) => Math.max(maximum, event.id),
      0
    );

    return {
      events,
      lastEventId,
      limit: safeLimit,
      after: threshold || null,
      before: beforeId || null,
      hasMore,
      hasMoreBefore: direction === 'after' ? false : hasMore,
      hasMoreAfter: direction === 'after' ? hasMore : false,
      nextBefore: hasMore && firstEvent ? firstEvent.id : null,
      nextAfter: lastEvent ? lastEvent.id : threshold
    };
  }

  async listEventsMatchingActivityIds(
    workspaceId,
    ids = [],
    { scanLimit = 5000, limit = 2000 } = {}
  ) {
    const safeWorkspaceId = String(workspaceId || '').trim();
    if (!safeWorkspaceId) throw new Error('workspaceId is required.');
    const wanted = new Set((Array.isArray(ids) ? ids : [])
      .map((value) => String(value || '').trim())
      .filter(Boolean));
    if (!wanted.size) return [];

    const safeScanLimit = cleanLimit(scanLimit, 5000, 50000);
    const safeLimit = cleanLimit(limit, 2000, 10000);
    return this.events
      .filter((event) => event.workspaceId === safeWorkspaceId)
      .sort((left, right) => right.id - left.id)
      .slice(0, safeScanLimit)
      .filter((event) => (
        [...activityRefs(event.payload)].some((id) => wanted.has(id))
      ))
      .slice(0, safeLimit)
      .sort((left, right) => left.id - right.id);
  }

  async close() {}
}

class Store extends ProductionStore {
  constructor(dataDir) {
    const stateStore = new SqliteTestStateStore(dataDir);
    super(dataDir, {
      eventStore: new TestEventStore(dataDir),
      stateStore,
      promptStore: new SqliteTestPromptStore(stateStore)
    });
    this.db = stateStore.sqliteStore;
  }
}

module.exports = { Store, TestEventStore };
