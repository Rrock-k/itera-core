'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

// Loads the delivery gates out of the service worker source and binds them to a
// caller-supplied storage backing. Building a second instance over the same
// backing is what an MV3 worker restart looks like from the gates' side: fresh
// module state, same chrome.storage.local underneath.
function startWorker(backing) {
  const background = fs.readFileSync('extension-next/background.js', 'utf8');
  const start = background.indexOf('const DELIVERY_COOLDOWN_DEFAULT_MS');
  const end = background.indexOf('function nowIso()', start);
  assert.ok(start >= 0 && end > start, 'delivery gate block not found in background.js');

  const makeGates = new Function(
    'storageGet',
    'storageSet',
    'compactText',
    `${background.slice(start, end)}
     return { deliveryGateEntry, startDeliveryCooldown, startDeliveryPacing, DELIVERY_COOLDOWN_MAX_MS };`
  );
  return makeGates(
    async (keys) => Object.fromEntries(keys.map((key) => [key, backing[key]])),
    async (value) => Object.assign(backing, value),
    (text) => String(text || '')
  );
}

test('a cooldown survives the service worker being torn down and restarted', async () => {
  const backing = {};
  const worker = startWorker(backing);
  await worker.startDeliveryCooldown('chatgpt:abc', 29 * 60_000, 'quick check to keep ChatGPT reliable');

  // Chrome kills the idle worker; the auto-loop alarm wakes a new one.
  const restarted = startWorker(backing);
  const held = await restarted.deliveryGateEntry('cooldown', 'chatgpt:abc');

  assert.ok(held, 'cooldown was lost across the restart');
  assert.ok(held.remainingMs > 28 * 60_000, `remaining was ${held.remainingMs}`);
  assert.match(held.reason, /quick check to keep ChatGPT reliable/);
});

test('the gate is scoped to its own session and bucket', async () => {
  const backing = {};
  const worker = startWorker(backing);
  await worker.startDeliveryCooldown('chatgpt:abc', 60_000, 'throttled');

  assert.ok(await worker.deliveryGateEntry('cooldown', 'chatgpt:abc'));
  assert.equal(await worker.deliveryGateEntry('cooldown', 'chatgpt:other'), null);
  assert.equal(await worker.deliveryGateEntry('pacing', 'chatgpt:abc'), null);
});

test('a window that has passed reads as open again', async () => {
  const backing = {};
  const worker = startWorker(backing);
  await worker.startDeliveryPacing('chatgpt:abc');

  assert.ok(await worker.deliveryGateEntry('pacing', 'chatgpt:abc'));

  backing['iteraNextDeliveryGates'].pacing['chatgpt:abc'].untilMs = Date.now() - 1;
  assert.equal(await worker.deliveryGateEntry('pacing', 'chatgpt:abc'), null);
});

test('expired entries are dropped on the next write so storage cannot grow forever', async () => {
  const backing = {};
  const worker = startWorker(backing);
  await worker.startDeliveryCooldown('chatgpt:stale', 60_000, 'old');
  backing['iteraNextDeliveryGates'].cooldown['chatgpt:stale'].untilMs = Date.now() - 1;

  await worker.startDeliveryCooldown('chatgpt:fresh', 60_000, 'new');

  const cooldowns = Object.keys(backing['iteraNextDeliveryGates'].cooldown);
  assert.deepEqual(cooldowns, ['chatgpt:fresh']);
});

test('the wait honours the window the banner named, and stays capped', async () => {
  const backing = {};
  const worker = startWorker(backing);

  const named = await worker.startDeliveryCooldown('chatgpt:named', 29 * 60_000, 'throttled');
  const namedWait = named.untilMs - Date.now();
  assert.ok(namedWait >= 29 * 60_000, `named wait was ${namedWait}`);
  // Never resumes exactly on the provider's timer: lockstep resumption is its
  // own machine-regular pattern.
  assert.ok(namedWait <= 29 * 60_000 + 45_000, `named wait was ${namedWait}`);

  const absurd = await worker.startDeliveryCooldown('chatgpt:absurd', 5 * 3_600_000, 'throttled');
  assert.ok(absurd.untilMs - Date.now() <= worker.DELIVERY_COOLDOWN_MAX_MS + 45_000);
});

test('an unnamed window still pauses, using the default rather than resuming at once', async () => {
  const backing = {};
  const worker = startWorker(backing);
  const entry = await worker.startDeliveryCooldown('chatgpt:abc', 0, 'unusual activity detected');
  assert.ok(entry.untilMs - Date.now() >= 5 * 60_000);
});
