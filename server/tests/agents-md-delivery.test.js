'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { promptRefreshersForClaim } = require('../src/server');

function agentsHash(text) {
  return crypto.createHash('sha256').update(String(text).trim(), 'utf8').digest('hex');
}

function fixture(initialText = '# Project guide v1') {
  let agentsMdText = initialText;
  const promptDeliveries = [];
  const workspace = {
    id: 'demo',
    workspaceId: 'demo',
    runner: { mode: 'container', http: { url: 'http://runner.test' } }
  };

  const store = {
    async latestPromptContractVersion() {
      return null;
    },
    async latestPromptDeliveryDetail(_workspaceId, _sessionKey, key) {
      for (let index = promptDeliveries.length - 1; index >= 0; index -= 1) {
        const value = promptDeliveries[index]?.detail?.[key];
        if (value !== undefined && value !== null) return value;
      }
      return null;
    },
    async listRecords() {
      return [];
    }
  };

  const runtime = {
    store,
    workspaceRegistry: {
      get(workspaceId) {
        assert.equal(workspaceId, 'demo');
        return workspace;
      }
    },
    runnerClient: {
      async fileRead(receivedWorkspace, filePath) {
        assert.equal(receivedWorkspace.id, 'demo');
        assert.equal(filePath, 'AGENTS.md');
        return { content: agentsMdText };
      }
    },
    setAgentsMd(text) {
      agentsMdText = text;
    },
    record(extras) {
      for (const extra of extras) promptDeliveries.push(extra.entry);
    },
    seed(detail) {
      promptDeliveries.push({ detail });
    },
    refresh(deliveryOrdinal) {
      return promptRefreshersForClaim({
        store,
        workspaceRegistry: this.workspaceRegistry,
        runnerClient: this.runnerClient,
        workspaceId: 'demo',
        sessionKey: 'chat-1',
        deliveryOrdinal
      });
    }
  };

  return runtime;
}

test('Gate sends AGENTS.md initially, after manual changes, and every ten deliveries', async () => {
  const runtime = fixture('# Project guide v1');
  const firstHash = agentsHash('# Project guide v1');

  let extras = await runtime.refresh(1);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].entry.trigger, 'agents-md-changed');
  assert.equal(extras[0].entry.detail.reason, 'initial');
  assert.equal(extras[0].entry.detail.agentsMdHash, firstHash);
  assert.equal(extras[0].entry.detail.agentsMdDeliveryOrdinal, 1);
  assert.match(extras[0].text, /Актуальные инструкции проекта/);
  runtime.record(extras);

  assert.deepEqual(await runtime.refresh(10), []);

  extras = await runtime.refresh(11);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].entry.detail.reason, 'periodic');
  assert.equal(extras[0].entry.detail.agentsMdHash, firstHash);
  assert.equal(extras[0].entry.detail.agentsMdDeliveryOrdinal, 11);
  assert.match(extras[0].text, /Напоминание:/);
  runtime.record(extras);

  runtime.setAgentsMd('# Project guide v2 — changed manually');
  extras = await runtime.refresh(12);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].entry.detail.reason, 'changed');
  assert.equal(extras[0].entry.detail.previousHash, firstHash);
  assert.equal(extras[0].entry.detail.agentsMdHash, agentsHash('# Project guide v2 — changed manually'));
  assert.match(extras[0].text, /обновились/);
});

test('boot hash is the baseline and periodic repetition starts on delivery ten', async () => {
  const text = '# Boot-delivered project guide';
  const runtime = fixture(text);
  runtime.seed({ agentsMdHash: agentsHash(text) });

  assert.deepEqual(await runtime.refresh(9), []);
  const extras = await runtime.refresh(10);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].entry.detail.reason, 'periodic');
  assert.equal(extras[0].entry.detail.agentsMdDeliveryOrdinal, 10);
});
