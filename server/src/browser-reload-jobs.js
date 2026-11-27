'use strict';

const { HttpError, sha256 } = require('./util');

const BROWSER_RELOAD_JOB_KIND = 'browser_reload_job';
const BROWSER_RELOAD_JOB_TYPE = 'browser.reload';
const DEFAULT_LEASE_MS = 90_000;

function identity(route = {}) {
  const session = route.session && typeof route.session === 'object' ? route.session : {};
  const binding = route.binding && typeof route.binding === 'object' ? route.binding : {};
  const providerId = String(session.providerId || session.provider || binding.providerId || '').trim();
  const sessionKey = String(session.sessionKey || session.key || binding.sessionKey || '').trim();
  if (!providerId || !sessionKey) {
    throw new HttpError(400, 'Reload jobs require source session identity.', undefined, 'BROWSER_RELOAD_SESSION_REQUIRED');
  }
  return { providerId, sessionKey };
}

function matchesRoute(job = {}, route = {}) {
  const target = identity(route);
  return job.type === BROWSER_RELOAD_JOB_TYPE &&
    job.providerId === target.providerId &&
    job.sessionKey === target.sessionKey;
}

function publicJob(job = {}, options = {}) {
  return {
    id: job.id || null,
    type: job.type || null,
    workspaceId: job.workspaceId || null,
    providerId: job.providerId || null,
    sessionKey: job.sessionKey || null,
    status: job.status || null,
    runAt: job.runAt || null,
    runAtMs: Number(job.runAtMs || 0) || null,
    claimedBy: job.claimedBy || null,
    claimedAt: job.claimedAt || null,
    claimUntilMs: Number(job.claimUntilMs || 0) || null,
    ...(options.includeClaimToken === true ? { claimToken: job.claimToken || null } : {}),
    attempt: Number(job.attempt || 0),
    result: job.result ?? null,
    error: job.error || null,
    createdAt: job.createdAt || null,
    updatedAt: job.updatedAt || null,
    updatedAtMs: Number(job.updatedAtMs || 0) || null
  };
}

function patch(job = {}, values = {}, nowMs = Date.now()) {
  return {
    ...job,
    ...values,
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs
  };
}

