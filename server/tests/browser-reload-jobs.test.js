'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserReloadJobs } = require('../src/browser-reload-jobs');

function memoryStore() {
  const records = new Map();
  const events = [];
  const key = (workspaceId, kind, id) => `${workspaceId}:${kind}:${id}`;
  return {
    events,
    records,
    async listRecords(workspaceId, kind) {
      const prefix = `${workspaceId}:${kind}:`;
      return [...records]
        .filter(([recordKey]) => recordKey.startsWith(prefix))
        .map(([, record]) => ({ ...record }));
    },
    async getRecord(workspaceId, kind, id) {
      return records.get(key(workspaceId, kind, id)) || null;
    },
    async insertRecordIfAbsent(workspaceId, kind, record) {
      const recordKey = key(workspaceId, kind, record.id);
      if (records.has(recordKey)) return { inserted: false, record: records.get(recordKey) };
      records.set(recordKey, { ...record, workspaceId, kind });
      return { inserted: true, record: records.get(recordKey) };
    },
    async claimRecord(workspaceId, kind, id, options = {}) {
      const recordKey = key(workspaceId, kind, id);
      const current = records.get(recordKey);
      if (!current || current[options.expectedField] !== options.expectedValue) return null;
      const next = { ...current, ...(options.record || {}), workspaceId, kind };
      records.set(recordKey, next);
      return next;
    },
    async patchRecords(workspaceId, kind, patch = {}) {
      const removeIds = Array.isArray(patch.removeIds) ? patch.removeIds : [];
      for (const id of removeIds) records.delete(key(workspaceId, kind, id));
      return this.listRecords(workspaceId, kind);
    },
    async emit(type, payload) {
      events.push({ type, payload });
    }
  };
}

function route(sessionKey = 'chat-1') {
  return {
    workspaceId: 'itera-core',
    session: { providerId: 'chatgpt', sessionKey },
    binding: { workspaceId: 'itera-core', providerId: 'chatgpt', sessionKey }
  };
}

test('Gate owns scheduled browser reload lifecycle and atomic claims', async () => {
  const store = memoryStore();
  const jobs = createBrowserReloadJobs({ store, leaseMs: 30_000 });
  const nowMs = 1_800_000_000_000;
  const scheduled = await jobs.create(route(), { runAtMs: nowMs + 60_000 }, nowMs);

  assert.equal(scheduled.status, 'queued');
  assert.equal((await jobs.list(route())).length, 1);
  assert.equal((await jobs.list(route('other-chat'))).length, 0);
  assert.equal(Object.hasOwn(scheduled, 'claimToken'), false);
  assert.equal((await jobs.claim(route(), { clientId: 'extension-a' }, nowMs + 30_000)).claimed, false);

  const [first, second] = await Promise.all([
    jobs.claim(route(), { clientId: 'extension-a' }, nowMs + 60_000),
    jobs.claim(route(), { clientId: 'extension-b' }, nowMs + 60_000)
  ]);
  const claims = [first, second].filter((result) => result.claimed === true);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].job.status, 'running');
  assert.ok(claims[0].job.claimToken);

  await assert.rejects(
    () => jobs.report(route(), {
      jobId: claims[0].job.id,
      clientId: claims[0].job.claimedBy,
      claimToken: 'stale-token',
      ok: true
    }, nowMs + 61_000),
    (error) => error.code === 'BROWSER_RELOAD_CLAIM_MISMATCH'
  );

  const completed = await jobs.report(route(), {
    jobId: claims[0].job.id,
    clientId: claims[0].job.claimedBy,
    claimToken: claims[0].job.claimToken,
    ok: true,
    result: { reloaded: true, tabId: 7 }
  }, nowMs + 61_000);
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.result, { reloaded: true, tabId: 7 });
  assert.equal(Object.hasOwn(completed, 'claimToken'), false);

  const recoverable = await jobs.create(route(), { runAtMs: nowMs + 70_000 }, nowMs + 1);
  const oldClaim = await jobs.claim(route(), { clientId: 'extension-a' }, nowMs + 70_000);
  assert.equal(oldClaim.job.id, recoverable.id);
  const recoveredClaim = await jobs.claim(route(), { clientId: 'extension-b' }, nowMs + 100_001);
  assert.equal(recoveredClaim.claimed, true);
  assert.equal(recoveredClaim.job.id, recoverable.id);
  assert.notEqual(recoveredClaim.job.claimToken, oldClaim.job.claimToken);

  await assert.rejects(
    () => jobs.report(route(), {
      jobId: oldClaim.job.id,
      clientId: oldClaim.job.claimedBy,
      claimToken: oldClaim.job.claimToken,
      ok: true
    }, nowMs + 100_002),
    (error) => error.code === 'BROWSER_RELOAD_CLAIM_MISMATCH'
  );

  const cancellable = await jobs.create(route(), { runAtMs: nowMs + 150_000 }, nowMs + 2);
  assert.equal((await jobs.cancel(route(), { jobId: cancellable.id }, nowMs + 3)).status, 'cancelled');

  const visible = await jobs.list(route());
  assert.deepEqual(visible.map((job) => ({ id: job.id, status: job.status })), [
    { id: recoverable.id, status: 'running' }
  ]);
  const stored = [...store.records.values()]
    .filter((job) => job.kind === 'browser_reload_job')
    .map((job) => ({ id: job.id, status: job.status }));
  assert.deepEqual(stored, [
    { id: recoverable.id, status: 'running' }
  ]);
  assert.ok(store.events.some((event) => event.type === 'browser.reload.completed'));
  assert.ok(store.events.some((event) => event.type === 'browser.reload.cancelled'));
});

test('reload job API uses the canonical session binding', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(source, /GET' && pathname === '\/api\/v2\/reload-jobs'[\s\S]*authorizeWorkspaceReadFromSearch\(sessionBindings, url\)/);
  assert.match(source, /POST' && pathname === '\/api\/v2\/reload-jobs'[\s\S]*authorizeWorkspaceFromRequest\(sessionBindings, body\)/);
});
