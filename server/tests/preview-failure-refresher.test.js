'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { previewFailureRefresher, previewFailureText } = require('../src/server');

function storeWith({ observed = null, lastDelivered = null } = {}) {
  return {
    async listRecords(workspaceId, kind) {
      assert.equal(kind, 'runtime');
      return observed ? [{ id: 'runtime', generation: observed.generation, observed }] : [];
    },
    async latestPromptDeliveryDetail(_workspaceId, _sessionKey, key) {
      assert.equal(key, 'previewFailedGeneration');
      return lastDelivered;
    }
  };
}

const failedObserved = {
  generation: 7,
  state: 'failed',
  error: 'Runtime process exited before preview became ready (2).',
  logs: [
    { stream: 'stdout', text: '.itera/preview.sh: line 4: unsupported shell syntax' },
    { stream: 'stdout', text: '[1G' },
    { stream: 'stdout', text: 'Runtime process exited before preview became ready (2).' }
  ]
};

test('renders a failure package with the cleaned log tail', () => {
  const text = previewFailureText(failedObserved);
  assert.match(text, /^ITERA_PREVIEW_FAILED_V1/);
  assert.match(text, /unsupported shell syntax/);
  assert.match(text, /exited before preview became ready \(2\)/);
  assert.doesNotMatch(text, /\[1G/); // control/ANSI noise stripped
  assert.match(text, /END_ITERA_PREVIEW_FAILED$/);
});

test('attaches a preview-failed refresher on a new failed generation', async () => {
  const extra = await previewFailureRefresher({
    store: storeWith({ observed: failedObserved, lastDelivered: null }),
    workspaceId: 'gta-7',
    sessionKey: 'chatgpt:room'
  });
  assert.ok(extra, 'refresher produced');
  assert.equal(extra.entry.trigger, 'preview-failed');
  assert.equal(extra.entry.pack, 'error');
  assert.deepEqual(extra.entry.detail, { previewFailedGeneration: 7 });
  assert.equal(extra.text, extra.entry.text);
});

test('does not re-deliver a failure already sent to this session', async () => {
  const extra = await previewFailureRefresher({
    store: storeWith({ observed: failedObserved, lastDelivered: 7 }),
    workspaceId: 'gta-7',
    sessionKey: 'chatgpt:room'
  });
  assert.equal(extra, null);
});

test('re-delivers when a newer failed generation appears', async () => {
  const extra = await previewFailureRefresher({
    store: storeWith({ observed: { ...failedObserved, generation: 9 }, lastDelivered: 7 }),
    workspaceId: 'gta-7',
    sessionKey: 'chatgpt:room'
  });
  assert.ok(extra);
  assert.equal(extra.entry.detail.previewFailedGeneration, 9);
});

test('stays silent when preview is not in a failed state', async () => {
  const ready = await previewFailureRefresher({
    store: storeWith({ observed: { generation: 7, state: 'ready', logs: [] }, lastDelivered: null }),
    workspaceId: 'gta-7',
    sessionKey: 'chatgpt:room'
  });
  assert.equal(ready, null);

  const none = await previewFailureRefresher({
    store: storeWith({ observed: null }),
    workspaceId: 'gta-7',
    sessionKey: 'chatgpt:room'
  });
  assert.equal(none, null);
});
