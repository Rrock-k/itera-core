'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createExtensionServerClient,
  createGateClient
} = require('../gate-client');

const session = {
  providerId: 'ChatGPT',
  key: 'chatgpt:chatgpt.com/c/abc',
  title: 'Core session',
  url: 'https://chatgpt.com/c/abc'
};

test('ExtensionServerClient sends flat session binding payloads', async () => {
  const calls = [];
  const client = createExtensionServerClient({
    async requestJson(path, options = {}) {
      calls.push({ path, options });
      return { ok: true, binding: { workspaceId: options.body?.workspaceId || 'itera-core' } };
    }
  });

  await client.resolveSession({ session });
  await client.bindSessionToWorkspace(session, 'itera-core');
  await client.rebindSessionToWorkspace(session, 'other-core');
  await client.setPrimarySession(session);
  await client.unbindSession(session);

  assert.deepEqual(calls.map((call) => call.path), [
    '/api/session-bindings/resolve',
    '/api/session-bindings/bind',
    '/api/session-bindings/rebind',
    '/api/session-bindings/set-primary',
    '/api/session-bindings/unbind'
  ]);

  for (const call of calls) {
    assert.equal(Object.prototype.hasOwnProperty.call(call.options.body, 'session'), false);
    assert.equal(call.options.body.providerId, 'chatgpt');
    assert.equal(call.options.body.sessionKey, 'chatgpt:chatgpt.com/c/abc');
    assert.equal(call.options.body.title, 'Core session');
    assert.equal(call.options.body.url, 'https://chatgpt.com/c/abc');
  }

  assert.equal(calls[0].options.body.workspaceId, undefined);
  assert.equal(calls[1].options.body.workspaceId, 'itera-core');
  assert.equal(calls[2].options.body.workspaceId, 'other-core');
  assert.equal(calls[3].options.body.workspaceId, undefined);
  assert.equal(calls[4].options.body.workspaceId, undefined);
});

test('GateClient delegates server-facing work to ExtensionServerClient', async () => {
  const calls = [];
  const client = createGateClient({
    async requestJson(path, options = {}) {
      calls.push({ path, options });
      if (path === '/api/workspaces') return { ok: true, workspaces: [{ id: 'itera-core', name: 'Itera Core' }] };
      if (path === '/api/changes/preview') return { ok: true, change: { id: 'change-1' } };
      return { ok: true };
    }
  });

  const workspaces = await client.listWorkspaces();
  const preview = await client.previewChange({ changePackage: { projectId: 'itera', payloadId: 'p1' } });

  assert.equal(workspaces.workspaces[0].id, 'itera-core');
  assert.equal(preview.change.id, 'change-1');
  assert.deepEqual(calls.map((call) => call.path), [
    '/api/workspaces',
    '/api/changes/preview'
  ]);
});

test('GateClient keeps activity audit payloads visible', async () => {
  const audit = { schema: 'itera.command-audit.v1', command: { id: 'cmd-1' }, result: { ok: true } };
  const client = createGateClient({
    async requestJson(path) {
      assert.match(path, /^\/api\/events\?/);
      return {
        ok: true,
        workspaceId: 'itera-core',
        activityRecords: [
          {
            id: 'activity:scope:cmd-1',
            key: 'terminal-command:cmd-1',
            activityType: 'terminal',
            status: 'completed',
            title: 'Terminal cmd-1',
            audit
          }
        ],
        events: [
          {
            id: 7,
            type: 'activity.operation',
            workspaceId: 'itera-core',
            at: '2026-07-07T10:00:00.000Z',
            payload: {
              key: 'event:cmd-1',
              kind: 'terminal',
              status: 'completed',
              audit
            }
          }
        ]
      };
    }
  });

  const result = await client.listActivity({
    workspaceId: 'itera-core',
    session: { providerId: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/c/abc' }
  });

  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[0].audit, audit);
  assert.deepEqual(result.items[0].rawRecord.audit, audit);
  assert.deepEqual(result.items[1].audit, audit);
  assert.deepEqual(result.items[1].rawEvent.payload.audit, audit);
});
