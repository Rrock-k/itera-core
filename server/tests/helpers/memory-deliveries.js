'use strict';

const {
  DELIVERY_BODY_KIND,
  DELIVERY_KIND,
  deliveryBodyRecord,
  deliveryPayload,
  deliveryRecord,
  deliveryWithStatus
} = require('../../src/delivery-storage');

// Test-side twin of the canonical Delivery storage in postgres-state-store.js.
// `io` is the minimal record interface both test stores already expose:
//   listRecords(workspaceId, kind) -> array
//   writeRecord(workspaceId, kind, record) -> record
//   upsertActivity(workspaceId, activity) -> activity
function deliveryMethodsOverRecords(io) {
  async function bucket(workspaceId, kind) {
    return (await io.listRecords(workspaceId, kind)) || [];
  }

  async function nextPosition(workspaceId, kind) {
    return (await bucket(workspaceId, kind))
      .reduce((maximum, item) => Math.max(maximum, Number(item.position || 0)), 0) + 1;
  }

  async function readDelivery(workspaceId, deliveryId) {
    return (await bucket(workspaceId, DELIVERY_KIND))
      .find((item) => item.id === deliveryId) || null;
  }

  async function storeBody(workspaceId, rawBody) {
    const body = rawBody && rawBody.hash && rawBody.text
      ? { ...rawBody, kind: DELIVERY_BODY_KIND, workspaceId }
      : deliveryBodyRecord(rawBody?.text, { ...rawBody, workspaceId });
    const existing = (await bucket(workspaceId, DELIVERY_BODY_KIND))
      .find((item) => item.id === body.id);
    if (existing) {
      if (existing.text !== body.text) {
        const error = new Error('Immutable delivery body conflicts with an existing record.');
        error.code = 'DELIVERY_BODY_IMMUTABLE_CONFLICT';
        error.status = 409;
        throw error;
      }
      return existing;
    }
    return io.writeRecord(workspaceId, DELIVERY_BODY_KIND, body);
  }

  return {
    async createDelivery(workspaceId, rawDelivery = {}, rawBody = {}) {
      const body = await storeBody(workspaceId, rawBody);
      const delivery = deliveryRecord({ ...rawDelivery, workspaceId, bodyId: body.id });
      const existing = await readDelivery(workspaceId, delivery.id);
      if (existing) return { inserted: false, delivery: deliveryRecord(existing), body };
      const stored = deliveryRecord({
        ...delivery,
        position: Number(delivery.position) > 0
          ? Number(delivery.position)
          : await nextPosition(workspaceId, DELIVERY_KIND)
      });
      await io.writeRecord(workspaceId, DELIVERY_KIND, stored);
      return { inserted: true, delivery: stored, body };
    },

    async saveActivityWithDelivery(workspaceId, rawActivity = {}, rawDelivery = {}, rawBody = {}) {
      const body = await storeBody(workspaceId, rawBody);
      const delivery = deliveryRecord({ ...rawDelivery, workspaceId, bodyId: body.id });
      const activityId = String(rawActivity.id || '').trim();
      if (!activityId || delivery.activityId !== activityId) {
        const error = new Error('Delivery must reference the Activity saved in the same transaction.');
        error.code = 'DELIVERY_ACTIVITY_MISMATCH';
        error.status = 409;
        throw error;
      }
      const activity = await io.upsertActivity(
        workspaceId,
        { ...rawActivity, deliveryId: delivery.id }
      );
      const existing = await readDelivery(workspaceId, delivery.id);
      const stored = deliveryRecord({
        ...(existing || {}),
        ...delivery,
        position: Number(existing?.position || delivery.position || activity.position || 0)
          || await nextPosition(workspaceId, DELIVERY_KIND),
        createdAt: existing?.createdAt || delivery.createdAt || activity.createdAt,
        updatedAt: delivery.updatedAt || activity.updatedAt
      });
      await io.writeRecord(workspaceId, DELIVERY_KIND, stored);
      return { activity, delivery: stored, body };
    },

    async getDelivery(workspaceId, deliveryId) {
      const record = await readDelivery(workspaceId, deliveryId);
      return record ? deliveryRecord(record) : null;
    },

    async getDeliveryByActivityId(workspaceId, activityId) {
      const record = (await bucket(workspaceId, DELIVERY_KIND))
        .filter((item) => item.activityId === activityId)
        .sort((left, right) => String(left.updatedAt || '').localeCompare(String(right.updatedAt || '')))
        .pop() || null;
      return record ? deliveryRecord(record) : null;
    },

    async getDeliveryPayload(workspaceId, deliveryId) {
      const record = await readDelivery(workspaceId, deliveryId);
      if (!record) return null;
      const delivery = deliveryRecord(record);
      const body = (await bucket(workspaceId, DELIVERY_BODY_KIND))
        .find((item) => item.id === delivery.bodyId) || null;
      return { delivery, body, payload: deliveryPayload(delivery, body) };
    },

    async listDeliveriesByStatus(workspaceId, sessionScopeKey, statuses = []) {
      const scope = String(sessionScopeKey || '').trim();
      const wanted = (Array.isArray(statuses) ? statuses : [statuses])
        .map((value) => String(value || '').trim())
        .filter(Boolean);
      if (!scope) throw new Error('sessionScopeKey is required.');
      if (!wanted.length) return [];
      return (await bucket(workspaceId, DELIVERY_KIND))
        .filter((item) => item.sessionScopeKey === scope && wanted.includes(item.status))
        .sort((left, right) => (
          Number(left.position || 0) - Number(right.position || 0) ||
          String(left.id).localeCompare(String(right.id))
        ))
        .map((item) => deliveryRecord(item));
    },

    async updateDelivery(workspaceId, deliveryId, expectedStatus, rawDelivery = {}) {
      const current = await readDelivery(workspaceId, deliveryId);
      const expected = String(expectedStatus || '').trim();
      if (!current || (expected && current.status !== expected)) return null;
      const next = deliveryRecord({
        ...current,
        ...rawDelivery,
        id: deliveryId,
        workspaceId,
        position: current.position,
        createdAt: current.createdAt
      });
      await io.writeRecord(workspaceId, DELIVERY_KIND, next);
      return next;
    },

    async claimNextDelivery(workspaceId, sessionScopeKey, options = {}) {
      const scope = String(sessionScopeKey || '').trim();
      if (!scope) throw new Error('sessionScopeKey is required.');
      const nowMs = Number(options.nowMs) || Date.now();
      const leaseMs = Math.max(1000, Number(options.leaseMs) || 120000);
      const claimedBy = String(options.claimedBy || 'unknown').trim().slice(0, 200);
      const candidate = (await bucket(workspaceId, DELIVERY_KIND))
        .filter((item) => item.sessionScopeKey === scope)
        .filter((item) => (
          (item.status === 'pending' && (!Number(item.retryAtMs || 0) || Number(item.retryAtMs) <= nowMs)) ||
          (item.status === 'blocked' && item.retryRequested === true)
        ))
        .sort((left, right) => (
          (left.activityType === 'thread-message' ? 0 : 1) - (right.activityType === 'thread-message' ? 0 : 1) ||
          (Number.isFinite(Number(left.priority)) ? Number(left.priority) : 100) -
            (Number.isFinite(Number(right.priority)) ? Number(right.priority) : 100) ||
          Number(left.position || 0) - Number(right.position || 0) ||
          String(left.updatedAt || '').localeCompare(String(right.updatedAt || '')) ||
          String(left.id).localeCompare(String(right.id))
        ))[0] || null;
      if (!candidate) return null;
      const current = deliveryRecord(candidate);
      const next = deliveryWithStatus(current, 'sending', {
        claimedBy,
        claimedAt: new Date(nowMs).toISOString(),
        claimUntilMs: nowMs + leaseMs,
        retryingBlocked: current.status === 'blocked',
        nowMs
      });
      await io.writeRecord(workspaceId, DELIVERY_KIND, next);
      const body = (await bucket(workspaceId, DELIVERY_BODY_KIND))
        .find((item) => item.id === next.bodyId) || null;
      return { delivery: next, body, payload: deliveryPayload(next, body) };
    },

    async recoverExpiredDeliveryClaims(workspaceId, nowMs = Date.now()) {
      const safeNowMs = Number(nowMs) || Date.now();
      const recovered = [];
      for (const item of await bucket(workspaceId, DELIVERY_KIND)) {
        if (item.status !== 'sending') continue;
        if (Number(item.claimUntilMs || 0) > safeNowMs) continue;
        const next = deliveryWithStatus(deliveryRecord(item), 'pending', {
          nowMs: safeNowMs,
          retryCode: 'DELIVERY_CLAIM_EXPIRED'
        });
        await io.writeRecord(workspaceId, DELIVERY_KIND, next);
        recovered.push(next);
      }
      return recovered;
    }
  };
}

