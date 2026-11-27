'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const manifest = JSON.parse(read('extension-next/manifest.json'));
const background = read('extension-next/background.js');
const bootstrap = read('extension-next/automation-bootstrap.js');
const pluginHostSource = read('extension-next/automation-plugin-host.js');
const runtime = read('extension-next/browser-tool-runtime.js');
const plugin = read('extension-next/browser-tool-driver-plugin.js');
const target = read('extension-next/browser-target.js');
const content = read('extension-next/content.js');
const sidepanel = read('extension-next/sidepanel.js');

test('browser tool is one removable local extension module', () => {
  assert.match(background, /'browser-tool-runtime\.js'/);
  assert.match(background, /IteraBrowserToolRuntime\.create/);
  assert.match(background, /browserToolRuntime\.handleDetectedCommandBlocks\(message, sender\)/);
  assert.doesNotMatch(background, /^function parseBrowserCommand/m);
  assert.doesNotMatch(background, /^async function handleDetectedBrowserCommandBlocks/m);
  assert.doesNotMatch(background, /BROWSER_CALLS_SESSION_KEY/);

  assert.match(bootstrap, /\['browser-tool-driver-plugin\.js'\]/);
  assert.match(plugin, /id: 'browser-tool-driver'/);
  assert.match(plugin, /contentScriptFiles: \['browser-target\.js'\]/);
  assert.match(runtime, /function handleDetectedCommandBlocks/);
});