function createBrowserReloadJobs({ store, leaseMs = DEFAULT_LEASE_MS } = {}) {
  if (
    !store?.listRecords ||
    !store?.getRecord ||
    !store?.insertRecordIfAbsent ||
    !store?.claimRecord ||
    !store?.patchRecords
  ) {
    throw new Error('Gate StorePort is required for browser reload jobs.');
  }
  const claimLeaseMs = Math.max(30_000, Number(leaseMs) || DEFAULT_LEASE_MS);

  async function emit(type, payload) {
    if (typeof store.emit === 'function') await store.emit(type, payload);
  }

  async function records(route = {}) {
    return (await store.listRecords(route.workspaceId, BROWSER_RELOAD_JOB_KIND))
      .filter((job) => matchesRoute(job, route));
  }

  async function activeRecords(route = {}) {
    const jobs = await records(route);
    const terminalIds = jobs
      .filter((job) => !['queued', 'running'].includes(job.status))
      .map((job) => job.id)
      .filter(Boolean);
    if (terminalIds.length) {
      await store.patchRecords(route.workspaceId, BROWSER_RELOAD_JOB_KIND, {
        removeIds: terminalIds
      });
    }
    return jobs.filter((job) => ['queued', 'running'].includes(job.status));
  }

  async function list(route = {}) {
    const active = await activeRecords(route);
    return active
      .sort((left, right) => Number(left.runAtMs || 0) - Number(right.runAtMs || 0))
      .map(publicJob);
  }

  async function create(route = {}, input = {}, nowMs = Date.now()) {
    const runAtMs = Number(input.runAtMs || Date.parse(String(input.runAt || '')) || 0);
    if (!Number.isFinite(runAtMs) || runAtMs < nowMs + 1_000) {
      throw new HttpError(400, 'Reload time must be in the future.', undefined, 'BROWSER_RELOAD_TIME_INVALID');
    }

    const target = identity(route);
    const now = new Date(nowMs).toISOString();
    const idSeed = [target.providerId, target.sessionKey, runAtMs, nowMs].join('\n');
    const record = {
      id: 'browser-reload:' + sha256(Buffer.from(idSeed)).slice(0, 24),
      schema: 'itera.browser-reload-job.v1',
      type: BROWSER_RELOAD_JOB_TYPE,
      workspaceId: route.workspaceId,
      providerId: target.providerId,
      sessionKey: target.sessionKey,
      status: 'queued',
      runAt: new Date(runAtMs).toISOString(),
      runAtMs,
      claimedBy: null,
      claimedAt: null,
      claimUntilMs: null,
      claimToken: null,
      attempt: 0,
      result: null,
      error: null,
      createdAt: now,
      createdAtMs: nowMs,
      updatedAt: now,
      updatedAtMs: nowMs
    };
    const inserted = await store.insertRecordIfAbsent(route.workspaceId, BROWSER_RELOAD_JOB_KIND, record);
    const job = inserted.record || record;
    await emit('browser.reload.queued', {
      workspaceId: route.workspaceId,
      jobId: job.id,
      runAt: job.runAt,
      providerId: target.providerId,
      sessionKey: target.sessionKey
    });
    return publicJob(job);
  }

  async function cancel(route = {}, input = {}, nowMs = Date.now()) {
    const jobId = String(input.jobId || input.id || '').trim();
    if (!jobId) throw new HttpError(400, 'Reload job id is required.', undefined, 'BROWSER_RELOAD_JOB_ID_REQUIRED');
    const current = await store.getRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, jobId);
    if (!current || !matchesRoute(current, route)) {
      throw new HttpError(404, 'Reload job was not found.', { jobId }, 'BROWSER_RELOAD_JOB_NOT_FOUND');
    }
    if (current.status !== 'queued') {
      throw new HttpError(409, 'Only queued reload jobs can be cancelled.', { jobId, status: current.status }, 'BROWSER_RELOAD_JOB_NOT_QUEUED');
    }
    const saved = await store.claimRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, jobId, {
      expectedField: 'status',
      expectedValue: 'queued',
      record: patch(current, { status: 'cancelled', claimToken: null }, nowMs)
    });
    if (!saved) throw new HttpError(409, 'Reload job changed before cancellation.', { jobId }, 'BROWSER_RELOAD_JOB_CONFLICT');
    await emit('browser.reload.cancelled', { workspaceId: route.workspaceId, jobId });
    await store.patchRecords(route.workspaceId, BROWSER_RELOAD_JOB_KIND, {
      removeIds: [saved.id]
    });
    return publicJob(saved);
  }

  async function claim(route = {}, input = {}, nowMs = Date.now()) {
    const clientId = String(input.clientId || '').trim().slice(0, 200);
    if (!clientId) throw new HttpError(400, 'Reload job claimant is required.', undefined, 'BROWSER_RELOAD_CLIENT_REQUIRED');

    for (const job of await activeRecords(route)) {
      if (job.status !== 'running' || Number(job.claimUntilMs || 0) > nowMs) continue;
      await store.claimRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, job.id, {
        expectedField: 'claimToken',
        expectedValue: job.claimToken,
        record: patch(job, {
          status: 'queued',
          claimedBy: null,
          claimedAt: null,
          claimUntilMs: null,
          claimToken: null
        }, nowMs)
      });
    }

    const candidates = (await records(route))
      .filter((job) => job.status === 'queued' && Number(job.runAtMs || 0) <= nowMs)
      .sort((left, right) => Number(left.runAtMs || 0) - Number(right.runAtMs || 0));

    for (const job of candidates) {
      const attempt = Number(job.attempt || 0) + 1;
      const tokenSeed = [job.id, clientId, nowMs, attempt].join('\n');
      const claimToken = sha256(Buffer.from(tokenSeed)).slice(0, 32);
      const claimed = await store.claimRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, job.id, {
        expectedField: 'status',
        expectedValue: 'queued',
        record: patch(job, {
          status: 'running',
          claimedBy: clientId,
          claimedAt: new Date(nowMs).toISOString(),
          claimUntilMs: nowMs + claimLeaseMs,
          claimToken,
          attempt,
          result: null,
          error: null
        }, nowMs)
      });
      if (!claimed) continue;
      await emit('browser.reload.claimed', {
        workspaceId: route.workspaceId,
        jobId: claimed.id,
        clientId,
        attempt
      });
      return { claimed: true, job: publicJob(claimed, { includeClaimToken: true }) };
    }

    return { claimed: false, job: null };
  }

  async function report(route = {}, input = {}, nowMs = Date.now()) {
    const jobId = String(input.jobId || input.id || '').trim();
    const clientId = String(input.clientId || '').trim().slice(0, 200);
    const claimToken = String(input.claimToken || '').trim();
    if (!jobId || !clientId || !claimToken) {
      throw new HttpError(400, 'Reload report requires jobId, clientId, and claimToken.', undefined, 'BROWSER_RELOAD_REPORT_INVALID');
    }
    const current = await store.getRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, jobId);
    if (!current || !matchesRoute(current, route)) {
      throw new HttpError(404, 'Reload job was not found.', { jobId }, 'BROWSER_RELOAD_JOB_NOT_FOUND');
    }
    if (current.status !== 'running' || current.claimedBy !== clientId || current.claimToken !== claimToken) {
      throw new HttpError(409, 'Reload job claim does not match.', { jobId, status: current.status }, 'BROWSER_RELOAD_CLAIM_MISMATCH');
    }

    const succeeded = input.ok === true;
    const saved = await store.claimRecord(route.workspaceId, BROWSER_RELOAD_JOB_KIND, jobId, {
      expectedField: 'claimToken',
      expectedValue: claimToken,
      record: patch(current, {
        status: succeeded ? 'completed' : 'failed',
        claimUntilMs: null,
        claimToken: null,
        result: succeeded ? (input.result ?? { reloaded: true }) : null,
        error: succeeded ? null : {
          code: String(input.error?.code || 'BROWSER_RELOAD_FAILED').slice(0, 100),
          message: String(input.error?.message || input.error || 'Browser tab reload failed.').slice(0, 2000)
        }
      }, nowMs)
    });
    if (!saved) throw new HttpError(409, 'Reload job changed before report.', { jobId }, 'BROWSER_RELOAD_REPORT_RACE');
    await emit(succeeded ? 'browser.reload.completed' : 'browser.reload.failed', {
      workspaceId: route.workspaceId,
      jobId,
      clientId,
      error: saved.error
    });
    await store.patchRecords(route.workspaceId, BROWSER_RELOAD_JOB_KIND, {
      removeIds: [saved.id]
    });
    return publicJob(saved);
  }

  return { list, create, cancel, claim, report };
}

module.exports = {
  BROWSER_RELOAD_JOB_KIND,
  BROWSER_RELOAD_JOB_TYPE,
  DEFAULT_LEASE_MS,
  createBrowserReloadJobs
};
