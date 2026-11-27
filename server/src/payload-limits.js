'use strict';

const MAX_EVENT_PAYLOAD_BYTES = positiveInteger(
  process.env.ITERA_EVENT_PAYLOAD_MAX_BYTES,
  256 * 1024
);
const MAX_EVENT_STRING_CHARS = positiveInteger(
  process.env.ITERA_EVENT_STRING_MAX_CHARS,
  12_000
);
const MAX_EVENT_PREVIEW_CHARS = positiveInteger(
  process.env.ITERA_EVENT_PREVIEW_MAX_CHARS,
  60_000
);
const MAX_RECORD_PAYLOAD_BYTES = positiveInteger(
  process.env.ITERA_RECORD_PAYLOAD_MAX_BYTES,
  8 * 1024 * 1024
);
const MAX_RECORD_BATCH_BYTES = positiveInteger(
  process.env.ITERA_RECORD_BATCH_MAX_BYTES,
  16 * 1024 * 1024
);
const MAX_EVENT_ARRAY_ITEMS = 100;
const MAX_EVENT_OBJECT_KEYS = 100;
const MAX_EVENT_DEPTH = 10;

const EVENT_IDENTITY_KEYS = [
  'workspaceId',
  'activityId',
  'commandId',
  'deliveryId',
  'requestId',
  'projectId',
  'changeId',
  'payloadId',
  'kind',
  'status',
  'executionStatus',
  'deliveryStatus',
  'success'
];

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1024, Math.floor(parsed));
}

function storageError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = 413;
  error.details = details;
  return error;
}

function jsonText(value, label = 'payload') {
  try {
    return JSON.stringify(value ?? {});
  } catch (error) {
    const wrapped = new Error(`${label} is not JSON-serializable: ${error.message}`);
    wrapped.code = 'STORE_PAYLOAD_INVALID';
    wrapped.status = 400;
    wrapped.details = { label };
    throw wrapped;
  }
}

function jsonBytes(value, label = 'payload') {
  return Buffer.byteLength(jsonText(value, label), 'utf8');
}

function boundedText(value = '', limit = MAX_EVENT_STRING_CHARS) {
  const text = String(value || '');
  const max = Math.max(128, Number(limit) || MAX_EVENT_STRING_CHARS);
  if (text.length <= max) return text;

  const marker = `\n[... omitted ${text.length - max} chars ...]\n`;
  const available = Math.max(0, max - marker.length);
  const headLength = Math.ceil(available * 0.7);
  const tailLength = Math.floor(available - headLength);
  return `${text.slice(0, headLength)}${marker}${tailLength ? text.slice(-tailLength) : ''}`;
}

function eventIdentity(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const identity = {};
  for (const key of EVENT_IDENTITY_KEYS) {
    if (payload[key] !== undefined) identity[key] = payload[key];
  }
  return identity;
}

function compactAuditValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return boundedText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  if (Buffer.isBuffer(value)) {
    return { type: 'Buffer', bytes: value.length, omitted: true };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      type: value.constructor?.name || 'TypedArray',
      bytes: value.byteLength,
      omitted: true
    };
  }
  if (depth >= MAX_EVENT_DEPTH) return '[... maximum audit depth reached ...]';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length <= MAX_EVENT_ARRAY_ITEMS) {
        return value.map((item) => compactAuditValue(item, depth + 1, seen));
      }

      const headCount = Math.ceil(MAX_EVENT_ARRAY_ITEMS * 0.75);
      const tailCount = MAX_EVENT_ARRAY_ITEMS - headCount;
      return [
        ...value.slice(0, headCount).map((item) => compactAuditValue(item, depth + 1, seen)),
        { _iteraOmittedItems: value.length - MAX_EVENT_ARRAY_ITEMS },
        ...value.slice(-tailCount).map((item) => compactAuditValue(item, depth + 1, seen))
      ];
    }

    const entries = Object.entries(value);
    const kept = entries.slice(0, MAX_EVENT_OBJECT_KEYS);
    const compacted = Object.fromEntries(
      kept.map(([key, item]) => [key, compactAuditValue(item, depth + 1, seen)])
    );
    if (entries.length > kept.length) {
      compacted._iteraOmittedKeys = entries.length - kept.length;
    }
    return compacted;
  } finally {
    seen.delete(value);
  }
}

function compactEventPayload(type, payload = {}) {
  const normalized = payload ?? {};
  const originalText = jsonText(normalized, `event ${type || 'event'} payload`);
  const originalBytes = Buffer.byteLength(originalText, 'utf8');
  if (originalBytes <= MAX_EVENT_PAYLOAD_BYTES) return normalized;

  const identity = eventIdentity(normalized);
  const compactedPayload = {
    ...identity,
    payloadTruncated: true,
    payloadOriginalBytes: originalBytes,
    payloadMaxBytes: MAX_EVENT_PAYLOAD_BYTES,
    payload: compactAuditValue(normalized)
  };

  if (jsonBytes(compactedPayload, `compacted event ${type || 'event'} payload`) <= MAX_EVENT_PAYLOAD_BYTES) {
    return compactedPayload;
  }

  return {
    ...identity,
    payloadTruncated: true,
    payloadOriginalBytes: originalBytes,
    payloadMaxBytes: MAX_EVENT_PAYLOAD_BYTES,
    payloadPreview: boundedText(
      originalText,
      Math.min(MAX_EVENT_PREVIEW_CHARS, Math.floor(MAX_EVENT_PAYLOAD_BYTES / 2))
    )
  };
}

function assertRecordPayload(record, context = {}) {
  const bytes = jsonBytes(record, 'record payload');
  if (bytes <= MAX_RECORD_PAYLOAD_BYTES) return bytes;

  throw storageError(
    'STORE_RECORD_TOO_LARGE',
    `Record payload exceeds ${MAX_RECORD_PAYLOAD_BYTES} bytes.`,
    {
      workspaceId: context.workspaceId || null,
      kind: context.kind || null,
      id: context.id || record?.id || null,
      bytes,
      maxBytes: MAX_RECORD_PAYLOAD_BYTES
    }
  );
}

function assertRecordBatch(records = [], context = {}) {
  const list = Array.isArray(records) ? records : [];
  let bytes = 0;

  list.forEach((record, index) => {
    bytes += assertRecordPayload(record, {
      ...context,
      id: record?.id || context.id || `record-${index}`
    });
  });

  if (bytes <= MAX_RECORD_BATCH_BYTES) return bytes;
  throw storageError(
    'STORE_RECORD_BATCH_TOO_LARGE',
    `Record batch exceeds ${MAX_RECORD_BATCH_BYTES} bytes.`,
    {
      workspaceId: context.workspaceId || null,
      kind: context.kind || null,
      count: list.length,
      bytes,
      maxBytes: MAX_RECORD_BATCH_BYTES
    }
  );
}

module.exports = {
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_RECORD_BATCH_BYTES,
  MAX_RECORD_PAYLOAD_BYTES,
  assertRecordBatch,
  assertRecordPayload,
  compactEventPayload,
  jsonBytes
};
