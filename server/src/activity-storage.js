'use strict';

const crypto = require('node:crypto');

const ACTIVITY_PAYLOAD_KIND = 'activity_payload';
const WORKSPACE_SNAPSHOT_KIND = 'workspace_snapshot';
const MAX_COMPACT_ACTIVITY_BYTES = 64 * 1024;

// Delivery state (status, error, sent/confirmed timestamps) is owned by the
// canonical Delivery record. It is joined at the read boundary, never stored here.
const COMPACT_ACTIVITY_FIELDS = new Set([
  'id', 'activityId', 'workspaceId', 'kind', 'position', 'payloadId', 'activityPayloadId',
  'activityType', 'protocol', 'marker', 'commandId', 'sourceCommandId',
  'title', 'executionStatus', 'status', 'rawText', 'rawHash',
  'session', 'binding', 'sessionScopeKey', 'providerId', 'sessionKey',
  // terminalExecution is a small execution ref, not a body: Gate restart
  // reconnects a running terminal command through it (v2TerminalReconnect).
  'deliveryId', 'executionId', 'terminalExecution', 'changeId', 'key', 'threadId', 'messageId',
  'replyMessageId', 'resendOfActivityId', 'resendOfDeliveryId',
  'workspaceBeforeSnapshotId', 'workspaceAfterSnapshotId', 'workspaceChanged',
  'createdAt', 'createdAtMs', 'updatedAt', 'updatedAtMs',
  'startedAt', 'startedAtMs', 'completedAt', 'completedAtMs',
  'failedAt', 'failedAtMs', 'canceledAt', 'canceledAtMs',
  'error', 'executionError', 'timeline', 'source'
]);

// `text` stays compact for the same reason as `rawText`: the claim path resolves
// project-skill mentions from it (v2ProjectSkillContextForClaim), so hiding it in
// the payload made skills depend on hydration.
const COMPACT_SOURCE_FIELDS = new Set([
  'type', 'role', 'messageId', 'messageIndex', 'codeIndex', 'blockIndex',
  'offset', 'codeTextLength', 'tabId', 'pageInstanceId', 'providerId',
  'sessionKey', 'sessionScopeKey', 'threadId', 'threadMessageId',
  'parentMessageId', 'activityId', 'deliveryId', 'reason', 'idleEpochMs',
  'idleBaseEpochMs', 'idleAfterMs', 'reminderOrdinal', 'text', 'fileNames'
]);

function activityStorageError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

function objectRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function owns(value, field) {
  return Object.prototype.hasOwnProperty.call(value, field);
}

function pickFields(value, fields) {
  const source = objectRecord(value);
  const result = {};
  for (const field of fields) {
    if (owns(source, field)) result[field] = source[field];
  }
  return result;
}

function omittedFields(value, compactFields) {
  const source = objectRecord(value);
  const result = {};
  for (const [field, item] of Object.entries(source)) {
    if (!compactFields.has(field) && item !== undefined) result[field] = item;
  }
  return result;
}

function withoutFields(value = {}, fields = []) {
  const result = { ...objectRecord(value) };
  for (const field of fields) delete result[field];
  return result;
}

function mergePayloadSection(existing, incoming, compactFields) {
  const result = { ...objectRecord(existing) };
  for (const [field, value] of Object.entries(objectRecord(incoming))) {
    if (compactFields.has(field)) {
      delete result[field];
      continue;
    }
    if (value === undefined) delete result[field];
    else result[field] = value;
  }
  return result;
}

function activityPayloadId(activityId = '') {
  const id = String(activityId || '').trim();
  if (!id) throw new Error('activityId is required.');
  return id.slice(0, 240);
}

function normalizedWorkspaceSnapshot(value = {}) {
  const snapshot = objectRecord(value);
  if (!snapshot.ok) return null;
  const fingerprint = String(snapshot.fingerprint || '').trim();
  if (!fingerprint) {
    throw activityStorageError(
      'WORKSPACE_SNAPSHOT_FINGERPRINT_MISSING',
      'Workspace snapshot fingerprint is required.',
      {},
      500
    );
  }
  return {
    ok: true,
    head: String(snapshot.head || '').trim().slice(0, 120),
    branch: String(snapshot.branch || '').trim().slice(0, 240),
    fingerprint,
    dirty: snapshot.dirty === true,
    paths: Array.isArray(snapshot.paths)
      ? snapshot.paths.map((item) => String(item || '')).filter(Boolean)
      : [],
    entries: objectRecord(snapshot.entries)
  };
}

function workspaceSnapshotId(value = {}) {
  const snapshot = normalizedWorkspaceSnapshot(value);
  if (!snapshot) return null;
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify(snapshot), 'utf8')
    .digest('hex');
  return `workspace-snapshot:${digest}`;
}

