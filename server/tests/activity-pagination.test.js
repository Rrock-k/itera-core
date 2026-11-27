'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');
const { SqliteTestDb } = require('./sqlite-test-db');
const { handleRequest } = require('../src/server');

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, _encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeRequest(pathname) {
  const request = new Readable({
    read() {
      this.push(null);
    }
  });
  request.method = 'GET';
  request.url = pathname;
  request.headers = {
    host: '127.0.0.1:17373',
    authorization: 'Bearer test'
  };
  return request;
}

function sessionScopeKey(providerId, sessionKey) {
  return crypto
    .createHash('sha256')
    .update(`${providerId}\n${sessionKey}`)
    .digest('hex')
    .slice(0, 16);
}

function activityRecord({ id, providerId, sessionKey, updatedAt }) {
  return {
    id,
    activityId: id,
    activityType: 'v2-command',
    providerId,
    sessionKey,
    sessionScopeKey: sessionScopeKey(providerId, sessionKey),
    status: 'done',
    executionStatus: 'done',
    deliveryStatus: 'none',
    createdAt: updatedAt,
    updatedAt
  };
}

function createFixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-activity-pagination-'));
  const db = new SqliteTestDb(dataDir).init();
  t.after(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const providerId = 'chatgpt';
  const primarySessionKey = 'chat-1';
  const otherSessionKey = 'chat-2';
  const primaryScope = sessionScopeKey(providerId, primarySessionKey);
  const otherScope = sessionScopeKey(providerId, otherSessionKey);
  const newest = '2026-07-12T12:00:00.000Z';

  const primaryIds = [
    `activity:${primaryScope}:zeta`,
    `activity:${primaryScope}:beta`,
    `activity:${primaryScope}:alpha`,
    `activity:${primaryScope}:older`,
    `activity:${primaryScope}:oldest`
  ];

  db.setRecords('itera-core', 'activity', [
    activityRecord({ id: primaryIds[0], providerId, sessionKey: primarySessionKey, updatedAt: newest }),
    activityRecord({ id: primaryIds[1], providerId, sessionKey: primarySessionKey, updatedAt: newest }),
    activityRecord({ id: primaryIds[2], providerId, sessionKey: primarySessionKey, updatedAt: newest }),
    activityRecord({ id: primaryIds[3], providerId, sessionKey: primarySessionKey, updatedAt: '2026-07-12T11:00:00.000Z' }),
    activityRecord({ id: primaryIds[4], providerId, sessionKey: primarySessionKey, updatedAt: '2026-07-12T10:00:00.000Z' }),
    activityRecord({
      id: `activity:${otherScope}:foreign`,
      providerId,
      sessionKey: otherSessionKey,
      updatedAt: '2026-07-12T13:00:00.000Z'
    })
  ]);

  return {
    db,
    providerId,
    primarySessionKey,
    otherSessionKey,
    primaryScope,
    primaryIds
  };
}

function makeRuntime(db, providerId, primarySessionKey, otherSessionKey) {
  return {
    auth: {
      assertAuthorized() {}
    },
    sessionBindings: {
      resolve({ provider, providerId: requestedProviderId, sessionKey }) {
        const resolvedProviderId = provider || requestedProviderId;
        if (resolvedProviderId !== providerId) return null;
        if (![primarySessionKey, otherSessionKey].includes(sessionKey)) return null;
        return {
          providerId: resolvedProviderId,
          sessionKey,
          workspaceId: 'itera-core'
        };
      }
    },
    store: {
      listRecordsPage(workspaceId, kind, options) {
        return db.listRecordsPage(workspaceId, kind, options);
      }
    }
  };
}

async function json(runtime, pathname) {
  const response = new MockResponse();
  await handleRequest(runtime, makeRequest(pathname), response);
  return {
    response,
    payload: JSON.parse(response.body)
  };
}

