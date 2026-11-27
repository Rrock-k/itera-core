'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./util');

const OPERATION_KIND = 'runtime_operation';
const OPERATION_TYPES = new Set([
  'files.list',
  'files.read',
  'files.readBinary',
  'files.write',
  'files.delete',
  'process.exec'
]);
const DEFAULT_OPERATION_TIMEOUT_MS = 60_000;
const DEFAULT_OPERATION_POLL_MS = 50;
const DEFAULT_OPERATION_LEASE_MS = 5_000;
const PROCESS_OPERATION_GRACE_MS = 15_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function operationRecordId() {
  return `workspace-operation:${Date.now().toString(36)}:${crypto.randomBytes(8).toString('hex')}`;
}

function operationRecord(workspace = {}, type = '', request = {}, options = {}) {
  const workspaceId = String(workspace.id || workspace.workspaceId || '').trim();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  return {
    id: String(options.operationId || '').trim() || operationRecordId(),
    schema: 'itera.workspace-operation.v1',
    workspaceId,
    target: 'webcontainer',
    type,
    status: 'queued',
    request: request && typeof request === 'object' && !Array.isArray(request) ? request : {},
    result: null,
    error: null,
    claimedBy: null,
    claimedAt: null,
    claimUntilMs: null,
    attempt: 0,
    createdAtMs: nowMs,
    createdAt: now,
    updatedAtMs: nowMs,
    updatedAt: now
  };
}

function publicOperation(record = {}) {
  return {
    id: record.id || null,
    schema: record.schema || 'itera.workspace-operation.v1',
    workspaceId: record.workspaceId || null,
    target: record.target || 'webcontainer',
    type: record.type || null,
    status: record.status || null,
    request: record.request || {},
    result: record.result ?? null,
    error: record.error || null,
    claimedBy: record.claimedBy || null,
    claimedAt: record.claimedAt || null,
    claimUntilMs: Number(record.claimUntilMs || 0) || null,
    attempt: Number(record.attempt || 0) || 0,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null
  };
}

function operationPatch(record = {}, patch = {}) {
  const nowMs = Date.now();
  return {
    ...record,
    ...patch,
    updatedAtMs: nowMs,
    updatedAt: new Date(nowMs).toISOString()
  };
}

function operationFailure(record = {}, message = '', code = 'WEBCONTAINER_OPERATION_FAILED') {
  return operationPatch(record, {
    status: 'failed',
    result: null,
    error: {
      code,
      message: String(message || 'WebContainer workspace operation failed.').slice(0, 1000)
    },
    claimUntilMs: null
  });
}

function operationReplaySafe(record = {}) {
  return String(record.type || '') !== 'process.exec';
}

function operationCompletionTimeoutMs(record = {}, fallbackMs = DEFAULT_OPERATION_TIMEOUT_MS) {
  if (String(record.type || '') !== 'process.exec') return fallbackMs;
  const commandTimeoutMs = Math.max(1_000, Number(record.request?.timeoutMs || 120_000) || 120_000);
  return Math.max(fallbackMs, commandTimeoutMs + PROCESS_OPERATION_GRACE_MS);
}

function operationClaimLeaseMs(record = {}, fallbackMs = DEFAULT_OPERATION_LEASE_MS) {
  if (String(record.type || '') !== 'process.exec') return fallbackMs;
  return operationCompletionTimeoutMs(record, fallbackMs);
}

