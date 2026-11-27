'use strict';

const { HttpError } = require('./util');

const CONTROL_WORKSPACE_ID = '__gate__';
const HOST_COMMAND_KIND = 'host_command';
const HOST_COMMAND_TYPE = 'runner.ensure';
const DEFAULT_LEASE_MS = 4 * 60 * 1000;
const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function runnerServiceForWorkspace(workspaceId = '') {
  const id = String(workspaceId || '').trim();
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new HttpError(400, `Invalid workspace id: ${id || '(missing)'}.`, undefined, 'HOST_COMMAND_WORKSPACE_INVALID');
  }
  return `itera-project-${id}`;
}

function commandIdForWorkspace(workspaceId = '') {
  return `runner.ensure:$${String(workspaceId || '').trim()}`;
}

function publicCommand(command = {}) {
  return {
    id: command.id || null,
    type: command.type || null,
    workspaceId: command.targetWorkspaceId || null,
    service: command.service || null,
    status: command.status || null,
    claimedBy: command.claimedBy || null,
    claimedAt: command.claimedAt || null,
    claimUntilMs: Number(command.claimUntilMs || 0) || null,
    attempt: Number(command.attempt || 0),
    requestedAt: command.requestedAt || null,
    updatedAt: command.updatedAt || null,
    result: command.result ?? null,
    error: command.error || null
  };
}

function queuedCommand(workspaceId, existing = null) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  return {
    ...(existing || {}),
    id: commandIdForWorkspace(workspaceId),
    schema: 'itera.host-command.v1',
    type: HOST_COMMAND_TYPE,
    targetWorkspaceId: workspaceId,
    service: runnerServiceForWorkspace(workspaceId),
    status: 'queued',
    claimedBy: null,
    claimedAt: null,
    claimUntilMs: null,
    result: null,
    error: null,
    attempt: Number(existing?.attempt || 0),
    requestedAt: now,
    requestedAtMs: nowMs,
    createdAt: existing?.createdAt || now,
    createdAtMs: Number(existing?.createdAtMs || nowMs),
    updatedAt: now,
    updatedAtMs: nowMs
  };
}

function patch(command, values = {}) {
  const nowMs = Date.now();
  return {
    ...command,
    ...values,
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs
  };
}

function createHostCommandBroker({ store, leaseMs = DEFAULT_LEASE_MS } = {}) {
  if (!store?.insertRecordIfAbsent || !store?.claimRecord || !store?.listRecords || !store?.getRecord) {
    throw new Error('Gate StorePort is required for host commands.');
  }
  const claimLeaseMs = Math.max(30_000, Number(leaseMs) || DEFAULT_LEASE_MS);

  async function emit(type, payload) {
    if (typeof store.emit === 'function') await store.emit(type, payload);
  }

  async function enqueueRunnerEnsure(workspaceId = '') {
    const id = String(workspaceId || '').trim();
    const seed = queuedCommand(id);
    const inserted = await store.insertRecordIfAbsent(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, seed);
    let command = inserted.record;
    let reused = inserted.inserted !== true;

    if (!inserted.inserted && !['queued', 'running'].includes(command.status)) {
      const reset = await store.claimRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, command.id, {
        expectedField: 'status',
        expectedValue: command.status,
        record: queuedCommand(id, command)
      });
      command = reset || await store.getRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, command.id);
      reused = !reset;
    }

    await emit('host.command.queued', {
      workspaceId: id,
      commandId: command.id,
      service: command.service,
      reused,
      status: command.status
    });
    return {
      ok: true,
      accepted: true,
      workspaceId: id,
      service: command.service,
      reused,
      command: publicCommand(command)
    };
  }

  async function claim(clientId = '') {
    const claimant = String(clientId || '').trim().slice(0, 200);
    if (!claimant) throw new HttpError(400, 'clientId is required.', undefined, 'HOST_COMMAND_CLIENT_REQUIRED');
    const nowMs = Date.now();
    const items = (await store.listRecords(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND))
      .filter((item) => item.type === HOST_COMMAND_TYPE)
      .sort((a, b) => Number(a.requestedAtMs || 0) - Number(b.requestedAtMs || 0));

    for (const item of items) {
      let candidate = item;
      if (candidate.status === 'running' && Number(candidate.claimUntilMs || 0) <= nowMs) {
        candidate = await store.claimRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, candidate.id, {
          expectedField: 'status',
          expectedValue: 'running',
          record: patch(candidate, {
            status: 'queued',
            claimedBy: null,
            claimedAt: null,
            claimUntilMs: null
          })
        });
        if (!candidate) continue;
      }
      if (candidate.status !== 'queued') continue;

      const claimed = await store.claimRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, candidate.id, {
        expectedField: 'status',
        expectedValue: 'queued',
        record: patch(candidate, {
          status: 'running',
          claimedBy: claimant,
          claimedAt: new Date(nowMs).toISOString(),
          claimUntilMs: nowMs + claimLeaseMs,
          attempt: Number(candidate.attempt || 0) + 1,
          result: null,
          error: null
        })
      });
      if (!claimed) continue;
      await emit('host.command.claimed', {
        workspaceId: claimed.targetWorkspaceId,
        commandId: claimed.id,
        clientId: claimant,
        attempt: claimed.attempt
      });
      return { ok: true, claimed: true, command: publicCommand(claimed) };
    }

    return { ok: true, claimed: false, command: null };
  }

  async function report(input = {}) {
    const commandId = String(input.commandId || input.id || '').trim();
    const clientId = String(input.clientId || '').trim().slice(0, 200);
    if (!commandId || !clientId) {
      throw new HttpError(400, 'commandId and clientId are required.', undefined, 'HOST_COMMAND_REPORT_INVALID');
    }
    const current = await store.getRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, commandId);
    if (!current) throw new HttpError(404, 'Host command was not found.', { commandId }, 'HOST_COMMAND_NOT_FOUND');
    if (current.status !== 'running' || current.claimedBy !== clientId) {
      throw new HttpError(409, 'Host command claim does not match.', { commandId, status: current.status }, 'HOST_COMMAND_CLAIM_MISMATCH');
    }

    const succeeded = input.ok === true;
    const saved = await store.claimRecord(CONTROL_WORKSPACE_ID, HOST_COMMAND_KIND, commandId, {
      expectedField: 'status',
      expectedValue: 'running',
      record: patch(current, {
        status: succeeded ? 'completed' : 'failed',
        claimUntilMs: null,
        result: succeeded ? (input.result ?? { ok: true }) : null,
        error: succeeded ? null : {
          code: String(input.error?.code || 'HOST_COMMAND_FAILED').slice(0, 100),
          message: String(input.error?.message || input.error || 'Host command failed.').slice(0, 4000)
        }
      })
    });
    if (!saved) throw new HttpError(409, 'Host command changed before report.', { commandId }, 'HOST_COMMAND_REPORT_RACE');
    await emit(succeeded ? 'host.command.completed' : 'host.command.failed', {
      workspaceId: saved.targetWorkspaceId,
      commandId: saved.id,
      clientId,
      attempt: saved.attempt,
      error: saved.error
    });
    return { ok: true, command: publicCommand(saved) };
  }

  return { enqueueRunnerEnsure, claim, report };
}

module.exports = {
  CONTROL_WORKSPACE_ID,
  DEFAULT_LEASE_MS,
  HOST_COMMAND_KIND,
  HOST_COMMAND_TYPE,
  commandIdForWorkspace,
  createHostCommandBroker,
  publicCommand,
  runnerServiceForWorkspace
};