test('SqliteTestDb traverses scoped Activity pages with a stable updatedAt/id cursor', (t) => {
  const fixture = createFixture(t);

  const first = fixture.db.listRecordsPage('itera-core', 'activity', {
    sessionScopeKey: fixture.primaryScope,
    limit: 2
  });
  assert.deepEqual(first.items.map((item) => item.id), fixture.primaryIds.slice(0, 2));
  assert.equal(first.total, 5);
  assert.equal(first.count, 2);
  assert.equal(first.limit, 2);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.nextBefore, {
    updatedAt: '2026-07-12T12:00:00.000Z',
    id: fixture.primaryIds[1]
  });

  const second = fixture.db.listRecordsPage('itera-core', 'activity', {
    sessionScopeKey: fixture.primaryScope,
    limit: 2,
    before: first.nextBefore
  });
  assert.deepEqual(second.items.map((item) => item.id), fixture.primaryIds.slice(2, 4));
  assert.equal(second.total, 5);
  assert.equal(second.hasMore, true);

  const third = fixture.db.listRecordsPage('itera-core', 'activity', {
    sessionScopeKey: fixture.primaryScope,
    limit: 2,
    before: second.nextBefore
  });
  assert.deepEqual(third.items.map((item) => item.id), fixture.primaryIds.slice(4));
  assert.equal(third.total, 5);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextBefore, null);

  const traversed = [...first.items, ...second.items, ...third.items].map((item) => item.id);
  assert.deepEqual(traversed, fixture.primaryIds);
  assert.equal(new Set(traversed).size, fixture.primaryIds.length);
  assert.equal(traversed.some((id) => id.includes('foreign')), false);
});

test('GET /api/v2/activity exposes bounded opaque cursor pages and session isolation', async (t) => {
  const fixture = createFixture(t);
  const runtime = makeRuntime(
    fixture.db,
    fixture.providerId,
    fixture.primarySessionKey,
    fixture.otherSessionKey
  );

  const first = await json(
    runtime,
    `/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.primarySessionKey}&limit=2`
  );
  assert.equal(first.response.statusCode, 200);
  assert.equal(first.payload.ok, true);
  assert.equal(first.payload.workspaceId, 'itera-core');
  assert.equal(first.payload.activityRecordCount, 5);
  assert.equal(first.payload.pageCount, 2);
  assert.equal(first.payload.limit, 2);
  assert.equal(first.payload.hasMore, true);
  assert.equal(typeof first.payload.nextCursor, 'string');
  assert.deepEqual(first.payload.activityRecords.map((item) => item.id), fixture.primaryIds.slice(0, 2));

  const second = await json(
    runtime,
    `/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.primarySessionKey}&limit=2&cursor=${encodeURIComponent(first.payload.nextCursor)}`
  );
  assert.equal(second.response.statusCode, 200);
  assert.deepEqual(second.payload.activityRecords.map((item) => item.id), fixture.primaryIds.slice(2, 4));
  assert.equal(second.payload.hasMore, true);

  const third = await json(
    runtime,
    `/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.primarySessionKey}&limit=2&cursor=${encodeURIComponent(second.payload.nextCursor)}`
  );
  assert.deepEqual(third.payload.activityRecords.map((item) => item.id), fixture.primaryIds.slice(4));
  assert.equal(third.payload.hasMore, false);
  assert.equal(third.payload.nextCursor, null);

  const traversed = [first, second, third]
    .flatMap((page) => page.payload.activityRecords)
    .map((item) => item.id);
  assert.deepEqual(traversed, fixture.primaryIds);
  assert.equal(new Set(traversed).size, fixture.primaryIds.length);

  const otherSession = await json(
    runtime,
    `/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.otherSessionKey}&limit=10`
  );
  assert.equal(otherSession.payload.activityRecordCount, 1);
  assert.equal(otherSession.payload.pageCount, 1);
  assert.equal(otherSession.payload.activityRecords[0].sessionKey, fixture.otherSessionKey);
  assert.equal(otherSession.payload.activityRecords.some((item) => item.sessionKey === fixture.primarySessionKey), false);

  const clamped = await json(
    runtime,
    `/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.primarySessionKey}&limit=999`
  );
  assert.equal(clamped.payload.limit, 100);
  assert.equal(clamped.payload.pageCount, 5);
});

test('GET /api/v2/activity rejects malformed cursors', async (t) => {
  const fixture = createFixture(t);
  const runtime = makeRuntime(
    fixture.db,
    fixture.providerId,
    fixture.primarySessionKey,
    fixture.otherSessionKey
  );

  await assert.rejects(
    () => handleRequest(
      runtime,
      makeRequest(`/api/v2/activity?providerId=${fixture.providerId}&sessionKey=${fixture.primarySessionKey}&cursor=not-a-valid-cursor`),
      new MockResponse()
    ),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'ACTIVITY_CURSOR_INVALID');
      return true;
    }
  );
});