function createWebContainerOperationBroker(options = {}) {
  const store = options.store;
  if (!store || typeof store.listRecords !== 'function' || typeof store.patchRecords !== 'function') {
    throw new HttpError(
      500,
      'Store with listRecords and patchRecords is required for WebContainer operations.',
      undefined,
      'RUNTIME_OPERATION_STORE_MISSING'
    );
  }

  function requireAtomicClaims() {
    if (typeof store.claimRecord !== 'function') {
      throw new HttpError(
        500,
        'Store claimRecord is required for WebContainer operation claims.',
        undefined,
        'RUNTIME_OPERATION_CLAIM_STORE_MISSING'
      );
    }
  }

  const timeoutMs = Math.max(1_000, Number(options.timeoutMs || DEFAULT_OPERATION_TIMEOUT_MS) || DEFAULT_OPERATION_TIMEOUT_MS);
  const pollMs = Math.max(10, Number(options.pollMs || DEFAULT_OPERATION_POLL_MS) || DEFAULT_OPERATION_POLL_MS);
  const leaseMs = Math.max(1_000, Number(options.leaseMs || DEFAULT_OPERATION_LEASE_MS) || DEFAULT_OPERATION_LEASE_MS);

  async function records(workspace) {
    return store.listRecords(workspace.id, OPERATION_KIND);
  }

  async function find(workspace, operationId) {
    return (await records(workspace)).find((item) => item.id === operationId) || null;
  }

  async function request(workspace, type, requestPayload = {}, requestOptions = {}) {
    requireAtomicClaims();
    const normalizedType = String(type || '').trim();
    if (!OPERATION_TYPES.has(normalizedType)) {
      throw new HttpError(
        400,
        `Unsupported WebContainer workspace operation: ${normalizedType || '(missing)'}.`,
        { supportedTypes: [...OPERATION_TYPES] },
        'RUNTIME_OPERATION_UNSUPPORTED'
      );
    }

    const operationId = String(requestOptions.operationId || '').trim();
    let record = operationId ? await find(workspace, operationId) : null;
    if (record) {
      const expectedExecutionId = String(requestPayload.executionId || '').trim();
      const existingExecutionId = String(record.request?.executionId || '').trim();
      if (record.type !== normalizedType || (expectedExecutionId && existingExecutionId && expectedExecutionId !== existingExecutionId)) {
        throw new HttpError(
          409,
          'WebContainer operation id is already used for a different execution.',
          { workspaceId: workspace.id, operationId, type: record.type },
          'RUNTIME_OPERATION_ID_CONFLICT'
        );
      }
    } else {
      if (requestOptions.resumeOnly === true) {
        throw new HttpError(
          409,
          'WebContainer process execution is no longer present in Gate state and will not be restarted.',
          { workspaceId: workspace.id, operationId: operationId || null },
          'WEBCONTAINER_PROCESS_LOST'
        );
      }
      record = operationRecord(workspace, normalizedType, requestPayload, { operationId });
      await store.patchRecords(workspace.id, OPERATION_KIND, { upsert: [record], removeIds: [] });
    }

    const queuedDeadline = Date.now() + timeoutMs;
    const completionDeadline = Date.now() + operationCompletionTimeoutMs(record, timeoutMs);

    while (Date.now() < completionDeadline) {
      const current = await find(workspace, record.id);
      if (!current) {
        throw new HttpError(
          500,
          'WebContainer workspace operation disappeared from Gate state.',
          { workspaceId: workspace.id, operationId: record.id },
          'RUNTIME_OPERATION_MISSING'
        );
      }
      if (current.status === 'completed') {
        const result = current.result;
        if (normalizedType === 'files.readBinary') {
          await store.patchRecords(workspace.id, OPERATION_KIND, { upsert: [], removeIds: [current.id] });
        }
        return result;
      }
      if (current.status === 'failed') {
        throw new HttpError(
          502,
          current.error?.message || 'WebContainer workspace operation failed.',
          { workspaceId: workspace.id, operation: publicOperation(current) },
          current.error?.code || 'WEBCONTAINER_OPERATION_FAILED'
        );
      }
      if (current.status === 'queued' && Date.now() >= queuedDeadline) break;
      await sleep(pollMs);
    }

    const current = await find(workspace, record.id);
    const processLost = normalizedType === 'process.exec' && current?.status === 'running';
    const failureCode = processLost ? 'WEBCONTAINER_PROCESS_LOST' : 'WEBCONTAINER_RUNTIME_UNAVAILABLE';
    const failureMessage = processLost
      ? 'Browser WebContainer process did not report a durable result and will not be restarted automatically.'
      : 'No live browser WebContainer owner completed the workspace operation before timeout.';
    if (current && ['queued', 'running'].includes(current.status)) {
      await store.claimRecord(workspace.id, OPERATION_KIND, current.id, {
        expectedField: 'status',
        expectedValue: current.status,
        record: operationFailure(current, failureMessage, failureCode)
      }).catch(() => null);
    }

    throw new HttpError(
      503,
      processLost ? 'WebContainer process execution was lost.' : 'WebContainer workspace runtime is unavailable.',
      { workspaceId: workspace.id, operationId: record.id, timeoutMs: operationCompletionTimeoutMs(record, timeoutMs) },
      failureCode
    );
  }

  async function claim(workspace, clientId = '') {
    const claimant = String(clientId || '').trim().slice(0, 200);
    if (!claimant) return null;

    const nowMs = Date.now();
    const items = (await records(workspace))
      .filter((item) => OPERATION_TYPES.has(String(item.type || '')))
      .sort((left, right) => Number(left.createdAtMs || 0) - Number(right.createdAtMs || 0));
    const claimable = items.some((item) => (
      item.status === 'queued' ||
      (item.status === 'running' && Number(item.claimUntilMs || 0) <= nowMs)
    ));
    if (!claimable) return null;
    requireAtomicClaims();

    for (const item of items) {
      if (item.status !== 'running' || Number(item.claimUntilMs || 0) > nowMs) continue;
      if (!operationReplaySafe(item)) {
        await store.claimRecord(workspace.id, OPERATION_KIND, item.id, {
          expectedField: 'status',
          expectedValue: 'running',
          record: operationFailure(
            item,
            'Browser owner lease expired during a non-replayable process execution; the command will not be restarted.',
            'WEBCONTAINER_PROCESS_LOST'
          )
        }).catch(() => null);
        continue;
      }
      await store.claimRecord(workspace.id, OPERATION_KIND, item.id, {
        expectedField: 'status',
        expectedValue: 'running',
        record: operationPatch(item, {
          status: 'queued',
          claimedBy: null,
          claimedAt: null,
          claimUntilMs: null
        })
      }).catch(() => null);
    }

    const refreshed = (await records(workspace))
      .filter((item) => item.status === 'queued' && OPERATION_TYPES.has(String(item.type || '')))
      .sort((left, right) => Number(left.createdAtMs || 0) - Number(right.createdAtMs || 0));

    for (const item of refreshed) {
      const claimedAt = new Date().toISOString();
      const claimed = await store.claimRecord(workspace.id, OPERATION_KIND, item.id, {
        expectedField: 'status',
        expectedValue: 'queued',
        record: operationPatch(item, {
          status: 'running',
          claimedBy: claimant,
          claimedAt,
          claimUntilMs: Date.now() + operationClaimLeaseMs(item, leaseMs),
          attempt: Number(item.attempt || 0) + 1,
          error: null
        })
      });
      if (claimed) return publicOperation(claimed);
    }

    return null;
  }

  async function report(workspace, report = {}, reportOptions = {}) {
    requireAtomicClaims();
    const operationId = String(report.operationId || report.id || '').trim();
    const clientId = String(report.clientId || report.controllerId || '').trim().slice(0, 200);
    if (!operationId) {
      throw new HttpError(400, 'operationId is required.', undefined, 'RUNTIME_OPERATION_ID_REQUIRED');
    }

    const current = await find(workspace, operationId);
    if (!current) {
      throw new HttpError(
        404,
        'WebContainer workspace operation was not found.',
        { workspaceId: workspace.id, operationId },
        'RUNTIME_OPERATION_NOT_FOUND'
      );
    }
    if (current.status !== 'running') {
      throw new HttpError(
        409,
        `WebContainer workspace operation is not running: ${current.status || '(missing)'}.`,
        { workspaceId: workspace.id, operation: publicOperation(current) },
        'RUNTIME_OPERATION_NOT_RUNNING'
      );
    }
    if (current.claimedBy && clientId !== current.claimedBy) {
      throw new HttpError(
        409,
        'WebContainer workspace operation report came from a different browser owner.',
        { expectedClientId: current.claimedBy, reportedClientId: clientId || null },
        'RUNTIME_OPERATION_CLIENT_MISMATCH'
      );
    }

    const failed = report.ok === false || String(report.status || '').toLowerCase() === 'failed';
    if (!failed && typeof reportOptions.beforeComplete === 'function') {
      await reportOptions.beforeComplete(publicOperation(current));
    }
    const next = failed
      ? operationFailure(
          current,
          report.error?.message || report.error || 'WebContainer workspace operation failed.',
          report.error?.code || report.code || 'WEBCONTAINER_OPERATION_FAILED'
        )
      : operationPatch(current, {
          status: 'completed',
          result: report.result ?? null,
          error: null,
          claimUntilMs: null
        });

    const saved = await store.claimRecord(workspace.id, OPERATION_KIND, current.id, {
      expectedField: 'status',
      expectedValue: 'running',
      record: next
    });
    if (!saved) {
      throw new HttpError(
        409,
        'WebContainer workspace operation changed before the report was applied.',
        { workspaceId: workspace.id, operationId },
        'RUNTIME_OPERATION_CONFLICT'
      );
    }
    return publicOperation(saved);
  }

  return {
    request,
    claim,
    report
  };
}

module.exports = {
  DEFAULT_OPERATION_LEASE_MS,
  DEFAULT_OPERATION_POLL_MS,
  DEFAULT_OPERATION_TIMEOUT_MS,
  OPERATION_KIND,
  OPERATION_TYPES,
  PROCESS_OPERATION_GRACE_MS,
  createWebContainerOperationBroker,
  publicOperation
};