// Convenience wrapper for the hand-rolled mocks that keep records in one
// Map keyed `${workspaceId}:${kind}`.
function memoryDeliveryStore(records, options = {}) {
  function bucketKey(workspaceId, kind) {
    return `${workspaceId}:${kind}`;
  }
  return deliveryMethodsOverRecords({
    async listRecords(workspaceId, kind) {
      return records.get(bucketKey(workspaceId, kind)) || [];
    },
    async writeRecord(workspaceId, kind, record) {
      const key = bucketKey(workspaceId, kind);
      const items = records.get(key) || [];
      records.set(key, [...items.filter((item) => item.id !== record.id), record]);
      return record;
    },
    upsertActivity: typeof options.upsertActivity === 'function'
      ? options.upsertActivity
      : async (workspaceId, activity) => {
        const key = bucketKey(workspaceId, 'activity');
        const items = records.get(key) || [];
        const existing = items.find((item) => item.id === activity.id) || null;
        const saved = existing ? { ...existing, ...activity } : { ...activity };
        records.set(key, [...items.filter((item) => item.id !== activity.id), saved]);
        return saved;
      }
  });
}

module.exports = { deliveryMethodsOverRecords, memoryDeliveryStore };

// Activity split + hydration, mirroring writeActivityRecordTx/hydrateActivityRecordTx
// in postgres-state-store.js. Test doubles must round-trip through the same shape
// as production, otherwise they hide fields the compact allowlist drops.
const {
  ACTIVITY_PAYLOAD_KIND,
  WORKSPACE_SNAPSHOT_KIND,
  activityStorageParts,
  hydrateActivityRecord
} = require('../../src/activity-storage');

