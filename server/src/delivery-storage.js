'use strict';

const crypto = require('node:crypto');

const DELIVERY_KIND = 'delivery';
const DELIVERY_BODY_KIND = 'delivery_body';
const DELIVERY_ID_PREFIX = 'delivery:';
const DELIVERY_STATUSES = new Set(['pending', 'sending', 'sent', 'confirmed', 'blocked', 'failed']);
const ACTIVE_DELIVERY_STATUSES = new Set(['pending', 'sending', 'blocked']);

function objectRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function cleanString(value, maximum = 240) {
  return String(value || '').trim().slice(0, maximum);
}

function deliveryStorageError(code, message, details = {}, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

function bodyHash(text = '') {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function deliveryBodyRecord(text = '', metadata = {}) {
  const bodyText = String(text || '').trim();
  if (!bodyText) {
    throw deliveryStorageError('DELIVERY_BODY_EMPTY', 'Delivery body text is required.', {}, 422);
  }
  const hash = bodyHash(bodyText);
  const timestamp = metadata.updatedAt || metadata.createdAt || new Date().toISOString();
  return {
    id: `delivery-body:${hash}`,
    workspaceId: metadata.workspaceId || null,
    kind: DELIVERY_BODY_KIND,
    text: bodyText,
    hash,
    chars: bodyText.length,
    bytes: Buffer.byteLength(bodyText, 'utf8'),
    position: Number(metadata.position || 0),
    createdAt: metadata.createdAt || timestamp,
    updatedAt: timestamp
  };
}

function canonicalFiles(files = []) {
  const result = [];
  for (const value of Array.isArray(files) ? files : []) {
    const file = objectRecord(value);
    const encoding = cleanString(file.encoding, 80);
    if (!encoding || encoding === 'text' || encoding === 'base64') {
      throw deliveryStorageError(
        'DELIVERY_FILE_NOT_SERVER_OWNED',
        'Delivery files must be server-owned references.',
        { fileName: cleanString(file.fileName || file.name, 240), encoding: encoding || null },
        422
      );
    }
    if (Object.prototype.hasOwnProperty.call(file, 'content') || Object.prototype.hasOwnProperty.call(file, 'contentBase64')) {
      throw deliveryStorageError(
        'DELIVERY_FILE_INLINE_CONTENT_FORBIDDEN',
        'Delivery files cannot contain inline content.',
        { fileName: cleanString(file.fileName || file.name, 240), encoding },
        422
      );
    }
    result.push({ ...file, encoding });
  }
  return result;
}

function deliveryIdForActivity(activityId) {
  const id = cleanString(activityId);
  if (!id) {
    throw deliveryStorageError(
      'DELIVERY_ACTIVITY_REQUIRED',
      'Delivery activityId is required.',
      {},
      400
    );
  }
  return `${DELIVERY_ID_PREFIX}${id}`;
}

function deliveryRecord(source = {}, metadata = {}) {
  const record = objectRecord(source);
  const activityId = cleanString(record.activityId);
  if (!activityId) throw deliveryStorageError('DELIVERY_ACTIVITY_REQUIRED', 'Delivery activityId is required.', {}, 400);
  const id = deliveryIdForActivity(activityId);
  const declaredId = cleanString(record.id || record.deliveryId);
  if (declaredId && declaredId !== id) {
    throw deliveryStorageError(
      'DELIVERY_ID_SCHEME_INVALID',
      'Delivery id must be derived from its Activity id.',
      { deliveryId: declaredId, activityId, expectedDeliveryId: id },
      400
    );
  }
  const sessionScopeKey = cleanString(record.sessionScopeKey, 120);
  const bodyId = cleanString(record.bodyId);
  const status = cleanString(record.status, 40);
  if (!sessionScopeKey) throw deliveryStorageError('DELIVERY_SESSION_SCOPE_REQUIRED', 'Delivery sessionScopeKey is required.', { deliveryId: id }, 400);
  if (!bodyId) throw deliveryStorageError('DELIVERY_BODY_REQUIRED', 'Delivery bodyId is required.', { deliveryId: id }, 400);
  if (!DELIVERY_STATUSES.has(status)) {
    throw deliveryStorageError('DELIVERY_STATUS_UNSUPPORTED', `Unsupported delivery status: ${status || '(missing)'}.`, { deliveryId: id }, 400);
  }
  const timestamp = record.updatedAt || metadata.updatedAt || record.createdAt || metadata.createdAt || new Date().toISOString();
  return {
    id,
    activityId,
    workspaceId: record.workspaceId || metadata.workspaceId || null,
    kind: DELIVERY_KIND,
    sessionScopeKey,
    status,
    bodyId,
    files: canonicalFiles(record.files),
    confirmNeedles: (Array.isArray(record.confirmNeedles) ? record.confirmNeedles : [])
      .map((value) => cleanString(value, 500)).filter(Boolean),
    deployPlan: Array.isArray(record.deployPlan) ? record.deployPlan : [],
    priority: Number.isFinite(Number(record.priority)) ? Number(record.priority) : 100,
    activityType: cleanString(record.activityType, 120) || null,
    sourceDeliveryId: cleanString(record.sourceDeliveryId || record.resendOfDeliveryId) || null,
    attempt: Math.max(0, Number(record.attempt || 0) || 0),
    claimedBy: cleanString(record.claimedBy, 200) || null,
    claimedAt: record.claimedAt || null,
    claimUntilMs: Number(record.claimUntilMs || 0) || null,
    retryRequested: record.retryRequested === true,
    retryingBlocked: record.retryingBlocked === true,
    retryAtMs: Number(record.retryAtMs || 0) || null,
    retryCode: cleanString(record.retryCode, 200) || null,
    code: cleanString(record.code, 200) || null,
    error: cleanString(record.error, 1000) || null,
    sentAt: record.sentAt || record.deliveredAt || null,
    confirmedAt: record.confirmedAt || null,
    position: Number(record.position || metadata.position || 0),
    createdAt: record.createdAt || metadata.createdAt || timestamp,
    updatedAt: timestamp
  };
}

function deliveryPayload(delivery = {}, body = {}) {
  const record = deliveryRecord(delivery);
  const bodyRecord = objectRecord(body);
  if (bodyRecord.id !== record.bodyId || bodyRecord.kind !== DELIVERY_BODY_KIND) {
    throw deliveryStorageError(
      'DELIVERY_BODY_MISMATCH',
      'Delivery body is missing or does not belong to the delivery.',
      { deliveryId: record.id, bodyId: record.bodyId },
      500
    );
  }
  const text = String(bodyRecord.text || '').trim();
  if (!text) throw deliveryStorageError('DELIVERY_BODY_EMPTY', 'Delivery body text is empty.', { deliveryId: record.id }, 500);
  return {
    deliveryId: record.id,
    activityId: record.activityId,
    text,
    files: record.files,
    confirmNeedles: record.confirmNeedles,
    deployPlan: record.deployPlan
  };
}

function deliveryWithStatus(delivery = {}, status = '', patch = {}) {
  const current = deliveryRecord(delivery);
  const normalizedStatus = cleanString(status, 40);
  if (!DELIVERY_STATUSES.has(normalizedStatus)) {
    throw deliveryStorageError('DELIVERY_STATUS_UNSUPPORTED', `Unsupported delivery status: ${normalizedStatus || '(missing)'}.`, { deliveryId: current.id }, 400);
  }
  const nowMs = Number(patch.nowMs || Date.now());
  const now = patch.now || new Date(nowMs).toISOString();
  const next = {
    ...current,
    status: normalizedStatus,
    updatedAt: now,
    claimedBy: normalizedStatus === 'sending'
      ? cleanString(patch.claimedBy || patch.consumerId || 'unknown', 200)
      : ['pending', 'blocked'].includes(normalizedStatus) ? null : current.claimedBy,
    claimedAt: normalizedStatus === 'sending'
      ? patch.claimedAt || now
      : ['pending', 'blocked'].includes(normalizedStatus) ? null : current.claimedAt,
    claimUntilMs: normalizedStatus === 'sending'
      ? Number(patch.claimUntilMs || 0) || null
      : ['pending', 'blocked'].includes(normalizedStatus) ? null : current.claimUntilMs,
    attempt: normalizedStatus === 'sending' ? current.attempt + 1 : current.attempt,
    retryRequested: normalizedStatus === 'blocked' ? patch.retryRequested === true : false,
    retryingBlocked: normalizedStatus === 'sending' && patch.retryingBlocked === true,
    retryAtMs: normalizedStatus === 'pending' ? Number(patch.retryAtMs || 0) || null : null,
    retryCode: normalizedStatus === 'pending' ? cleanString(patch.retryCode, 200) || null : null,
    code: normalizedStatus === 'blocked'
      ? cleanString(patch.code || current.code || 'DELIVERY_BLOCKED', 200)
      : normalizedStatus === 'sending' && patch.retryingBlocked === true
        ? current.code
        : normalizedStatus === 'failed'
          ? cleanString(patch.code || current.code || 'DELIVERY_FATAL', 200)
          : null,
    error: normalizedStatus === 'blocked'
      ? cleanString(patch.error || patch.detail || current.error || 'Delivery is blocked.', 1000)
      : normalizedStatus === 'sending' && patch.retryingBlocked === true
        ? current.error
        : normalizedStatus === 'failed'
          ? cleanString(patch.error || patch.detail || 'Delivery failed.', 1000)
          : null,
    sentAt: ['sent', 'confirmed'].includes(normalizedStatus) ? patch.sentAt || patch.deliveredAt || current.sentAt || now : current.sentAt,
    confirmedAt: normalizedStatus === 'confirmed' ? patch.confirmedAt || current.confirmedAt || now : current.confirmedAt
  };
  return deliveryRecord(next);
}

function retryableDeliveryFailure(delivery = {}, patch = {}) {
  const current = deliveryRecord(delivery);
  const code = cleanString(patch.code || 'DELIVERY_RETRYABLE', 200);
  const backoff = [1000, 5000, 15000, 60000];
  const maxAttempts = backoff.length + 1;
  const attempt = Math.max(1, current.attempt);
  if (attempt >= maxAttempts && code === 'DELIVERY_ATTACHMENT_REJECTED') {
    return deliveryWithStatus(current, 'blocked', {
      ...patch,
      code,
      error: patch.error || patch.detail || 'Attachment delivery exhausted its attempts.'
    });
  }
  if (attempt >= maxAttempts) {
    return deliveryWithStatus(current, 'failed', {
      ...patch,
      code,
      error: patch.error || patch.detail || 'Retryable delivery exhausted its attempts.'
    });
  }
  return deliveryWithStatus(current, 'pending', {
    ...patch,
    retryAtMs: Number(patch.nowMs || Date.now()) + backoff[Math.min(attempt - 1, backoff.length - 1)],
    retryCode: code
  });
}

module.exports = {
  ACTIVE_DELIVERY_STATUSES,
  DELIVERY_BODY_KIND,
  DELIVERY_ID_PREFIX,
  DELIVERY_KIND,
  DELIVERY_STATUSES,
  bodyHash,
  canonicalFiles,
  deliveryBodyRecord,
  deliveryIdForActivity,
  deliveryPayload,
  deliveryRecord,
  deliveryStorageError,
  deliveryWithStatus,
  retryableDeliveryFailure
};