function workspaceSnapshotRecord(value = {}, metadata = {}) {
  const snapshot = normalizedWorkspaceSnapshot(value);
  if (!snapshot) return null;
  const id = workspaceSnapshotId(snapshot);
  const timestamp = metadata.updatedAt || metadata.createdAt || new Date().toISOString();
  return {
    ...snapshot,
    id,
    workspaceId: metadata.workspaceId || null,
    kind: WORKSPACE_SNAPSHOT_KIND,
    position: 0,
    createdAt: metadata.createdAt || timestamp,
    updatedAt: timestamp
  };
}

function compactActivityRecord(source = {}) {
  const activity = objectRecord(source);
  const compact = pickFields(activity, COMPACT_ACTIVITY_FIELDS);
  compact.source = Object.keys(objectRecord(activity.source)).length
    ? pickFields(activity.source, COMPACT_SOURCE_FIELDS)
    : undefined;
  if (!compact.source || !Object.keys(compact.source).length) delete compact.source;

  const deliveryId = String(compact.deliveryId || '').trim();
  if (deliveryId) compact.deliveryId = deliveryId.slice(0, 240);
  compact.activityPayloadId = String(
    compact.activityPayloadId || activityPayloadId(compact.id || compact.activityId)
  ).trim().slice(0, 240);

  const bytes = Buffer.byteLength(JSON.stringify(compact));
  if (bytes > MAX_COMPACT_ACTIVITY_BYTES) {
    throw activityStorageError(
      'ACTIVITY_COMPACT_PAYLOAD_TOO_LARGE',
      `Compact Activity exceeds ${MAX_COMPACT_ACTIVITY_BYTES} bytes.`,
      { activityId: compact.id || null, bytes, limit: MAX_COMPACT_ACTIVITY_BYTES },
      413
    );
  }
  return compact;
}

function lifecycleStorageMeta(value = {}, snapshotId = null) {
  const source = withoutFields(value, ['before']);
  if (snapshotId) source.beforeSnapshotId = snapshotId;
  else delete source.beforeSnapshotId;
  return source;
}

function changeStorageMeta(value = {}, beforeSnapshotId = null, afterSnapshotId = null) {
  const source = withoutFields(value, ['before', 'after']);
  if (beforeSnapshotId) source.beforeSnapshotId = beforeSnapshotId;
  else delete source.beforeSnapshotId;
  if (afterSnapshotId) source.afterSnapshotId = afterSnapshotId;
  else delete source.afterSnapshotId;
  return source;
}

function activityStorageParts(source = {}, currentPayload = null) {
  const activity = objectRecord(source);
  const existingPayload = objectRecord(currentPayload);
  const id = String(activity.id || activity.activityId || existingPayload.activityId || '').trim().slice(0, 240);
  const payload = {
    ...existingPayload,
    id: String(existingPayload.id || activity.activityPayloadId || activityPayloadId(id)).trim().slice(0, 240),
    activityId: id,
    workspaceId: activity.workspaceId || existingPayload.workspaceId || null,
    kind: ACTIVITY_PAYLOAD_KIND,
    position: Number.isFinite(Number(existingPayload.position))
      ? Number(existingPayload.position)
      : Number(activity.position || 0),
    createdAt: existingPayload.createdAt || activity.createdAt,
    updatedAt: activity.updatedAt || existingPayload.updatedAt
  };

  const body = { ...objectRecord(existingPayload.body) };
  for (const [field, value] of Object.entries(activity)) {
    if (
      COMPACT_ACTIVITY_FIELDS.has(field) ||
      field === 'delivery' ||
      field === 'report' ||
      field === 'workspaceLifecycle' ||
      field === 'workspaceChange'
    ) {
      delete body[field];
      continue;
    }
    if (value === undefined) delete body[field];
    else body[field] = value;
  }
  payload.body = body;
  payload.source = mergePayloadSection(existingPayload.source, activity.source, COMPACT_SOURCE_FIELDS);
  if (!Object.keys(payload.body).length) delete payload.body;
  if (!Object.keys(payload.source).length) delete payload.source;

  const snapshots = new Map();
  const snapshotMetadata = {
    workspaceId: payload.workspaceId,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt
  };

  const lifecycle = owns(activity, 'workspaceLifecycle')
    ? activity.workspaceLifecycle
    : owns(existingPayload, 'lifecycle') ? existingPayload.lifecycle : undefined;
  if (lifecycle === null) {
    payload.lifecycle = null;
  } else if (lifecycle !== undefined) {
    const lifecycleObject = objectRecord(lifecycle);
    let beforeSnapshotId = String(lifecycleObject.beforeSnapshotId || '').trim() || null;
    if (lifecycleObject.before && typeof lifecycleObject.before === 'object') {
      const snapshot = workspaceSnapshotRecord(lifecycleObject.before, snapshotMetadata);
      if (snapshot) {
        snapshots.set(snapshot.id, snapshot);
        beforeSnapshotId = snapshot.id;
      }
    }
    payload.lifecycle = lifecycleStorageMeta(lifecycleObject, beforeSnapshotId);
  }

  const change = owns(activity, 'workspaceChange')
    ? activity.workspaceChange
    : owns(existingPayload, 'change') ? existingPayload.change : undefined;
  if (change === null) {
    payload.change = null;
  } else if (change !== undefined) {
    const changeObject = objectRecord(change);
    let beforeSnapshotId = String(changeObject.beforeSnapshotId || payload.lifecycle?.beforeSnapshotId || '').trim() || null;
    let afterSnapshotId = String(changeObject.afterSnapshotId || '').trim() || null;
    if (changeObject.before && typeof changeObject.before === 'object') {
      const snapshot = workspaceSnapshotRecord(changeObject.before, snapshotMetadata);
      if (snapshot) {
        snapshots.set(snapshot.id, snapshot);
        beforeSnapshotId = snapshot.id;
      }
    }
    if (changeObject.after && typeof changeObject.after === 'object') {
      const snapshot = workspaceSnapshotRecord(changeObject.after, snapshotMetadata);
      if (snapshot) {
        snapshots.set(snapshot.id, snapshot);
        afterSnapshotId = snapshot.id;
      }
    }
    payload.change = changeStorageMeta(changeObject, beforeSnapshotId, afterSnapshotId);
  }

  const activityForStorage = { ...activity, activityPayloadId: payload.id };
  const beforeSnapshotId = String(
    payload.lifecycle?.beforeSnapshotId || payload.change?.beforeSnapshotId || activity.workspaceBeforeSnapshotId || ''
  ).trim();
  const afterSnapshotId = String(
    payload.change?.afterSnapshotId || activity.workspaceAfterSnapshotId || ''
  ).trim();
  if (beforeSnapshotId) activityForStorage.workspaceBeforeSnapshotId = beforeSnapshotId;
  if (afterSnapshotId) activityForStorage.workspaceAfterSnapshotId = afterSnapshotId;
  if (payload.change && typeof payload.change === 'object' && owns(payload.change, 'changed')) {
    activityForStorage.workspaceChanged = payload.change.changed === true;
  }

  return {
    activity: compactActivityRecord(activityForStorage),
    payload,
    snapshots: [...snapshots.values()]
  };
}

