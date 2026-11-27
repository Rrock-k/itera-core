'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const extensionRoot = path.join(__dirname, '..', '..', 'extension-next');

// The service worker is the whole controller: heartbeat, scan, ingest, claim and
// delivery all live behind it. A throw at its top level takes every one of those
// down at once, and the failure is invisible to `node --check` because it is a
// runtime error, not a syntax error. It already happened once: constructing the
// browser tool runtime above the `const DELIVERY_SEND_TIMEOUT_MS` it reads threw
// `ReferenceError: Cannot access 'DELIVERY_SEND_TIMEOUT_MS' before
// initialization`, which killed the worker and left the panel on
// "session-missing" while the agent's commands piled up unread.
//
// So this test does the only thing that proves the worker can start: it runs
// background.js the way Chrome does — top to bottom, with importScripts — and
// fails if anything throws.
function chromeStub() {
  const noop = () => {};
  const event = () => ({ addListener: noop, removeListener: noop, hasListener: () => false });
  return {
    runtime: {
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
      onConnect: event(),
      getURL: (file) => `chrome-extension://itera-test/${file}`,
      sendMessage: noop,
      id: 'itera-test',
      lastError: null
    },
    tabs: {
      onUpdated: event(),
      onActivated: event(),
      onRemoved: event(),
      query: async () => [],
      get: async () => ({}),
      sendMessage: async () => ({})
    },
    alarms: { onAlarm: event(), create: noop, clear: noop, clearAll: noop, get: async () => null },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: event()
    },
    action: { onClicked: event(), setBadgeText: noop, setTitle: noop },
    scripting: { executeScript: async () => [] },
    windows: { onFocusChanged: event(), getCurrent: async () => ({ id: 1 }) },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {}, hasDocument: async () => false },
    permissions: { contains: async () => true, request: async () => true, onAdded: event(), onRemoved: event() },
    webRequest: { onBeforeRequest: event() },
    commands: { onCommand: event() }
  };
}

function bootServiceWorker() {
  const context = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    chrome: chromeStub(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    TextEncoder,
    TextDecoder,
    performance,
    crypto: require('node:crypto').webcrypto,
    AbortController,
    Blob,
    location: { href: 'chrome-extension://itera-test/' }
  };
  context.globalThis = context;
  context.self = context;
  context.importScripts = (...files) => {
    for (const file of files) {
      vm.runInContext(
        fs.readFileSync(path.join(extensionRoot, file), 'utf8'),
        context,
        { filename: file }
      );
    }
  };
  vm.createContext(context);

  vm.runInContext(
    fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8'),
    context,
    { filename: 'background.js' }
  );
  return context;
}

test('extension-next service worker evaluates without throwing', () => {
  let context;
  assert.doesNotThrow(() => {
    context = bootServiceWorker();
  }, 'background.js must evaluate top-to-bottom; a top-level throw kills heartbeat, scan, ingest and claim');

  // The pieces the controller cannot work without must exist after boot.
  assert.equal(typeof context.globalThis.IteraBoundaryTransport, 'object');
  assert.equal(typeof context.globalThis.IteraAutomationPlugins, 'object');
  assert.equal(typeof context.globalThis.IteraBrowserToolRuntime, 'object');
});

test('extension-next registers a provider automation plugin whose bundle can drive a chat', () => {
  const context = bootServiceWorker();
  const plugins = context.globalThis.IteraAutomationPlugins;

  // Plugins are started later by syncAutomationPluginsFromSettings, so assert on
  // what boot registers rather than on runtime start state.
  const registered = plugins.list();
  assert.ok(registered.length > 0, 'boot must register at least one automation plugin');

  const pageDriver = registered.find((plugin) => plugin.providerIds?.includes('chatgpt'));
  assert.ok(pageDriver, 'a plugin must claim ChatGPT, otherwise no tab can be driven');

  // ensureContentScript throws "No automation plugin can inject this tab" when
  // the bundle is empty, and the content script is what scans, ingests and
  // delivers — so the bundle must carry it.
  const files = pageDriver.contentScriptFiles || [];
  assert.ok(files.includes('content.js'), 'the bundle must include content.js');
  assert.ok(files.includes('provider-session.js'), 'the bundle must include provider-session.js to resolve the session');

  // A bundle naming a file that does not exist fails only at injection time, on
  // the user's machine, as a dead session.
  for (const plugin of registered) {
    for (const file of plugin.contentScriptFiles || []) {
      assert.ok(
        fs.existsSync(path.join(extensionRoot, file)),
        `declared content script ${file} must exist on disk`
      );
    }
  }
});