test('browser permission belongs to Chrome and browser tabs live in one dedicated group', () => {
  assert.ok(manifest.permissions.includes('tabGroups'));
  assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);

  assert.match(plugin, /permissionOrigins: \['http:\/\/\*\/\*', 'https:\/\/\*\/\*'\]/);
  assert.match(pluginHostSource, /permissionOrigins: normalizedPermissionOrigins\(candidate\.permissionOrigins\)/);
  assert.match(sidepanel, /chrome\.permissions\.request\(\{ origins \}\)/);
  assert.doesNotMatch(background, /chrome\.permissions\?\.remove|chrome\.permissions\.remove/);

  assert.match(runtime, /TARGET_GROUP_TITLE = 'Itera Browser'/);
  assert.match(runtime, /chromeApi\.tabs\.group/);
  assert.match(runtime, /chromeApi\.tabGroups\.update/);
  assert.match(runtime, /chromeApi\.tabs\.create\(\{[\s\S]*?active: false/);
  assert.match(runtime, /chromeApi\.tabs\.create\(\{[\s\S]*?windowId: sourceTab\.windowId[\s\S]*?openerTabId: sourceTab\.id/);
  assert.match(runtime, /chromeApi\.tabs\.update\(target\.id, \{ url: command\.url \}\)/);
  assert.doesNotMatch(runtime, /chromeApi\.tabs\.update\(target\.id, \{ url: command\.url, active: true \}\)/);
});

test('browser target ownership follows chat session instead of the transient source tab', () => {
  assert.match(runtime, /TARGETS_SESSION_KEY = 'iteraNextBrowserTargets'/);
  assert.match(runtime, /async function targetForSession\(session\)/);
  assert.match(runtime, /targets\[key\] = Number\(tabId\)/);
  assert.match(runtime, /let target = await targetForSession\(session\)/);
  assert.match(runtime, /await saveBrowserTarget\(session, target\.id\)/);
  assert.doesNotMatch(runtime, /async function targetForSource|tab\.openerTabId === sourceTabId/);
});

test('browser commands bypass Gate ingest but emit asynchronous Gate audit', () => {
  assert.match(content, /const browserBlocks = fresh\.filter/);
  assert.match(content, /const gateBlocks = fresh\.filter/);
  assert.match(content, /ITERA_NEXT_BROWSER_COMMAND_BLOCKS_DETECTED/);

  assert.match(runtime, /ITERA_BROWSER_RESULT_V1/);
  assert.match(runtime, /extension\.browser\.action/);
  assert.match(runtime, /callApi\('\/api\/events'/);
  assert.doesNotMatch(runtime, /\/api\/v2\/commands\/ingest/);
  assert.match(content, /function scan\(\)[\s\S]*commandBlocksFromAssistantMessages\(\)\.map/);
  assert.doesNotMatch(content, /function scan\(\)[\s\S]*?filter\(\(block\) => block\.marker !== 'ITERA_BROWSER_COMMAND'\)/);
  assert.match(background, /const browserBlocks = scannedBlocks\.filter/);
  assert.match(background, /browserToolRuntime\.handleDetectedCommandBlocks/);
  assert.match(background, /if \(disabled\.has\(plugin\.id\)\) await automationPlugins\.stop/);
  assert.doesNotMatch(background, /disabled\.has\(plugin\.id\) \|\|.*permissionGranted/);
  const assertEnabledStart = runtime.indexOf('async function assertEnabled()');
  const assertEnabledEnd = runtime.indexOf('async function ensureTargetScript', assertEnabledStart);
  const assertEnabledSource = runtime.slice(assertEnabledStart, assertEnabledEnd);
  assert.ok(assertEnabledStart >= 0 && assertEnabledEnd > assertEnabledStart);
  assert.match(assertEnabledSource, /automationPluginEnabled\(candidate\.id\)/);
  assert.doesNotMatch(assertEnabledSource, /capabilityAvailable|permissionGranted/);

  const ensureTargetScriptStart = assertEnabledEnd;
  const ensureTargetScriptEnd = runtime.indexOf('async function observeTarget', ensureTargetScriptStart);
  const ensureTargetScriptSource = runtime.slice(ensureTargetScriptStart, ensureTargetScriptEnd);
  assert.ok(ensureTargetScriptEnd > ensureTargetScriptStart);
  assert.match(ensureTargetScriptSource, /permissionGranted\(candidate\)/);
});

test('browser tab manager lists and closes only tabs from the Itera Browser group', async () => {
  const browserRuntime = require(path.join(root, 'extension-next', 'browser-tool-runtime.js'));
  const removed = [];
  let storedTargets = {
    sessionA: 41,
    sessionB: 99
  };
  const tabs = new Map([
    [41, { id: 41, groupId: 7, url: 'https://example.com/a', title: 'A', active: false, windowId: 1, lastAccessed: 20 }],
    [42, { id: 42, groupId: 7, url: 'https://example.com/b', title: 'B', active: false, windowId: 1, lastAccessed: 10 }],
    [99, { id: 99, groupId: 8, url: 'https://example.com/unmanaged', title: 'Other', active: false, windowId: 1, lastAccessed: 30 }]
  ]);
  const chrome = {
    storage: {
      session: {
        async get() {
          return { iteraNextBrowserTargets: { ...storedTargets } };
        },
        async set(value) {
          storedTargets = { ...(value.iteraNextBrowserTargets || storedTargets) };
        }
      }
    },
    tabGroups: {
      async query() {
        return [
          { id: 7, title: 'Itera Browser' },
          { id: 8, title: 'Other' }
        ];
      }
    },
    tabs: {
      async query() {
        return [...tabs.values()];
      },
      async remove(tabIds) {
        for (const tabId of tabIds) {
          removed.push(tabId);
          tabs.delete(tabId);
        }
      }
    }
  };

  const instance = browserRuntime.create({ chrome });
  const initial = await instance.browserTabs();
  assert.deepEqual(initial.tabs.map((tab) => tab.id), [41, 42]);

  const one = await instance.closeBrowserTabs([41, 99]);
  assert.deepEqual(removed, [41]);
  assert.deepEqual(one.tabs.map((tab) => tab.id), [42]);
  assert.deepEqual(storedTargets, { sessionB: 99 });

  const all = await instance.closeBrowserTabs([]);
  assert.deepEqual(removed, [41, 42]);
  assert.deepEqual(all.tabs, []);
});

test('browser screenshot captures an inactive target and reuses composer attachment delivery', () => {
  assert.ok(manifest.permissions.includes('debugger'));
  assert.match(runtime, /'open', 'observe', 'click', 'type', 'screenshot'/);
  assert.match(runtime, /chromeApi\.debugger\.attach/);
  assert.match(runtime, /Page\.captureScreenshot/);
  assert.match(runtime, /captureBeyondViewport: false/);
  assert.match(runtime, /mimeType: 'image\/png'/);
  assert.match(runtime, /files: Array\.isArray\(result\?\.files\) \? result\.files : \[\]/);
  assert.match(runtime, /function publicResult/);
  assert.doesNotMatch(runtime, /captureVisibleTab/);
});

test('browser target exposes semantic revisioned handles without arbitrary JavaScript', () => {
  assert.match(target, /const handles = new Map\(\)/);
  assert.match(target, /function elementFingerprint/);
  assert.match(target, /BROWSER_STALE_OBSERVATION/);
  assert.match(target, /ITERA_BROWSER_TARGET_OBSERVE/);
  assert.match(target, /ITERA_BROWSER_TARGET_CLICK/);
  assert.match(target, /ITERA_BROWSER_TARGET_TYPE/);
  assert.match(target, /toLowerCase\(\) === 'password'/);
  assert.doesNotMatch(target, /eval\(|new Function/);
});

test('automation plugin host publishes normalized permission metadata', () => {
  const pluginHost = require(path.join(root, 'extension-next', 'automation-plugin-host.js'));
  const pluginId = 'test-browser-permission-metadata';
  pluginHost.unregister(pluginId);
  pluginHost.register({
    id: pluginId,
    capabilities: ['browser.open'],
    permissionOrigins: ['https://*/*', 'http://*/*', 'https://*/*'],
    contentScriptFiles: ['browser-target.js']
  });

  try {
    const registered = pluginHost.list().find((item) => item.id === pluginId);
    assert.deepEqual(registered?.permissionOrigins, ['http://*/*', 'https://*/*']);
  } finally {
    pluginHost.unregister(pluginId);
  }
});