function requiredSnapshot(snapshotId, snapshots = new Map(), activity = {}) {
  const id = String(snapshotId || '').trim();
  if (!id) return null;
  const snapshot = snapshots.get(id) || null;
  if (!snapshot) {
    throw activityStorageError(
      'WORKSPACE_SNAPSHOT_MISSING',
      'Workspace snapshot is missing.',
      { activityId: activity.id || null, snapshotId: id },
      500
    );
  }
  return {
    ok: true,
    head: snapshot.head || '',
    branch: snapshot.branch || '',
    fingerprint: snapshot.fingerprint || '',
    dirty: snapshot.dirty === true,
    paths: Array.isArray(snapshot.paths) ? snapshot.paths : [],
    entries: objectRecord(snapshot.entries)
  };
}

function hydrateActivityRecord(activity = {}, payload = null, snapshots = new Map()) {
  const compact = compactActivityRecord(activity);
  const body = objectRecord(payload);
  if (!body.id || body.id !== compact.activityPayloadId || body.activityId !== compact.id) {
    throw activityStorageError(
      'ACTIVITY_PAYLOAD_MISSING',
      'Activity payload is missing or does not belong to the Activity.',
      { activityId: compact.id || null, activityPayloadId: compact.activityPayloadId || null },
      500
    );
  }

  const hydrated = { ...objectRecord(body.body), ...compact };
  const source = { ...objectRecord(body.source), ...objectRecord(compact.source) };
  if (Object.keys(source).length) hydrated.source = source;

  if (body.lifecycle && typeof body.lifecycle === 'object' && !Array.isArray(body.lifecycle)) {
    const before = requiredSnapshot(body.lifecycle.beforeSnapshotId, snapshots, compact);
    hydrated.workspaceLifecycle = {
      ...withoutFields(body.lifecycle, ['beforeSnapshotId']),
      ...(before ? { before } : {})
    };
  } else if (body.lifecycle === null) {
    hydrated.workspaceLifecycle = null;
  }

  if (body.change && typeof body.change === 'object' && !Array.isArray(body.change)) {
    const before = requiredSnapshot(body.change.beforeSnapshotId, snapshots, compact);
    const after = requiredSnapshot(body.change.afterSnapshotId, snapshots, compact);
    hydrated.workspaceChange = {
      ...withoutFields(body.change, ['beforeSnapshotId', 'afterSnapshotId']),
      ...(before ? { before } : {}),
      ...(after ? { after } : {})
    };
  } else if (body.change === null) {
    hydrated.workspaceChange = null;
  }

  Object.defineProperty(hydrated, 'toJSON', {
    enumerable: false,
    value() {
      return compactActivityRecord(this);
    }
  });
  return hydrated;
}

module.exports = {
  ACTIVITY_PAYLOAD_KIND,
  MAX_COMPACT_ACTIVITY_BYTES,
  WORKSPACE_SNAPSHOT_KIND,
  activityStorageParts,
  compactActivityRecord,
  hydrateActivityRecord,
  workspaceSnapshotId,
  workspaceSnapshotRecord
};