// Reports used to wait for the next alarm tick before anyone tried to deliver
// them, and chrome.alarms cannot be scheduled below 30s. Gate already pushes
// every activity record change down the session WebSocket, so the claimable
// moment is knowable immediately — but only if the worker both keeps that
// stream open while running headless and acts on what arrives.
test('extension-next turns a pushed claimable delivery into an immediate sweep', () => {
  const context = bootServiceWorker();
  const claimable = context.activityStreamMessageIsClaimable;
  assert.equal(typeof claimable, 'function', 'the push predicate must survive boot');

  assert.equal(claimable({ type: 'activity.updated', item: { deliveryStatus: 'pending' } }), true);
  // Everything else must stay quiet: a sweep per record change would rescan
  // every driver tab on ingest, on each running transition, and on send.
  assert.equal(claimable({ type: 'activity.updated', item: { deliveryStatus: 'sending' } }), false);
  assert.equal(claimable({ type: 'activity.updated', item: { deliveryStatus: 'sent' } }), false);
  assert.equal(claimable({ type: 'activity.updated', item: { deliveryStatus: 'none' } }), false);
  assert.equal(claimable({ type: 'activity.updated' }), false);
  assert.equal(claimable({ type: 'activity.snapshot', item: { deliveryStatus: 'pending' } }), false);
  assert.equal(claimable({ type: 'activity.ping' }), false);
  assert.equal(claimable({}), false);

  const script = fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8');
  // The predicate is worthless unless the socket actually consults it…
  assert.match(script, /if \(activityStreamMessageIsClaimable\(message\)\) scheduleActivityStreamTick\('activity-stream-delivery'\)/);
  // …and the stream is open when Auto runs without the side panel.
  assert.match(script, /ensureActivityStreamsForTabs\(tabs\)/);
  assert.match(script, /if \(!session \|\| activityStreamConnected\(session\)\) continue/);
  // A dropped tick must not silently downgrade the push back to the alarm.
  assert.match(script, /if \(result\?\.skipped === true\) scheduleActivityStreamTick\(reason, ACTIVITY_STREAM_TICK_RETRY_MS\)/);
  // The alarm stays as the fallback for an evicted worker.
  assert.match(script, /periodInMinutes: 0\.5/);
});

// "Connecting to Activity / Waiting for the server snapshot" is a terminal state
// today: reconnect hangs off 'close' and 'error', and a socket suspended
// mid-handshake fires neither. Both the reuse check and activityStreamConnected
// read CONNECTING as healthy, so no other path retries it either.
test('extension-next recovers an activity stream that wedges before its first frame', () => {
  const script = fs.readFileSync(path.join(extensionRoot, 'background.js'), 'utf8');

  assert.match(script, /const ACTIVITY_STREAM_HANDSHAKE_TIMEOUT_MS = 15_000/);
  // Armed for every socket, not only the first connect of a session.
  assert.match(script, /stream\.url = url;\n  armActivityHandshakeWatchdog\(stream, socket\)/);
  // Any frame — snapshot, update or ping — proves liveness and disarms it.
  assert.match(script, /clearActivityHandshakeWatchdog\(stream\);\n      const message = JSON\.parse/);
  // Detach before close so a late 'close' cannot race the recovery.
  assert.match(script, /stream\.socket = null;\n    stream\.url = null;\n    try \{ socket\.close\(\); \} catch \{\}/);
  assert.match(script, /scheduleActivityReconnect\(stream\);\n  \}, ACTIVITY_STREAM_HANDSHAKE_TIMEOUT_MS\)/);
  // Both teardown paths must disarm it, or a stale timer kills a healthy socket.
  assert.match(script, /function scheduleActivityReconnect\(stream\) \{[\s\S]{0,140}clearActivityHandshakeWatchdog\(stream\)/);
  assert.match(script, /clearActivityReconnect\(stream\);\n  clearActivityHandshakeWatchdog\(stream\);\n  if \(stream\.socket\)/);
  // The reconnect ladder itself must stay bounded rather than spin.
  assert.match(script, /Math\.min\(30_000, 1_000 \* \(2 \*\* Math\.min\(stream\.reconnectAttempt - 1, 5\)\)\)/);
});
