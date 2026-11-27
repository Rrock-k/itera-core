'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { SessionBindingStore } = require('../src/session-bindings');

function workspaceRegistry() {
  const workspaces = new Map([
    ['itera-core', { id: 'itera-core' }],
    ['demo', { id: 'demo' }]
  ]);
  return {
    get(id) {
      const workspace = workspaces.get(id);
      if (!workspace) {
        const { HttpError } = require('../src/util');
        throw new HttpError(404, `Unknown workspace: ${id}.`, undefined, 'UNKNOWN_WORKSPACE');
      }
      return workspace;
    }
  };
}

test('binds, resolves, updates, lists, and unbinds chat sessions', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();

  const first = await store.bind({
    provider: 'ChatGPT',
    sessionKey: 'chatgpt.com/c/abc',
    workspaceId: 'itera-core',
    title: 'Core session',
    url: 'https://chatgpt.com/c/abc'
  });

  assert.equal(first.providerId, 'chatgpt');
  assert.equal(first.workspaceId, 'itera-core');
  assert.equal(store.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt.com/c/abc' }).workspaceId, 'itera-core');

  // Binding is write-once: re-binding the SAME workspace is an idempotent
  // refresh, pointing at a DIFFERENT workspace is a hard conflict.
  const refreshed = await store.bind({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc', workspace: 'itera-core', title: 'Renamed' });
  assert.equal(refreshed.workspaceId, 'itera-core');
  assert.equal(refreshed.title, 'Renamed');
  await assert.rejects(
    () => store.bind({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc', workspace: 'demo' }),
    (error) => error.code === 'BINDING_ALREADY_EXISTS' && error.status === 409
  );
  assert.equal(store.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt.com/c/abc' }).workspaceId, 'itera-core');
  assert.equal(store.list().length, 1);

  // The explicit rebind verb is the only way to move a bound chat.
  const moved = await store.rebind({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc', workspace: 'demo' });
  assert.equal(moved.workspaceId, 'demo');

  const reloaded = await new SessionBindingStore(dataDir, workspaceRegistry()).init();
  assert.equal(reloaded.resolve({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc' }).workspaceId, 'demo');

  const result = await reloaded.unbind({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc' });
  assert.equal(result.removed, true);
  assert.equal(reloaded.resolve({ provider: 'chatgpt', sessionKey: 'chatgpt.com/c/abc' }), null);
});

test('primary chat mark is exclusive per workspace and survives reload', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();

  await store.bind({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/one', workspaceId: 'demo' });
  await store.bind({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/two', workspaceId: 'demo' });
  await store.bind({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/other', workspaceId: 'itera-core' });

  await assert.rejects(
    () => store.setPrimary({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/missing' }),
    (error) => error.code === 'BINDING_NOT_FOUND'
  );

  const first = await store.setPrimary({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/one' });
  assert.equal(first.primary, true);

  // Marking another chat in the same workspace unmarks the previous one;
  // other workspaces are untouched.
  await store.setPrimary({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/other' });
  const second = await store.setPrimary({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/two' });
  assert.equal(second.primary, true);

  const reloaded = await new SessionBindingStore(dataDir, workspaceRegistry()).init();
  const primaries = reloaded.list().filter((binding) => binding.primary);
  assert.deepEqual(
    primaries.map((binding) => binding.sessionKey).sort(),
    ['chat.deepseek.com/a/chat/s/other', 'chat.deepseek.com/a/chat/s/two']
  );

  // Rebinding a primary chat into another workspace drops the mark there.
  const movedPrimary = await reloaded.rebind({ provider: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/two', workspaceId: 'itera-core' });
  assert.equal(movedPrimary.primary, false);
});

test('canonicalizes ChatGPT project urls to the conversation session key', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  await fs.writeFile(path.join(dataDir, 'session-bindings.json'), JSON.stringify([
    {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt:chatgpt.com/g/g-p-old-itera/c/abc',
      workspaceId: 'itera-core',
      title: 'Old project URL',
      url: 'https://chatgpt.com/g/g-p-old-itera/c/abc',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  ]));

  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();
  assert.equal(
    store.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/c/abc' }).workspaceId,
    'itera-core'
  );
  assert.equal(
    store.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/g/g-p-new/c/abc' }).workspaceId,
    'itera-core'
  );
  assert.equal(store.list()[0].sessionKey, 'chatgpt.com/c/abc');
});

test('migrates matching provider prefixes out of stored session keys', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  const bindingsPath = path.join(dataDir, 'session-bindings.json');
  await fs.writeFile(bindingsPath, JSON.stringify([
    {
      providerId: 'deepseek',
      sessionKey: 'deepseek:chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1',
      workspaceId: 'demo',
      title: 'Агенты 2026 - DeepSeek',
      url: 'https://chat.deepseek.com/?iteraSessionId=009-deepseek-tamagochi&iteraProjectId=tamagochi&iteraSessionManager=1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      providerId: 'google-aistudio',
      sessionKey: 'google-aistudio:aistudio.google.com/prompts/abc123',
      workspaceId: 'itera-core',
      url: 'https://aistudio.google.com/prompts/abc123?iteraSessionId=024-google-aistudio-tetris&iteraProjectId=tetris&iteraSessionManager=1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  ]));

  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();
  assert.equal(
    store.resolve({ providerId: 'deepseek', sessionKey: 'chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1' }).workspaceId,
    'demo'
  );
  assert.equal(
    store.resolve({ providerId: 'google-aistudio', sessionKey: 'aistudio.google.com/prompts/abc123' }).workspaceId,
    'itera-core'
  );
  assert.deepEqual(
    store.list().map((binding) => binding.sessionKey).sort(),
    [
      'aistudio.google.com/prompts/abc123',
      'chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1'
    ]
  );
  const byProvider = new Map(store.list().map((binding) => [binding.providerId, binding]));
  assert.equal(
    byProvider.get('deepseek').url,
    'https://chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1'
  );
  assert.equal(
    byProvider.get('google-aistudio').url,
    'https://aistudio.google.com/prompts/abc123'
  );

  const persisted = JSON.parse(await fs.readFile(bindingsPath, 'utf8'));
  assert.deepEqual(
    persisted.map((binding) => binding.sessionKey).sort(),
    [
      'aistudio.google.com/prompts/abc123',
      'chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1'
    ]
  );
  assert.deepEqual(
    persisted.map((binding) => binding.url).sort(),
    [
      'https://aistudio.google.com/prompts/abc123',
      'https://chat.deepseek.com/a/chat/s/062c4a54-53fe-4a51-8ee1-13256a1208a1'
    ]
  );
});

test('rejects bindings to unknown workspaces', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();

  await assert.rejects(
    () => store.bind({ provider: 'gemini', sessionKey: 'session-1', workspaceId: 'missing' }),
    /Unknown workspace/
  );
});

test('rejects binding a provider home page and drops stored home-page bindings', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-bindings-'));
  const store = await new SessionBindingStore(dataDir, workspaceRegistry()).init();

  await assert.rejects(
    () => store.bind({ provider: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/', workspaceId: 'demo' }),
    /home page/
  );
  await assert.rejects(
    () => store.bind({ provider: 'google-aistudio', sessionKey: 'google-aistudio:aistudio.google.com/prompts/new_chat', workspaceId: 'demo' }),
    /home page/
  );

  await fs.writeFile(path.join(dataDir, 'session-bindings.json'), JSON.stringify([
    {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt:chatgpt.com/',
      workspaceId: 'demo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      providerId: 'google-aistudio',
      sessionKey: 'google-aistudio:aistudio.google.com/prompts/new_chat',
      workspaceId: 'demo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      providerId: 'chatgpt',
      sessionKey: 'chatgpt:chatgpt.com/c/abc',
      workspaceId: 'itera-core',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  ]));

  const reloaded = await new SessionBindingStore(dataDir, workspaceRegistry()).init();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/' }), null);
  assert.equal(
    reloaded.resolve({ providerId: 'chatgpt', sessionKey: 'chatgpt:chatgpt.com/c/abc' }).workspaceId,
    'itera-core'
  );
});