function memoryActivityStore(records) {
  function bucket(workspaceId, kind) {
    return records.get(`${workspaceId}:${kind}`) || [];
  }

  function write(workspaceId, kind, record) {
    const key = `${workspaceId}:${kind}`;
    const items = bucket(workspaceId, kind);
    records.set(key, [...items.filter((item) => item.id !== record.id), record]);
    return record;
  }

  function snapshotMap(workspaceId) {
    return new Map(bucket(workspaceId, WORKSPACE_SNAPSHOT_KIND).map((item) => [item.id, item]));
  }

  return {
    // Splits an incoming Activity into its compact record + payload + snapshots.
    writeActivity(workspaceId, incoming = {}) {
      const id = String(incoming.id || '').trim();
      const existingActivity = bucket(workspaceId, 'activity').find((item) => item.id === id) || null;
      const existingPayload = bucket(workspaceId, ACTIVITY_PAYLOAD_KIND)
        .find((item) => item.activityId === id) || null;
      const merged = existingActivity
        ? { ...this.hydrate(workspaceId, existingActivity), ...incoming }
        : incoming;
      const parts = activityStorageParts(merged, existingPayload);
      for (const snapshot of parts.snapshots) {
        write(workspaceId, WORKSPACE_SNAPSHOT_KIND, snapshot);
      }
      write(workspaceId, ACTIVITY_PAYLOAD_KIND, parts.payload);
      const stored = {
        ...parts.activity,
        workspaceId,
        kind: 'activity',
        position: Number(existingActivity?.position || incoming.position || 0)
      };
      write(workspaceId, 'activity', stored);
      return this.hydrate(workspaceId, stored);
    },

    hydrate(workspaceId, activity) {
      if (!activity) return activity;
      const payload = bucket(workspaceId, ACTIVITY_PAYLOAD_KIND)
        .find((item) => item.activityId === activity.id) || null;
      if (!payload) return activity;
      return hydrateActivityRecord(activity, payload, snapshotMap(workspaceId));
    },

    hydrateAll(workspaceId, items = []) {
      return items.map((item) => this.hydrate(workspaceId, item));
    }
  };
}

module.exports.memoryActivityStore = memoryActivityStore;
