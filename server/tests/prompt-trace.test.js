'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('./test-store');

async function makeStore() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-prompt-trace-'));
  return new Store(dataDir).init();
}

test('prompt deliveries are recorded with trigger reason and deduplicated bodies', async () => {
  const store = await makeStore();

  const boot = await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    sessionKey: 'chatgpt:chatgpt.com/c/abc',
    trigger: 'session-start',
    pack: 'boot',
    blocks: [{ id: 'identity', chars: 120 }, { id: 'rules', chars: 300 }],
    text: 'BOOT PACK TEXT',
    budgetChars: 6000,
    overBudget: false,
    contractVersion: 'v6'
  });
  assert.equal(boot.trigger, 'session-start');
  assert.equal(boot.pack, 'boot');
  assert.equal(boot.chars, 'BOOT PACK TEXT'.length);
  assert.equal(boot.overBudget, false);
  assert.match(boot.bodyHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(boot.blocks, [{ id: 'identity', chars: 120 }, { id: 'rules', chars: 300 }]);

  const reminder = await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    trigger: 'command-report',
    pack: 'reminder',
    text: 'REMINDER TEXT',
    status: 'attached',
    detail: { ordinal: 8, periodic: true }
  });
  assert.equal(reminder.status, 'attached');
  assert.deepEqual(reminder.detail, { ordinal: 8, periodic: true });

  // Одинаковый текст второй раз — то же тело, без дубля.
  const bootAgain = await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    trigger: 'session-start',
    pack: 'boot',
    text: 'BOOT PACK TEXT'
  });
  assert.equal(bootAgain.bodyHash, boot.bodyHash);

  const body = await store.getPromptBody(boot.bodyHash);
  assert.equal(body.text, 'BOOT PACK TEXT');
  assert.equal(body.chars, 'BOOT PACK TEXT'.length);

  assert.equal(await store.getPromptBody('not-a-hash'), null);
  assert.equal(await store.getPromptBody('a'.repeat(64)), null);
});

test('prompt deliveries list newest-first with cursor pagination and workspace scope', async () => {
  const store = await makeStore();

  for (let index = 1; index <= 7; index += 1) {
    await store.recordPromptDelivery({
      workspaceId: 'itera-core',
      trigger: 'command-report',
      pack: 'reminder',
      text: `REMINDER ${index}`
    });
  }
  await store.recordPromptDelivery({
    workspaceId: 'demo',
    trigger: 'session-start',
    pack: 'boot',
    text: 'DEMO BOOT'
  });

  const firstPage = await store.listPromptDeliveries({ workspaceId: 'itera-core', limit: 3 });
  assert.equal(firstPage.items.length, 3);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.items.every((item) => item.workspaceId === 'itera-core'), true);
  // Новые первыми.
  assert.equal(firstPage.items[0].id > firstPage.items[1].id, true);

  const secondPage = await store.listPromptDeliveries({
    workspaceId: 'itera-core',
    limit: 3,
    before: firstPage.nextBefore
  });
  assert.equal(secondPage.items.length, 3);
  const firstIds = new Set(firstPage.items.map((item) => item.id));
  assert.equal(secondPage.items.some((item) => firstIds.has(item.id)), false);

  const all = await store.listPromptDeliveries({ limit: 50 });
  assert.equal(all.items.length, 8);
});

test('prompt delivery retention prunes old deliveries and orphan bodies', async () => {
  const store = await makeStore();
  const keep = 1000;

  for (let index = 1; index <= keep + 5; index += 1) {
    await store.recordPromptDelivery({
      workspaceId: 'itera-core',
      trigger: 'command-report',
      pack: 'reminder',
      // Уникальный текст у первых пяти, дальше общий — первые пять тел
      // должны исчезнуть вместе со своими доставками.
      text: index <= 5 ? `UNIQUE ${index}` : 'SHARED REMINDER'
    });
  }

  const page = await store.listPromptDeliveries({ workspaceId: 'itera-core', limit: 200 });
  const db = store.db.requireDb();
  const deliveryCount = db.prepare('SELECT COUNT(*) AS c FROM prompt_deliveries').get().c;
  const bodyCount = db.prepare('SELECT COUNT(*) AS c FROM prompt_bodies').get().c;

  assert.equal(Number(deliveryCount), keep);
  assert.equal(Number(bodyCount), 1);
  assert.equal(page.items[0].chars, 'SHARED REMINDER'.length);
});

test('latest delivery detail and contract version answer per-session questions', async () => {
  const store = await makeStore();
  const sessionKey = 'chatgpt:chatgpt.com/c/session-1';

  // Boot с инструкциями (v6), затем reminder без них, затем другой сессии boot v7.
  await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    sessionKey,
    trigger: 'session-start',
    pack: 'boot',
    text: 'BOOT v6',
    contractVersion: 'v6',
    detail: { agentsMdHash: 'a'.repeat(64) }
  });
  await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    sessionKey,
    trigger: 'command-report',
    pack: 'reminder',
    text: 'REMINDER',
    contractVersion: 'v7'
  });
  await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    sessionKey: 'chatgpt:chatgpt.com/c/session-2',
    trigger: 'session-start',
    pack: 'boot',
    text: 'BOOT v7',
    contractVersion: 'v7',
    detail: { agentsMdHash: 'b'.repeat(64) }
  });

  // Хэш AGENTS.md — последний, доставленный именно ЭТОЙ сессии.
  assert.equal(await store.latestPromptDeliveryDetail('itera-core', sessionKey, 'agentsMdHash'), 'a'.repeat(64));
  assert.equal(
    await store.latestPromptDeliveryDetail('itera-core', 'chatgpt:chatgpt.com/c/session-2', 'agentsMdHash'),
    'b'.repeat(64)
  );
  assert.equal(await store.latestPromptDeliveryDetail('itera-core', 'chatgpt:chatgpt.com/c/unknown', 'agentsMdHash'), null);
  assert.equal(await store.latestPromptDeliveryDetail('itera-core', '', 'agentsMdHash'), null);

  // Версию сессии задают только boot/reference: reminder с v7 её НЕ обновил.
  assert.equal(await store.latestPromptContractVersion('itera-core', sessionKey), 'v6');
  assert.equal(await store.latestPromptContractVersion('itera-core', 'chatgpt:chatgpt.com/c/session-2'), 'v7');
  assert.equal(await store.latestPromptContractVersion('itera-core', 'chatgpt:chatgpt.com/c/unknown'), null);

  // Догнали сессию reference'ом v7 → версия сессии обновилась.
  await store.recordPromptDelivery({
    workspaceId: 'itera-core',
    sessionKey,
    trigger: 'contract-version-changed',
    pack: 'reference',
    text: 'REFERENCE v7',
    contractVersion: 'v7'
  });
  assert.equal(await store.latestPromptContractVersion('itera-core', sessionKey), 'v7');
});

test('prompt delivery validation rejects missing trigger or pack', async () => {
  const store = await makeStore();
  await assert.rejects(
    () => store.recordPromptDelivery({ workspaceId: 'itera-core', pack: 'boot', text: 'X' }),
    /trigger is required/
  );
  await assert.rejects(
    () => store.recordPromptDelivery({ workspaceId: 'itera-core', trigger: 'session-start', text: 'X' }),
    /pack is required/
  );
});
