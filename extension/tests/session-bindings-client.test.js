'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSessionBindingsClient,
  sessionToBindingRequest
} = require('../session-bindings-client');

test('builds server binding payloads from provider sessions', () => {
  const payload = sessionToBindingRequest({
    providerId: 'ChatGPT',
    key: 'chatgpt:chatgpt.com/c/abc',
    title: 'Core session',
    url: 'https://chatgpt.com/c/abc'
  }, 'itera-core');

  assert.deepEqual(payload, {
    providerId: 'chatgpt',
    sessionKey: 'chatgpt:chatgpt.com/c/abc',
    workspaceId: 'itera-core',
    title: 'Core session',
    url: 'https://chatgpt.com/c/abc'
  });
});

test('rejects incomplete binding payloads loudly', () => {
  assert.throws(() => sessionToBindingRequest({ key: 'abc' }), /providerId is required/);
  assert.throws(() => sessionToBindingRequest({ providerId: 'chatgpt' }), /sessionKey is required/);
  assert.throws(() => sessionToBindingRequest({ providerId: 'chatgpt', key: 'abc' }, ''), /workspaceId is required/);
});

test('client calls session binding API endpoints', async () => {
  const calls = [];
  const client = createSessionBindingsClient({
    async requestJson(path, options = {}) {
      calls.push({ path, options });
      return { ok: true, path };
    }
  });

  const session = {
    providerId: 'deepseek',
    key: 'deepseek:chat.deepseek.com/a/chat/s/xyz',
    title: 'DeepSeek session',
    url: 'https://chat.deepseek.com/a/chat/s/xyz'
  };

  await client.listWorkspaces();
  await client.listBindings();
  await client.resolveSessionBinding(session);
  await client.bindSessionToWorkspace(session, 'demo');
  await client.unbindSession(session);

  assert.deepEqual(calls.map((call) => call.path), [
    '/api/workspaces',
    '/api/session-bindings',
    '/api/session-bindings/resolve',
    '/api/session-bindings/bind',
    '/api/session-bindings/unbind'
  ]);

  assert.deepEqual(calls[3].options.body, {
    providerId: 'deepseek',
    sessionKey: 'deepseek:chat.deepseek.com/a/chat/s/xyz',
    workspaceId: 'demo',
    title: 'DeepSeek session',
    url: 'https://chat.deepseek.com/a/chat/s/xyz'
  });
});