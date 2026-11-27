'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const legacyRoot = path.join(__dirname, '..');
const nextManifestPath = path.join(__dirname, '..', '..', 'extension-next', 'manifest.json');
const nextManifest = JSON.parse(fs.readFileSync(nextManifestPath, 'utf8'));
const nextContentScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'content.js'), 'utf8');
const nextBoundaryTransportScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'boundary-transport.js'), 'utf8');
const nextProviderAdapters = require(path.join(__dirname, '..', '..', 'extension-next', 'provider-adapters.js'));
const nextProviderDomScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'provider-dom.js'), 'utf8');
const nextBackgroundScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'background.js'), 'utf8');
const nextAutomationPluginHostScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'automation-plugin-host.js'), 'utf8');
const nextBrowserToolRuntimeScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'browser-tool-runtime.js'), 'utf8');
const nextBrowserPageDriverPluginScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'browser-page-driver-plugin.js'), 'utf8');
const nextBrowserToolDriverPluginScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'browser-tool-driver-plugin.js'), 'utf8');
const nextSidepanelScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'sidepanel.js'), 'utf8');
const nextSidepanelHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'sidepanel.html'), 'utf8');
const nextSidepanelCss = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'sidepanel.css'), 'utf8');
const nextTasksUiScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'tasks-ui.js'), 'utf8');
const nextWebContainerHostScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'webcontainer-host.js'), 'utf8');
const nextWebContainerHostHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'webcontainer-host.html'), 'utf8');
const nextWebContainerOffscreenScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'webcontainer-offscreen.js'), 'utf8');
const nextWebContainerOffscreenHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'webcontainer-offscreen.html'), 'utf8');
const nextPreviewScript = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'preview.js'), 'utf8');
const nextPreviewHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'extension-next', 'preview.html'), 'utf8');
const providerSession = require('../../extension-next/provider-session.js');

function testAutomationPlugins() {
  const providerIds = new Set(['chatgpt', 'google-aistudio', 'deepseek']);

  function resolveSessionForTab(tab = {}) {
    const resolved = providerSession.chatSessionFromUrl(tab?.url, tab?.title || '');
    if (!resolved?.ok || resolved.conversation !== true || !providerIds.has(resolved.providerId)) return null;
    const prefix = `${resolved.providerId}:`;
    const key = String(resolved.key || '').trim();
    const sessionKey = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    if (!sessionKey) return null;
    return {
      providerId: resolved.providerId,
      providerLabel: resolved.providerLabel || resolved.providerId,
      sessionKey,
      key: sessionKey,
      title: resolved.title || tab?.title || '',
      url: resolved.url || tab?.url || '',
      automationPluginId: 'browser-page-driver'
    };
  }

  return {
    resolveSessionForTab,
    pluginForTab(tab = {}, capability = '') {
      const session = resolveSessionForTab(tab);
      if (!session) return null;
      if (!['session.resolve', 'page.scan', 'page.inject', 'page.deliver'].includes(String(capability || ''))) return null;
      return { id: 'browser-page-driver' };
    },
    list() {
      return [{ id: 'browser-page-driver', providerIds: [...providerIds] }];
    }
  };
}

test('legacy extension is an inert retired shell and extension-next is the only executable browser runtime', () => {
  const legacyManifestPath = path.join(legacyRoot, 'manifest.json');
  assert.equal(fs.existsSync(legacyManifestPath), true);
  const legacyManifest = JSON.parse(fs.readFileSync(legacyManifestPath, 'utf8'));
  assert.match(String(legacyManifest.name || ''), /retired/i);
  assert.equal(legacyManifest.background, undefined);
  assert.equal(legacyManifest.side_panel, undefined);
  assert.equal(legacyManifest.content_scripts, undefined);
  assert.equal(legacyManifest.permissions, undefined);
  assert.equal(legacyManifest.host_permissions, undefined);

  for (const entrypoint of ['background.js', 'content.js', 'popup.js', 'popup.html', 'webcontainer-runtime.js']) {
    assert.equal(fs.existsSync(path.join(legacyRoot, entrypoint)), false, entrypoint);
  }

  assert.ok(nextManifest.background?.service_worker);
  assert.ok(nextManifest.side_panel?.default_path);
  assert.ok(
    Array.isArray(nextManifest.content_scripts) ||
    nextManifest.permissions?.includes('scripting')
  );
});

test('extension-next owns Auto scheduling in the background without sidepanel pulses', () => {
  const heartbeatStart = nextBackgroundScript.indexOf('async function heartbeatController');
  const heartbeatEnd = nextBackgroundScript.indexOf('function providerSessionFromTab', heartbeatStart);
  const schedulerStart = nextBackgroundScript.indexOf('function scheduleAutoLoop');
  const schedulerEnd = nextBackgroundScript.indexOf('async function settings', schedulerStart);
  assert.ok(heartbeatStart >= 0 && heartbeatEnd > heartbeatStart);
  assert.ok(schedulerStart >= 0 && schedulerEnd > schedulerStart);

  const heartbeatSource = nextBackgroundScript.slice(heartbeatStart, heartbeatEnd);
  const schedulerSource = nextBackgroundScript.slice(schedulerStart, schedulerEnd);
  assert.doesNotMatch(heartbeatSource, /autoTick|pulse|setTimeout/);
  assert.match(schedulerSource, /chrome\.alarms\.create\(AUTO_LOOP_ALARM/);
  assert.match(schedulerSource, /delayInMinutes: 0\.5/);
  assert.match(schedulerSource, /periodInMinutes: 0\.5/);
  assert.match(nextBackgroundScript, /alarm\?\.name === AUTO_LOOP_ALARM[\s\S]*reloadJobsTick\('alarm'\)[\s\S]*autoTick\('alarm'\)/);
  assert.match(nextBackgroundScript, /scheduleAutoLoop\(\);[\s\S]*autoTick\('worker-start'\)/);
  assert.doesNotMatch(nextBackgroundScript, /armAutoTickPulse|AUTO_TICK_PULSE_MS|autoTickPulseArmedMs|autoTick\('pulse'\)/);
});

test('extension-next scopes concurrent auto processing and delivery to each provider session', async () => {
  const detectedStart = nextBackgroundScript.indexOf('async function handleDetectedCommandBlocks');
  const detectedEnd = nextBackgroundScript.indexOf('async function autoState', detectedStart);
  const providerStart = nextBackgroundScript.indexOf('async function autoTickProviderTab');
  const providerEnd = nextBackgroundScript.indexOf('async function autoTick(', providerStart);
  assert.ok(detectedStart >= 0 && detectedEnd > detectedStart);
  assert.ok(providerStart >= 0 && providerEnd > providerStart);

  const detectedSource = nextBackgroundScript.slice(detectedStart, detectedEnd);
  const providerSource = nextBackgroundScript.slice(providerStart, providerEnd);
  for (const source of [detectedSource, providerSource]) {
    assert.match(source, /autoLoopSessionLocked\(loopKey\)/);
    assert.match(source, /autoLoopRunningSessions\.set\(loopKey, Date\.now\(\)\)/);
    assert.match(source, /autoLoopRunningSessions\.delete\(loopKey\)/);
  }

  assert.match(nextBackgroundScript, /const autoLoopRunningSessions = new Map\(\)/);
  assert.match(nextBackgroundScript, /const AUTO_LOOP_SESSION_MAX_MS = 60_000;/);
  assert.match(nextBackgroundScript, /function autoLoopSessionLocked\(loopKey\)/);
  assert.match(nextBackgroundScript, /const autoLoopStates = new Map\(\)/);
  assert.match(nextBackgroundScript, /const activeDeliveries = new Map\(\)/);
  assert.doesNotMatch(nextBackgroundScript, /deliveryLockUntilMs|deliveryLockActive\(|holdDeliveryLock\(|releaseDeliveryLock\(/);

  const runningSessions = new Set();
  const states = new Map();
  const sessionKey = (session) => `${session.providerId}:${session.sessionKey}`;
  const runSession = async (session, release) => {
    const key = sessionKey(session);
    assert.equal(runningSessions.has(key), false);
    runningSessions.add(key);
    states.set(key, { session, running: true });
    await release;
    states.set(key, { session, running: false });
    runningSessions.delete(key);
  };

  const firstSession = { providerId: 'chatgpt', sessionKey: 'chat-a' };
  const secondSession = { providerId: 'chatgpt', sessionKey: 'chat-b' };
  let releaseFirst;
  let releaseSecond;
  const firstBarrier = new Promise((resolve) => { releaseFirst = resolve; });
  const secondBarrier = new Promise((resolve) => { releaseSecond = resolve; });
  const firstRun = runSession(firstSession, firstBarrier);
  const secondRun = runSession(secondSession, secondBarrier);

  assert.deepEqual([...runningSessions].sort(), [
    sessionKey(firstSession),
    sessionKey(secondSession)
  ]);
  assert.deepEqual(states.get(sessionKey(firstSession)), { session: firstSession, running: true });
  assert.deepEqual(states.get(sessionKey(secondSession)), { session: secondSession, running: true });

  releaseFirst();
  await firstRun;
  assert.equal(runningSessions.has(sessionKey(firstSession)), false);
  assert.equal(runningSessions.has(sessionKey(secondSession)), true);
  assert.equal(states.get(sessionKey(firstSession)).running, false);
  assert.equal(states.get(sessionKey(secondSession)).running, true);

  releaseSecond();
  await secondRun;
  assert.equal(runningSessions.size, 0);
  assert.equal(states.get(sessionKey(secondSession)).running, false);
});

test('extension-next keeps the sidepanel composer stable across provider title and load updates', () => {
  const listenerStart = nextBackgroundScript.indexOf("chrome.tabs?.onUpdated?.addListener?.");
  const listenerEnd = nextBackgroundScript.indexOf("chrome.tabs?.onReplaced?.addListener?.", listenerStart);
  assert.ok(listenerStart >= 0 && listenerEnd > listenerStart);

  const listenerSource = nextBackgroundScript.slice(listenerStart, listenerEnd);
  assert.match(listenerSource, /if \(tab\?\.active !== true \|\| !changeInfo\.url\) return;/);
  assert.match(listenerSource, /notifyActiveTabChanged\('active-tab-url-changed', tabId, tab\.windowId\)/);
  assert.doesNotMatch(listenerSource, /changeInfo\.title|changeInfo\.status|active-tab-updated/);
});

test('extension-next isolates the offscreen WebContainer host for SharedArrayBuffer', () => {
  assert.equal(nextManifest.cross_origin_opener_policy?.value, 'same-origin');
  assert.equal(nextManifest.cross_origin_embedder_policy?.value, 'require-corp');
});

test('extension-next reinjection replaces stale extension contexts after reload', () => {
  const freshChrome = {
    runtime: {
      getURL(file = '') {
        return `chrome-extension://fresh/${file}`;
      },
      sendMessage() {}
    },
    tabs: { sendMessage() {} },
    scripting: { executeScript() {} }
  };

  const transportGlobal = {
    IteraBoundaryTransport: {
      runtimeGetURL() {
        throw new Error('Extension context invalidated.');
      }
    }
  };
  const staleTransport = transportGlobal.IteraBoundaryTransport;
  const loadBoundaryTransport = new Function('chrome', 'globalThis', nextBoundaryTransportScript);
  loadBoundaryTransport(freshChrome, transportGlobal);

  assert.notEqual(transportGlobal.IteraBoundaryTransport, staleTransport);
  assert.equal(
    transportGlobal.IteraBoundaryTransport.runtimeGetURL('content.js'),
    'chrome-extension://fresh/content.js'
  );

  const liveTransport = transportGlobal.IteraBoundaryTransport;
  loadBoundaryTransport(freshChrome, transportGlobal);
  assert.equal(transportGlobal.IteraBoundaryTransport, liveTransport);

  assert.match(nextContentScript, /^\(\(\) => \{\n'use strict';/);
  assert.match(nextContentScript, /const previousContentScriptContext = globalThis\.__iteraNextContentScriptContext/);
  assert.match(nextContentScript, /if \(previousContentScriptAlive\) \{/);
  assert.match(nextContentScript, /globalThis\.__iteraNextContentScriptContext = Object\.freeze/);
  assert.match(nextContentScript, /\n\}\n\}\)\(\);\s*$/);
  assert.doesNotMatch(nextContentScript, /__iteraNextContentScriptLoaded/);
  assert.doesNotMatch(nextContentScript, /const providerSession = globalThis\.IteraProviderSession/);
  assert.match(nextContentScript, /function providerSessionApi\(\)/);
  assert.match(nextContentScript, /providerSessionApi\(\)\?\.chatSessionFromUrl/);
});

test('extension-next owns executable page adapters for ChatGPT, Google AI Studio, and DeepSeek', () => {
  const aiStudio = nextProviderAdapters.profileForUrl('https://aistudio.google.com/prompts/abc123');
  const deepseek = nextProviderAdapters.profileForUrl('https://chat.deepseek.com/a/chat/s/xyz');

  assert.equal(aiStudio.id, 'google-aistudio');
  assert.ok(aiStudio.conversationSelectors.includes('[data-turn-role="Model"] ms-text-chunk'));
  assert.deepEqual(aiStudio.assistantMessageSelectors, [
    '[data-turn-role="Model"] ms-text-chunk',
    '[data-turn-role="Model"]',
    '.chat-turn-container.model.render'
  ]);
  assert.ok(aiStudio.composerSelectors.includes('ms-prompt-input textarea'));
  assert.ok(aiStudio.submitSelectors.includes('button[type="submit"].ctrl-enter-submits'));
  assert.ok(aiStudio.submitPattern.test('Run'));
  assert.equal(aiStudio.submitPattern.test('Stop'), false);

  assert.equal(deepseek.id, 'deepseek');
  assert.ok(deepseek.conversationSelectors.includes('.ds-message'));
  assert.deepEqual(deepseek.assistantMessageSelectors, [
    '.ds-message:has(.ds-assistant-message-main-content)',
    '.ds-markdown.ds-assistant-message-main-content'
  ]);
  assert.ok(deepseek.composerSelectors.includes('textarea[placeholder]'));
  assert.deepEqual(deepseek.composerAreaSelectors, ['textarea']);
  assert.ok(deepseek.fileInputHostSelectors.includes('div:has(textarea)'));
  assert.equal(deepseek.composerAreaSelectors.includes('div:has(textarea)'), false);
  assert.ok(deepseek.submitSelectors.every((selector) => selector.includes(':not(.ds-button--disabled)')));
  assert.ok(deepseek.stopButtonSelectors.every((selector) => selector.includes('svg path[d^="M2 4.88"]')));
  assert.deepEqual(deepseek.excludedContainerSelectors, ['.ds-think-content']);

  const chatgpt = nextProviderAdapters.profileForUrl('https://chatgpt.com/c/abc');
  assert.deepEqual(chatgpt.assistantMessageSelectors, [
    'div[data-chatgpt-selection-message-id]:has([data-markdown-text-style="assistant-message"])',
    '[data-markdown-text-style="assistant-message"]'
  ]);

  const contentScript = nextManifest.content_scripts?.[0] || {};
  assert.ok(contentScript.matches.includes('https://aistudio.google.com/*'));
  assert.ok(contentScript.matches.includes('https://chat.deepseek.com/*'));
  assert.deepEqual(contentScript.js, [
    'boundary-transport.js',
    'provider-session.js',
    'provider-adapters.js',
    'provider-dom.js',
    'content.js'
  ]);
  assert.match(nextBackgroundScript, /'automation-plugin-host\.js'/);
  assert.match(nextBackgroundScript, /'automation-bootstrap\.js'/);
  assert.match(nextBackgroundScript, /const automationPlugins = globalThis\.IteraAutomationPlugins/);
  assert.doesNotMatch(nextBackgroundScript, /PAGE_DRIVER_PROVIDER_IDS|CONTENT_SCRIPT_FILES/);
  assert.match(nextAutomationPluginHostScript, /function register\(candidate = \{\}\)/);
  assert.match(nextAutomationPluginHostScript, /function pluginForTab\(tab = \{\}, capability = ''\)/);
  assert.match(nextBrowserPageDriverPluginScript, /id: 'browser-page-driver'/);
  assert.match(nextBrowserPageDriverPluginScript, /'chatgpt',\s*'google-aistudio',\s*'deepseek'/);
  assert.match(nextBrowserPageDriverPluginScript, /contentScriptFiles/);
  const pluginHost = require(path.join(__dirname, '..', '..', 'extension-next', 'automation-plugin-host.js'));
  const orderedPluginId = 'test-content-script-order';
  pluginHost.unregister(orderedPluginId);
  pluginHost.register({
    id: orderedPluginId,
    capabilities: ['page.inject'],
    providerIds: ['chatgpt'],
    contentScriptFiles: [
      'boundary-transport.js',
      'provider-session.js',
      'provider-adapters.js',
      'content.js',
      'provider-session.js'
    ]
  });
  assert.deepEqual(
    pluginHost.list().find((plugin) => plugin.id === orderedPluginId)?.contentScriptFiles,
    ['boundary-transport.js', 'provider-session.js', 'provider-adapters.js', 'content.js']
  );
  pluginHost.unregister(orderedPluginId);
  assert.match(nextAutomationPluginHostScript, /contentScriptFiles: normalizedOrderedIds\(candidate\.contentScriptFiles\)/);
  assert.match(nextContentScript, /function providerAdaptersApi\(\)/);
  assert.match(nextContentScript, /return globalThis\.IteraProviderAdapters \|\| null/);
  assert.match(nextContentScript, /function providerDomApi\(\)/);
  assert.match(nextContentScript, /return globalThis\.IteraProviderDom \|\| null/);
  assert.match(nextContentScript, /api\.createContract\(\{/);
  assert.doesNotMatch(nextContentScript, /const providerAdapters = globalThis\.IteraProviderAdapters/);
  assert.match(nextContentScript, /function currentProfile\(\)/);
  assert.match(nextContentScript, /providerAdaptersApi\(\)\?\.currentProfile\?\.\(\)/);
  assert.match(nextContentScript, /return currentDomContract\(\)\.insideExcludedContainer\(element\)/);
  assert.match(nextProviderDomScript, /profile\.excludedContainerSelectors/);
  assert.match(nextProviderDomScript, /for \(const excludedElement of selectorElements\(excluded, clone\)\)/);
  assert.match(nextSidepanelScript, /session\.providerLabel/);
  assert.match(nextSidepanelScript, /'google-aistudio': 'Google AI Studio'/);
  assert.match(nextSidepanelScript, /deepseek: 'DeepSeek'/);
  assert.doesNotMatch(nextSidepanelScript, /Open a ChatGPT conversation to view project ideas/);
  assert.doesNotMatch(nextSidepanelScript, /Pending reports are scoped to the active ChatGPT conversation/);
});

test('extension-next requires a genuinely new transcript turn before marking a message submitted', () => {
  assert.match(nextContentScript, /function dispatchComposerInput\(element, text, inputType = 'insertText'\)/);
  assert.match(nextContentScript, /new InputEvent\('beforeinput'/);
  assert.match(nextContentScript, /dispatchComposerInput\(element, value,/);
  assert.match(nextContentScript, /button\.scrollIntoView\(\{ block: 'center', inline: 'center', behavior: 'instant' \}\)/);
  // Honest proof of delivery is a new transcript turn, not an emptied composer.
  assert.match(nextContentScript, /const turnsBeforeSend = transcriptTurnCount\(\)/);
  assert.match(nextContentScript, /const landed = await waitForDeliveryLanded\(turnsBeforeSend, confirmNeedles, options\.confirmTimeoutMs\)/);
  assert.match(nextContentScript, /if \(!landed\.posted\)/);
  assert.match(nextContentScript, /Send did not add a new message to the conversation \(composer cleared without posting\)\./);
  assert.match(nextContentScript, /transcriptTurnCount\(\) > baselineTurns/);
  // Confirmation is scoped to the newest turn, never the whole transcript.
  assert.match(nextContentScript, /deliveryConfirmedInLatestTurn\(confirmNeedles\)/);
  // The removed phantom path: an emptied composer must no longer count as sent.
  assert.doesNotMatch(nextContentScript, /const evidenceStartedAt = Date\.now\(\)/);
  assert.doesNotMatch(nextContentScript, /if \(currentComposer && !currentText\) \{\s*submitted = true/);
});

test('extension-next reconciles an already visible delivery before touching composer files or text', () => {
  const deliveryStart = nextContentScript.indexOf('async function deliverText');
  const deliveryEnd = nextContentScript.indexOf("if (document.readyState === 'loading')", deliveryStart);
  assert.ok(deliveryStart >= 0 && deliveryEnd > deliveryStart);

  const deliverySource = nextContentScript.slice(deliveryStart, deliveryEnd);
  const confirmation = deliverySource.indexOf('if (deliveryConfirmed(confirmNeedles) && deliveryFiles.length === 0)');
  const composer = deliverySource.indexOf('const composer = composerElement()');
  const attachment = deliverySource.indexOf('await attachDeliveryFiles');

  assert.ok(confirmation >= 0, 'visible delivery confirmation must be checked');
  assert.ok(composer > confirmation, 'composer lookup must happen after delivery reconciliation');
  assert.ok(attachment > confirmation, 'attachment mutation must happen after delivery reconciliation');
  assert.match(deliverySource, /reused: true/);
  assert.match(deliverySource, /submitted: true,\s*confirmed: true/);
});

test('extension-next attachment preparation is idempotent inside the current composer', () => {
  const attachStart = nextContentScript.indexOf('async function attachDeliveryFiles');
  const attachEnd = nextContentScript.indexOf('async function deliverText', attachStart);
  assert.ok(attachStart >= 0 && attachEnd > attachStart);

  const attachSource = nextContentScript.slice(attachStart, attachEnd);
  const existingCheck = attachSource.indexOf('attachmentNamesAccepted(null, composer, fileNames)');
  const mutation = attachSource.indexOf('setInputFiles(input, files)');

  assert.ok(existingCheck >= 0, 'attachment preparation must inspect the current composer first');
  assert.ok(mutation > existingCheck, 'provider file input may only be mutated after the existing attachment check');
  assert.match(attachSource, /method: 'composer-existing'/);
});

test('extension-next attachment evidence excludes profile controls and dead composer roots', () => {
  const attachStart = nextContentScript.indexOf('const ATTACHMENT_EVIDENCE_SELECTORS');
  const attachEnd = nextContentScript.indexOf('async function deliverText', attachStart);
  assert.ok(attachStart >= 0 && attachEnd > attachStart);

  const attachSource = nextContentScript.slice(attachStart, attachEnd);
  assert.doesNotMatch(attachSource, /\[data-testid\*="file" i\]/);
  assert.doesNotMatch(attachSource, /closest\?\.\('\[data-testid="composer"\]'\)/);
  assert.match(attachSource, /composer\?\.closest\?\.\('form'\)/);
  assert.match(attachSource, /return evidence\.length >= Math\.max\(1, fileNames\.length\)/);

  const selectorMatch = nextContentScript.match(
    /const ATTACHMENT_EVIDENCE_SELECTORS = Object\.freeze\((\[[\s\S]*?\])\);/
  );
  assert.ok(selectorMatch, 'attachment evidence selector list must be readable');
  const selectors = Function(`"use strict"; return (${selectorMatch[1]});`)();
  const { document } = parseHTML(`
    <form>
      <textarea id="prompt-textarea"></textarea>
      <button data-testid="accounts-profile-button">Profile</button>
    </form>
  `);
  const form = document.querySelector('form');
  const before = new Set(form.querySelectorAll(selectors.join(',')));
  assert.equal(before.size, 0, 'clean composer profile button must not count as attachment evidence');

  const profileMenu = document.createElement('div');
  profileMenu.innerHTML = '<button data-testid="accounts-profile-button">Account menu</button>';
  form.append(profileMenu);
  const afterProfileOpen = [...form.querySelectorAll(selectors.join(','))];
  assert.equal(
    afterProfileOpen.filter((element) => !before.has(element)).length,
    0,
    'opening profile menu must not create new attachment evidence'
  );

  const attachment = document.createElement('button');
  attachment.setAttribute('aria-label', 'Remove attachment');
  form.append(attachment);
  assert.equal(form.querySelectorAll(selectors.join(',')).length, 1);
});

test('extension-next accepts new ChatGPT attachment preview evidence when filenames are hidden', () => {
  const attachStart = nextContentScript.indexOf('const ATTACHMENT_EVIDENCE_SELECTORS');
  const attachEnd = nextContentScript.indexOf('async function deliverText', attachStart);
  assert.ok(attachStart >= 0 && attachEnd > attachStart);

  const attachSource = nextContentScript.slice(attachStart, attachEnd);
  assert.match(attachSource, /button\[aria-label\*="remove attachment" i\]/);
  assert.match(attachSource, /button\[aria-label\*="remove file" i\]/);
  assert.match(attachSource, /img\[src\^="blob:"\]/);
  assert.match(attachSource, /function attachmentEvidenceElements\(composer\)/);
  assert.match(attachSource, /const evidenceBefore = new Set\(attachmentEvidenceElements\(composer\)\)/);
  assert.match(attachSource, /attachmentNamesAccepted\(input, composer, fileNames, evidenceBefore\)/);
  assert.match(attachSource, /\.filter\(\(element\) => !evidenceBefore\.has\(element\)\)/);
  assert.match(attachSource, /newEvidence\.length > 0/);
  assert.doesNotMatch(attachSource, /newEvidence\.length >= Math\.max\(1, fileNames\.length\)/);
});

test('extension-next turns the explicit ChatGPT zero-upload limit into a durable blocked delivery', () => {
  assert.match(nextContentScript, /function chatGptUploadBlockerText\(\)/);
  assert.ok(nextContentScript.includes('/\\bMax\\s+0\\s+uploads\\s+at\\s+a\\s+time\\b/i'));
  assert.ok(nextContentScript.includes("/\\bYou(?:'|’)re\\s+out\\s+of\\s+attachments\\s+for\\s+now\\b/i"));
  assert.match(nextContentScript, /blockedDeliveryError\(blocker, 'DELIVERY_UPLOAD_LIMIT_BLOCKED'\)/);
  assert.match(nextContentScript, /blocked: error\.blocked === true/);

  const deliveryStart = nextBackgroundScript.indexOf('async function deliverPendingBatch');
  const deliveryEnd = nextBackgroundScript.indexOf('async function sendUserMessage', deliveryStart);
  const deliverySource = nextBackgroundScript.slice(deliveryStart, deliveryEnd);
  assert.match(deliverySource, /status: 'blocked'/);
  assert.match(deliverySource, /retryingBlockedIds/);
  assert.match(deliverySource, /restoreRetryingBlocked/);
  assert.match(nextSidepanelScript, /label: 'Upload blocked'/);
  assert.match(nextSidepanelScript, /item\.delivery\?\.error/);
});

test('extension-next delegates transient attachment retry policy to Gate', () => {
  assert.match(nextContentScript, /retryableDeliveryError\([\s\S]*?'DELIVERY_ATTACHMENT_REJECTED'/);
  assert.match(nextContentScript, /retryable: error\.retryable === true/);

  const deliveryStart = nextBackgroundScript.indexOf('async function deliverPendingBatch');
  const deliveryEnd = nextBackgroundScript.indexOf('async function sendUserMessage', deliveryStart);
  const deliverySource = nextBackgroundScript.slice(deliveryStart, deliveryEnd);
  assert.match(deliverySource, /if \(delivery\?\.retryable === true\)/);
  assert.match(deliverySource, /status: 'retry'/);
  assert.match(deliverySource, /code: delivery\.code \|\| 'DELIVERY_RETRYABLE'/);
  assert.doesNotMatch(nextBackgroundScript, /DELIVERY_RETRY_BACKOFF_MS/);
  assert.doesNotMatch(nextBackgroundScript, /DELIVERY_RETRY_MAX_ATTEMPTS/);
});

test('extension-next composer file drop reuses the existing attachment path', () => {
  assert.match(nextSidepanelScript, /function userMessageDragContainsFiles\(event = \{\}\)/);
  assert.match(nextSidepanelScript, /function userMessageCanAcceptFiles\(\)/);
  assert.match(nextSidepanelScript, /userMessageComposer\.addEventListener\('dragenter'/);
  assert.match(nextSidepanelScript, /userMessageComposer\.addEventListener\('dragover'/);
  assert.match(nextSidepanelScript, /userMessageComposer\.addEventListener\('dragleave'/);
  assert.match(nextSidepanelScript, /userMessageComposer\.addEventListener\('drop'/);
  assert.match(nextSidepanelScript, /addSelectedUserMessageFiles\(event\.dataTransfer\?\.files\)/);
  assert.match(nextSidepanelScript, /event\.dataTransfer\.dropEffect = 'copy'/);
  assert.match(nextSidepanelScript, /classList\.add\('is-file-dragover'\)/);
  assert.match(nextSidepanelScript, /clearUserMessageFileDragState\(\)/);
  assert.doesNotMatch(nextSidepanelScript, /function addDroppedUserMessageFiles/);
});

test('extension-next composer file paste reuses the existing attachment path', () => {
  assert.match(nextSidepanelScript, /function userMessageClipboardFiles\(event = \{\}\)/);
  assert.match(nextSidepanelScript, /event\.clipboardData\?\.files/);
  assert.match(nextSidepanelScript, /event\.clipboardData\?\.items/);
  assert.match(nextSidepanelScript, /item\?\.kind !== 'file'/);
  assert.match(nextSidepanelScript, /item\.getAsFile\?\.\(\)/);
  assert.match(nextSidepanelScript, /on\(nodes\.userMessageInput, 'paste', \(event\) => \{/);
  assert.match(nextSidepanelScript, /const files = userMessageClipboardFiles\(event\)/);
  assert.match(nextSidepanelScript, /files\.length && userMessageCanAcceptFiles\(\)/);
  assert.match(nextSidepanelScript, /addSelectedUserMessageFiles\(files\)/);
  assert.match(nextSidepanelScript, /event\.preventDefault\(\)/);
  assert.match(nextSidepanelScript, /setTimeout\(\(\) => \{\s*autosizeUserMessageInput\(\)/);
  assert.doesNotMatch(nextSidepanelScript, /function addPastedUserMessageFiles/);
});

test('extension-next reuses the Activity composer UI for Threads and Ideas', () => {
  assert.match(nextSidepanelHtml, /id="threadCreateForm" class="thread-create-form chat-composer"/);
  assert.match(nextSidepanelHtml, /id="threadCreateStatus" class="chat-composer-status"/);
  assert.match(nextSidepanelHtml, /id="threadCreateSendButton" class="chat-composer-tool chat-send-button"/);

  assert.match(nextSidepanelScript, /function autosizeComposerInput\(input, minHeight = 44, maxHeight = 140\)/);
  assert.match(nextSidepanelScript, /function userMessageInputNarrowWidth\(input\)/);
  assert.match(nextSidepanelScript, /function userMessageNeedsOwnRow\(input\)/);
  assert.match(nextSidepanelScript, /input\.scrollWidth > input\.clientWidth \+ 1/);
  assert.ok(nextSidepanelScript.includes("input.closest('.chat-composer')?.classList.toggle('is-multiline', ownRow);"));
  assert.ok(nextSidepanelScript.includes("input.style.height = '28px';"));
  assert.match(nextSidepanelScript, /autosizeComposerInput\(input, 28, 140\)/);
  assert.match(nextSidepanelScript, /window\.addEventListener\('resize', autosizeUserMessageInput\)/);
  assert.match(nextSidepanelScript, /class="thread-reply-composer chat-composer"/);
  assert.match(nextSidepanelScript, /class="idea-message-composer chat-composer"/);
  assert.match(nextSidepanelScript, /autosizeComposerInput\(input\)/);
  assert.match(nextSidepanelScript, /autosizeComposerInput\(input, 34, 110\)/);
  assert.match(nextSidepanelScript, /document\.addEventListener\('keydown', submitFormOnEnter\)/);
  assert.doesNotMatch(
    nextSidepanelScript,
    /threadDetailView\.addEventListener\('keydown'|on\(nodes\.threadCreateInput, 'keydown'|on\(nodes\.ideasBox, 'keydown'/
  );

  assert.match(nextSidepanelCss, /\.thread-create-toolbar\s*\{[\s\S]*?grid-template-columns:\s*24px minmax\(0, 1fr\) 24px 24px;/);
  assert.match(nextSidepanelCss, /\.idea-message-composer-toolbar\s*\{/);
  assert.match(nextSidepanelCss, /\.chat-composer-cancel\s*\{/);
  assert.match(nextSidepanelHtml, /id="userMessageInput"[^>]*rows="1"/);
  assert.doesNotMatch(nextSidepanelHtml, /id="userMessageInput"[^>]*wrap="off"/);
  assert.match(nextSidepanelCss, /#activityPanel > \.chat-composer-card \.chat-composer\s*\{[\s\S]*?grid-template-columns:\s*24px minmax\(0, 1fr\) 24px;[\s\S]*?align-items:\s*center;/);
  assert.match(nextSidepanelCss, /#activityPanel \.chat-composer-toolbar\s*\{\s*display:\s*contents;/);
  assert.match(nextSidepanelCss, /#userMessageAttachButton\s*\{[\s\S]*?grid-column:\s*1;[\s\S]*?grid-row:\s*2;/);
  assert.match(nextSidepanelCss, /#userMessageSkillField\s*\{[\s\S]*?grid-column:\s*2;[\s\S]*?grid-row:\s*2;/);
  assert.match(nextSidepanelCss, /#userMessageInput\s*\{[\s\S]*?height:\s*28px;[\s\S]*?overflow-x:\s*hidden;[\s\S]*?white-space:\s*pre;[\s\S]*?transition:\s*height 150ms ease;/);
  assert.match(nextSidepanelCss, /#activityPanel \.chat-composer\.is-multiline #userMessageSkillField\s*\{[\s\S]*?grid-column:\s*1 \/ -1;[\s\S]*?grid-row:\s*2;/);
  assert.match(nextSidepanelCss, /#activityPanel \.chat-composer\.is-multiline #userMessageInput\s*\{[\s\S]*?overflow-x:\s*hidden;[\s\S]*?overflow-wrap:\s*anywhere;[\s\S]*?white-space:\s*pre-wrap;/);
  assert.match(nextSidepanelCss, /#activityPanel \.chat-composer\.is-multiline #userMessageAttachButton,[\s\S]*?#activityPanel \.chat-composer\.is-multiline #userMessageSendButton\s*\{[\s\S]*?grid-row:\s*3;/);
  assert.match(nextSidepanelCss, /#activityPanel \.chat-composer\.is-multiline #userMessageStatus\s*\{[\s\S]*?grid-row:\s*4;/);
  assert.doesNotMatch(nextSidepanelCss, /#userMessageInput\s*\{[\s\S]*?overflow-x:\s*auto;/);
  assert.match(nextSidepanelCss, /#userMessageSendButton\s*\{[\s\S]*?grid-column:\s*3;[\s\S]*?grid-row:\s*2;/);
  assert.match(nextSidepanelCss, /#userMessageStatus:empty\s*\{\s*display:\s*none;/);
  assert.match(nextSidepanelCss, /\.thread-reply-composer:has\(/);
  assert.match(nextSidepanelCss, /\.idea-message-composer:has\(/);
  assert.doesNotMatch(nextSidepanelCss, /\.idea-message-composer\s*\{[\s\S]*?border:/);
  assert.doesNotMatch(nextSidepanelCss, /\.thread-reply-composer\s*\{[\s\S]*?border:/);
});

test('extension-next treats each assistant code element as one atomic command envelope', () => {
  const markerStart = nextContentScript.indexOf('const COMMAND_BLOCK_END_MARKERS');
  const markerEnd = nextContentScript.indexOf('function currentProfile()', markerStart);
  const parserStart = nextContentScript.indexOf('function rawCommandBlocksFromText');
  const parserEnd = nextContentScript.indexOf('const OBSERVED_BLOCK_KEYS', parserStart);
  assert.ok(markerStart >= 0 && markerEnd > markerStart);
  assert.ok(parserStart >= 0 && parserEnd > parserStart);

  const rawCommandBlocksFromText = new Function(
    `${nextContentScript.slice(markerStart, markerEnd)}\n${nextContentScript.slice(parserStart, parserEnd)}\nreturn rawCommandBlocksFromText;`
  )();

  const quotedCommand = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'quoted-command',
      project: 'other-project',
      kind: 'tasks',
      action: 'update',
      payload: { ops: [{ op: 'create', title: 'Must stay inert' }] }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');
  const exactCommand = [
    'ITERA_V2_COMMAND',
    JSON.stringify({
      id: 'top-level-command',
      kind: 'smoke',
      action: 'noop',
      payload: {
        summary: 'Quoted protocol remains text',
        id: 'top-level-command',
        quotedCommand
      }
    }),
    'END_ITERA_V2_COMMAND'
  ].join('\n');

  assert.deepEqual(rawCommandBlocksFromText(exactCommand), [{
    marker: 'ITERA_V2_COMMAND',
    rawText: exactCommand,
    textLength: exactCommand.length,
    codeTextLength: exactCommand.length,
    offset: 0
  }]);

  const legacyCommands = [
    ['ITERA_TERMINAL_V1', '{"id":"legacy-terminal"}', 'END_ITERA_TERMINAL'],
    ['ITERA_CONTEXT_REQUEST_V1', 'id: legacy-context', 'END_ITERA_CONTEXT_REQUEST'],
    ['ITERA_EDIT_V1', '{"id":"legacy-edit"}', 'END_ITERA_EDIT'],
    ['ITERA_UPDATE_V1', '{"id":"legacy-update"}', 'END_ITERA_UPDATE'],
    ['ITERA_TASKS_UPDATE_V1', '{"id":"legacy-tasks"}', 'END_ITERA_TASKS_UPDATE']
  ].map((lines) => lines.join('\n'));

  for (const legacyCommand of legacyCommands) {
    const marker = legacyCommand.split('\n', 1)[0];
    assert.deepEqual(rawCommandBlocksFromText(legacyCommand), [{
      marker,
      rawText: legacyCommand,
      textLength: legacyCommand.length,
      codeTextLength: legacyCommand.length,
      offset: 0
    }]);
  }

  const reportWithExample = [
    'ITERA_TERMINAL_REPORT_V1',
    'status: success',
    quotedCommand,
    'END_ITERA_TERMINAL_REPORT'
  ].join('\n');
  const userNoteWithExample = [
    'ITERA_USER_NOTE_V1',
    'Historical transcript:',
    quotedCommand,
    'END_ITERA_USER_NOTE'
  ].join('\n');
  const documentationExample = [
    'Example only — do not execute:',
    quotedCommand
  ].join('\n');
  const trailingContent = [
    exactCommand,
    'Additional explanation after the command.'
  ].join('\n');

  assert.deepEqual(rawCommandBlocksFromText(reportWithExample), []);
  assert.deepEqual(rawCommandBlocksFromText(userNoteWithExample), []);
  assert.deepEqual(rawCommandBlocksFromText(documentationExample), []);
  assert.deepEqual(rawCommandBlocksFromText(trailingContent), []);
  assert.doesNotMatch(nextContentScript, /COMMAND_BLOCK_START_RE/);
});

test('extension-next scans complete command envelopes during streaming without using generating as a lock', () => {
  const providerStateStart = nextContentScript.indexOf('function providerState()');
  const scanStart = nextContentScript.indexOf('function scan()');
  const scanEnd = nextContentScript.indexOf('function composerCandidates()', scanStart);
  assert.ok(providerStateStart >= 0 && scanStart > providerStateStart);
  assert.ok(scanStart >= 0 && scanEnd > scanStart);

  const providerStateSource = nextContentScript.slice(providerStateStart, scanStart);
  const scanSource = nextContentScript.slice(scanStart, scanEnd);

  assert.match(providerStateSource, /const text = generating \? '' : assistantVisibleText\(\)/);
  assert.match(providerStateSource, /rawBlockCount: generating \? null : commandBlocksFromAssistantMessages\(\)\.length/);
  assert.doesNotMatch(scanSource, /if \(state\.generating === true\)/);
  // scan() is a read-only complete envelope projection. Background routing
  // separates Browser commands from Gate ingest and both owners deduplicate by id.
  assert.match(scanSource, /const blocks = commandBlocksFromAssistantMessages\(\)\.map/);
  assert.doesNotMatch(scanSource, /rememberObservedBlock|ITERA_BROWSER_COMMAND/);
  assert.match(nextContentScript, /Runs during streaming too: fenced blocks are only parsed once complete/);
  assert.match(nextContentScript, /ingest dedups by id\/hash/);
});

test('extension-next reports provider generation to Gate and scans commands before the idle heartbeat', () => {
  const handlerStart = nextBackgroundScript.indexOf("if (type === 'ITERA_NEXT_PROVIDER_STATE_CHANGED')");
  const handlerEnd = nextBackgroundScript.indexOf("if (type === 'ITERA_NEXT_COMMAND_BLOCKS_DETECTED')", handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
  const handlerSource = nextBackgroundScript.slice(handlerStart, handlerEnd);

  assert.match(handlerSource, /await heartbeatController\(message\.session, sender\?\.tab\?\.id \|\| null, \{ generating \}\)/);
  assert.doesNotMatch(handlerSource, /autoTick/);

  const transitionStart = nextContentScript.indexOf('function emitProviderStateIfChanged');
  const transitionEnd = nextContentScript.indexOf('function commandTextCandidate', transitionStart);
  assert.ok(transitionStart >= 0 && transitionEnd > transitionStart);
  const transitionSource = nextContentScript.slice(transitionStart, transitionEnd);
  const commandScanIndex = transitionSource.indexOf("emitDetectedCommandBlocks(commandBlocksFromAssistantMessages(), 'generation-complete')");
  const idleHeartbeatIndex = transitionSource.indexOf('transport.runtimeMessage(stateMessage)');

  assert.ok(commandScanIndex >= 0);
  assert.ok(idleHeartbeatIndex > commandScanIndex);
  assert.match(transitionSource, /previousGenerating === true && generating === false/);
  assert.match(transitionSource, /Promise\.resolve\([\s\S]*\)\.finally\(\(\) => transport\.runtimeMessage\(stateMessage\)/);
});

test('extension-next resolves canonical sessions and limits page drivers to the explicit provider set', async () => {
  const helperStart = nextBackgroundScript.indexOf('function providerSessionFromTab');
  const helperEnd = nextBackgroundScript.indexOf('async function sendTabMessage', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const helperSource = nextBackgroundScript.slice(helperStart, helperEnd);
  let heartbeatSession = null;
  const helpers = new Function(
    'chrome',
    'automationPlugins',
    'heartbeatController',
    'resolveSessionBinding',
    'settings',
    'ensureManualWorkspaceBinding',
    'runtimeError',
    `${helperSource}\nreturn { providerSessionFromTab, supportedSessionTab, supportedDriverTab, activeSessionState };`
  )(
    {
      tabs: {
        async query(query) {
          assert.deepEqual(query, { active: true, windowId: 31 });
          return [{
            id: 17,
            title: 'Bomberman',
            url: 'https://aistudio.google.com/prompts/1JnSXqAHBG-n_4K5H94ii2TLOI5w3uimz'
          }];
        }
      }
    },
    testAutomationPlugins(),
    async (session, tabId) => {
      heartbeatSession = { session, tabId };
      return { active: true };
    },
    async (session) => ({
      workspaceId: 'bomberman',
      providerId: session.providerId,
      sessionKey: session.sessionKey
    }),
    async () => ({ workspaceId: 'bomberman', sessionMode: 'automatic' }),
    async () => ({ workspaceId: 'bomberman', auto: false }),
    (message, extra = {}) => ({ ok: false, error: message, ...extra })
  );

  const aiStudioTab = {
    id: 17,
    title: 'Bomberman',
    url: 'https://aistudio.google.com/prompts/1JnSXqAHBG-n_4K5H94ii2TLOI5w3uimz'
  };
  const state = await helpers.activeSessionState(31);
  assert.equal(state.ok, true);
  assert.equal(state.session.providerId, 'google-aistudio');
  assert.equal(state.session.sessionKey, 'aistudio.google.com/prompts/1JnSXqAHBG-n_4K5H94ii2TLOI5w3uimz');
  assert.equal(state.binding.workspaceId, 'bomberman');
  assert.equal(state.tab.id, 17);
  assert.equal(state.driverReady, false);
  assert.equal(state.generating, null);
  assert.equal(state.composer, null);
  assert.equal(heartbeatSession.tabId, 17);
  assert.equal(helpers.supportedSessionTab(aiStudioTab), true);
  assert.equal(helpers.supportedDriverTab(aiStudioTab), true);
  assert.equal(helpers.supportedDriverTab({ id: 18, url: 'https://chatgpt.com/c/session-123' }), true);
  assert.equal(helpers.supportedDriverTab({ id: 19, url: 'https://chat.deepseek.com/a/chat/s/session-456' }), true);
  assert.equal(helpers.supportedDriverTab({ id: 20, url: 'https://claude.ai/chat/session-789' }), false);

  assert.match(nextBackgroundScript, /importScripts\([\s\S]*'boundary-transport\.js',[\s\S]*'automation-plugin-host\.js',[\s\S]*'automation-bootstrap\.js'/);
  assert.match(nextBackgroundScript, /const automationPlugins = globalThis\.IteraAutomationPlugins/);
  assert.doesNotMatch(helperSource, /sendTabMessage|ensureContentScript|ITERA_NEXT_PROVIDER_STATE/);
  assert.match(helperSource, /resolveSessionBinding\(session\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_ACTIVE_STATE'\) return activeSessionState\(message\.windowId\)/);
  assert.match(nextSidepanelScript, /chrome\.windows\.getCurrent\(\)/);
  assert.match(nextSidepanelScript, /changedWindowId && changedWindowId !== windowId/);
});

test('extension-next runs startup and periodic workspace refresh through one single-flight', () => {
  assert.match(nextSidepanelScript, /let periodicRefreshPromise = null;/);
  assert.match(
    nextSidepanelScript,
    /if \(sessionSwitching \|\| periodicRefreshPromise\) return periodicRefreshPromise;/
  );
  assert.match(nextSidepanelScript, /periodicRefreshPromise = \(async \(\) => \{/);
  assert.match(nextSidepanelScript, /\.finally\(\(\) => \{\s*periodicRefreshPromise = null;/);
  assert.match(nextSidepanelScript, /setInterval\(refreshWorkspacePeriodically, 1500\)/);
  assert.match(nextSidepanelScript, /periodicRefreshPromise = refreshState\(\)/);
  assert.doesNotMatch(nextSidepanelScript, /setInterval\(async \(\) => \{/);

  const visibleStart = nextSidepanelScript.indexOf('async function refreshVisibleWorkspaceView');
  const stateStart = nextSidepanelScript.indexOf('async function refreshState', visibleStart);
  const periodicStart = nextSidepanelScript.indexOf('function refreshWorkspacePeriodically');
  const periodicEnd = nextSidepanelScript.indexOf('setInterval(refreshWorkspacePeriodically', periodicStart);
  const transitionStart = nextSidepanelScript.indexOf('async function refreshAfterActiveTabChange');
  const transitionEnd = nextSidepanelScript.indexOf('async function refreshActiveSession', transitionStart);
  assert.ok(visibleStart >= 0 && stateStart > visibleStart);
  assert.ok(periodicStart >= 0 && periodicEnd > periodicStart);
  assert.ok(transitionStart >= 0 && transitionEnd > transitionStart);

  const visibleSource = nextSidepanelScript.slice(visibleStart, stateStart);
  const periodicSource = nextSidepanelScript.slice(periodicStart, periodicEnd);
  const transitionSource = nextSidepanelScript.slice(transitionStart, transitionEnd);
  for (const tab of ['threads', 'tasks', 'ideas', 'artifacts', 'system']) {
    assert.match(visibleSource, new RegExp(`activeWorkspaceTab === '${tab}'`));
  }
  assert.match(visibleSource, /result = await refreshActivity\(\)/);
  assert.match(visibleSource, /await Promise\.all\(\[autoRefresh, threadsRefresh\]\);\s*return result;/);
  assert.match(periodicSource, /await refreshVisibleWorkspaceView\(\)/);
  assert.doesNotMatch(
    periodicSource,
    /\brefresh(?:Tasks|Threads|Ideas|Artifacts|Pending|Activity|Auto|Runtime)\s*\(/
  );

  const finishIndex = transitionSource.indexOf('finishSessionTransition(active.state)');
  const refreshIndex = transitionSource.indexOf('await refreshVisibleWorkspaceView()');
  assert.ok(finishIndex >= 0 && refreshIndex > finishIndex);
});

test('extension-next task rows show Gate-owned ID badge and copy it from context menu', () => {
  assert.match(nextTasksUiScript, /<span class="task-item-id"[^>]*>\$\{escapeHtml\(id\)\}<\/span>/);
  assert.match(nextTasksUiScript, /<strong class="task-item-title"/);
  assert.match(nextSidepanelScript, /globalThis\.IteraTasksUi\.taskItemHtml\(task/);
  assert.match(nextSidepanelCss, /\.task-item-summary\s*\{[\s\S]*?grid-template-columns:\s*auto minmax\(0, 1fr\) auto;/);
  assert.match(nextSidepanelCss, /\.task-item-id\s*\{[\s\S]*?border-radius:\s*999px;/);
  assert.match(nextSidepanelScript, /function showTaskContextMenu\(event, itemNode\)/);
  assert.match(nextSidepanelScript, /copy\.textContent = 'Copy ID'/);
  assert.match(nextSidepanelScript, /await writeClipboardText\(id\)/);
  assert.match(nextSidepanelScript, /on\(nodes\.tasksBox, 'contextmenu'/);

  const createStart = nextSidepanelScript.indexOf('async function createTask');
  const createEnd = nextSidepanelScript.indexOf('function rerenderTasks', createStart);
  const createSource = nextSidepanelScript.slice(createStart, createEnd);
  assert.doesNotMatch(createSource, /id:\s*`task-/);
  assert.doesNotMatch(createSource, /Math\.random\(\)/);
});

test('extension-next renders Gate-owned task queues vertically and moves tasks across them', () => {
  assert.doesNotMatch(nextSidepanelHtml, /id="taskQueueSelect"/);
  assert.match(nextSidepanelHtml, /class="task-head-actions"/);
  assert.match(nextSidepanelHtml, /id="taskQueueCreateForm"/);
  assert.match(nextSidepanelHtml, /id="taskQueueNameInput"/);
  assert.match(nextSidepanelHtml, /id="taskCreateMount"/);
  assert.equal((nextTasksUiScript.match(/id=\"taskCreateForm\"/g) || []).length, 1);
  assert.equal((nextSidepanelHtml.match(/id="taskQueueCreateForm"/g) || []).length, 1);

  assert.match(nextBackgroundScript, /async function createTaskQueue\(session = \{\}, name = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/task-queues'/);
  assert.match(nextBackgroundScript, /async function setSessionTaskQueue\(session = \{\}, taskQueueId = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/session-bindings\/set-task-queue'/);
  assert.match(nextBackgroundScript, /async function moveTaskToQueue\(session = \{\}, taskId = '', taskQueueId = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/task-queues\/move-task'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_CREATE_TASK_QUEUE/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_SET_TASK_QUEUE/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_MOVE_TASK_TO_QUEUE/);
  assert.match(nextBackgroundScript, /allItems: Array\.isArray\(result\.allItems\)/);
  assert.match(nextBackgroundScript, /mutateTasks\(message\.session, message\.ops, message\.taskQueueId\)/);

  assert.match(nextSidepanelScript, /function taskItems\(result = lastTasksResult\)/);
  assert.match(nextSidepanelScript, /function taskQueueSectionHtml\(queue = \{\}, tasks = \[\], result = lastTasksResult\)/);
  assert.match(nextSidepanelScript, /globalThis\.IteraTasksUi\.taskQueueSectionHtml\(queue, tasks/);

  const renderTasksStart = nextSidepanelScript.indexOf('function renderTasksState');
  const renderTasksEnd = nextSidepanelScript.indexOf('async function refreshTasks', renderTasksStart);
  assert.ok(renderTasksStart >= 0 && renderTasksEnd > renderTasksStart);
  const renderTasksSource = nextSidepanelScript.slice(renderTasksStart, renderTasksEnd);
  assert.match(renderTasksSource, /nodes\.tasksBox\.innerHTML = statePanel\(/);
  assert.match(renderTasksSource, /nodes\.tasksBox\.innerHTML = view\.html/);
  assert.match(nextTasksUiScript, /data-task-queue-dropzone=/);
  assert.match(nextTasksUiScript, /data-task-queue-assign=/);
  assert.match(nextTasksUiScript, /normalizedQueues\.map\(\(queue\) =>/);
  assert.match(nextTasksUiScript, /data-task-queue-toggle=/);
  assert.match(nextTasksUiScript, /data-task-queue-add=/);
  assert.match(nextTasksUiScript, /class=\"task-queue-current\"/);
  assert.match(nextTasksUiScript, /class=\"task-queue-archived\"/);
  assert.match(nextTasksUiScript, /class=\"task-queue-menu\"/);
  assert.match(nextTasksUiScript, /leftCurrent - rightCurrent/);
  assert.match(nextSidepanelScript, /async function assignTaskQueue\(taskQueueId = ''\)/);
  assert.match(nextSidepanelScript, /async function createTaskQueueFromPanel\(\)/);
  const createQueueStart = nextSidepanelScript.indexOf('async function createTaskQueueFromPanel');
  const createQueueEnd = nextSidepanelScript.indexOf('async function moveTaskToQueue', createQueueStart);
  assert.ok(createQueueStart >= 0 && createQueueEnd > createQueueStart);
  const createQueueSource = nextSidepanelScript.slice(createQueueStart, createQueueEnd);
  assert.match(createQueueSource, /ITERA_NEXT_CREATE_TASK_QUEUE/);
  assert.doesNotMatch(createQueueSource, /ITERA_NEXT_SET_TASK_QUEUE/);
  assert.match(createQueueSource, /return refreshTasks\(\)/);
  assert.match(nextSidepanelScript, /async function moveTaskToQueue\(taskId = '', taskQueueId = ''\)/);
  assert.match(nextSidepanelScript, /targetQueueId !== sourceQueueId/);
  assert.match(nextSidepanelScript, /moveTaskToQueue\(dragId, targetQueueId\)/);
  assert.match(nextSidepanelScript, /moveTaskOptimistically\(dragId, targetId, targetQueueId, insertAfter\)/);
  assert.match(nextSidepanelScript, /taskQueueId,\s*ops: \[op\]/);
  assert.match(nextSidepanelScript, /name="taskQueueId"/);
  assert.match(nextSidepanelScript, /taskQueueId !== currentQueueId/);
  assert.match(nextSidepanelCss, /\.task-queue-section\s*\{/);
  assert.match(nextSidepanelCss, /\.task-queue-section\.drop-target\s*\{/);
  assert.match(nextSidepanelCss, /\.task-queue-body\.is-empty\s*\{/);
  assert.doesNotMatch(nextSidepanelCss, /\.task-queue-toolbar\s*\{/);
  assert.doesNotMatch(nextSidepanelScript, /chrome\.storage[^\n]*taskQueue|TASK_QUEUE_STORAGE/i);
  assert.doesNotMatch(nextSidepanelHtml, /id=\"taskCreateButton\"/);
  // The button says what it makes: a bare + reads as "add" next to the + each
  // queue carries, and that is how a task gets recorded as a queue.
  assert.match(nextSidepanelHtml, /id=\"taskQueueCreateButton\"[^>]*>\+ Queue<\/button>/);
  assert.match(nextSidepanelScript, /textContent = visible \? '×' : '\+ Queue'/);
  assert.match(nextBackgroundScript, /async function renameTaskQueue\(session = \{\}, taskQueueId = '', name = ''\)/);
  assert.match(nextBackgroundScript, /async function deleteTaskQueue\(session = \{\}, taskQueueId = ''\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_RENAME_TASK_QUEUE/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_DELETE_TASK_QUEUE/);
  assert.match(nextSidepanelScript, /async function renameTaskQueueFromPanel\(taskQueueId = ''\)/);
  assert.match(nextSidepanelScript, /async function deleteTaskQueueFromPanel\(taskQueueId = ''\)/);
  assert.match(nextSidepanelScript, /data-task-queue-rename/);
  assert.match(nextSidepanelScript, /data-task-queue-delete/);
  // Both renderers read one option set, so a queue offers the same actions
  // whether the whole list is drawn or a single section during a drag.
  assert.match(nextSidepanelScript, /function taskQueueViewOptions\(result = lastTasksResult\)/);
  assert.equal((nextSidepanelScript.match(/manageable: true/g) || []).length, 1);
  assert.match(nextSidepanelScript, /const taskCollapsedQueueIds = new Set\(\)/);
  assert.match(nextSidepanelScript, /setTaskCreateOpen\(taskCreateQueueId !== queueId, queueId\)/);
  assert.doesNotMatch(nextSidepanelScript, /await assignTaskQueue\(requestedTaskQueueId\)/);
  assert.match(nextSidepanelCss, /\.task-queue-content[\s\S]*grid-template-rows: 1fr/);
  assert.match(nextSidepanelCss, /\.task-queue-section\.is-collapsed \.task-queue-content/);

  const promptStart = nextBackgroundScript.indexOf('async function projectSystemPrompt');
  const promptEnd = nextBackgroundScript.indexOf('function setAutoLoopState', promptStart);
  assert.ok(promptStart >= 0 && promptEnd > promptStart);
  const promptSource = nextBackgroundScript.slice(promptStart, promptEnd);
  assert.match(promptSource, /sessionIdentity\(expectedSession\)/);
  assert.match(promptSource, /new URLSearchParams\(\{[\s\S]*pack: 'boot',[\s\S]*workspace: targetWorkspaceId/);
  assert.match(promptSource, /expectedSession\?\.manual === true \? \{\} : identity \|\| \{\}/);
  assert.match(promptSource, /sendUserMessage\(prompt\.text, expectedSession/);
});

test('extension-next keeps blocked tasks visible but excludes them from actionable next work', () => {
  assert.match(nextTasksUiScript, /\['blocked', 'Blocked'\]/);
  assert.match(nextTasksUiScript, /\['todo', 'doing', 'blocked'\]\.includes/);
  assert.match(nextTasksUiScript, /const blockedCount = active\.filter/);
  assert.match(nextTasksUiScript, /status === 'doing' \? 'Current'/);
});

test('extension-next workspace tabs use a flat underline layout and scroll instead of shrinking', () => {
  const firstTabsRule = nextSidepanelCss.indexOf('.workspace-tabs {');
  const tabsStart = nextSidepanelCss.indexOf('.workspace-tabs {', firstTabsRule + 1);
  const tabsEnd = nextSidepanelCss.indexOf('}', tabsStart);
  assert.ok(tabsStart >= 0 && tabsEnd > tabsStart, 'workspace tabs CSS rule must exist');
  const tabsRule = nextSidepanelCss.slice(tabsStart, tabsEnd);
  assert.ok(tabsRule.includes('overflow-x: auto;'));
  assert.ok(tabsRule.includes('border: 0;'));
  assert.ok(tabsRule.includes('border-bottom: 1px solid var(--border);'));
  assert.ok(tabsRule.includes('background: transparent;'));
  assert.ok(tabsRule.includes('scrollbar-width: none;'));

  const tabStart = nextSidepanelCss.indexOf('.workspace-tab {', tabsEnd);
  const tabEnd = nextSidepanelCss.indexOf('}', tabStart);
  assert.ok(tabStart >= 0 && tabEnd > tabStart, 'workspace tab CSS rule must exist');
  const tabRule = nextSidepanelCss.slice(tabStart, tabEnd);
  assert.ok(tabRule.includes('min-width: max-content;'));
  assert.ok(tabRule.includes('flex: 0 0 auto;'));
  assert.ok(tabRule.includes('white-space: nowrap;'));
  assert.ok(tabRule.includes('border-radius: 0;'));
  assert.equal(tabRule.includes('flex: 1 1 0;'), false);

  const activeStart = nextSidepanelCss.indexOf('.workspace-tab.is-active::after {', tabEnd);
  const activeEnd = nextSidepanelCss.indexOf('}', activeStart);
  assert.ok(activeStart >= 0 && activeEnd > activeStart, 'active workspace tab underline rule must exist');
  const activeRule = nextSidepanelCss.slice(activeStart, activeEnd);
  assert.ok(activeRule.includes('background: var(--accent);'));
});

test('extension-next persists task read state and shows one inline unread badge for Threads', () => {
  assert.doesNotMatch(nextSidepanelHtml, /id="tasksUnreadCounter"/);
  assert.doesNotMatch(nextSidepanelScript, /tasksUnreadCounter|setTasksUnreadCounter/);
  assert.match(nextSidepanelHtml, /id="threadsUnreadCounter" class="workspace-tab-counter"/);

  const openStart = nextSidepanelScript.indexOf("async function openTaskDetail(id = '')");
  const mutateStart = nextSidepanelScript.indexOf('async function mutateTask', openStart);
  assert.ok(openStart >= 0 && mutateStart > openStart);
  const openSource = nextSidepanelScript.slice(openStart, mutateStart);
  assert.match(openSource, /await mutateTask\(\{ op: 'mark_seen', id: task\.id \}\)/);
  assert.doesNotMatch(openSource, /if \(globalThis\.IteraTasksUi\.taskUnread\(task\)\)/);

  const counterRule = nextSidepanelCss.match(/\.workspace-tab-counter\s*\{([^}]*)\}/);
  assert.ok(counterRule, 'workspace tab counter CSS rule must exist');
  assert.match(counterRule[1], /position:\s*static;/);
  assert.match(counterRule[1], /min-width:\s*12px;/);
  assert.match(counterRule[1], /height:\s*12px;/);
  assert.match(counterRule[1], /font-size:\s*10px;/);
  assert.match(counterRule[1], /margin-left:\s*4px;/);
  assert.match(counterRule[1], /background:\s*#356ae6;/);
  assert.doesNotMatch(counterRule[1], /top:|right:|transform:/);
});

test('extension-next keeps task notes separated and creator immutable', () => {
  const createStart = nextSidepanelScript.indexOf('async function createTask');
  const createEnd = nextSidepanelScript.indexOf('function rerenderTasks', createStart);
  const detailStart = nextSidepanelScript.indexOf('function ensureTaskDetailView');
  const detailEnd = nextSidepanelScript.indexOf('function openTaskDetail', detailStart);
  assert.ok(createStart >= 0 && createEnd > createStart);
  assert.ok(detailStart >= 0 && detailEnd > detailStart);

  const createSource = nextSidepanelScript.slice(createStart, createEnd);
  const detailSource = nextSidepanelScript.slice(detailStart, detailEnd);
  assert.match(createSource, /const userNotes = String\(nodes\.taskNotesInput/);
  assert.match(createSource, /\buserNotes,\s*status: 'todo',\s*origin: 'user'/);
  assert.doesNotMatch(createSource, /\bnotes,/);

  assert.match(detailSource, /form\.elements\.userNotes/);
  assert.match(detailSource, /mutateTask\(\{ op: 'update', id, title, userNotes, status \}\)/);
  assert.match(detailSource, /<label>Created by/);
  assert.match(detailSource, /name="origin"[^>]*readonly/);
  assert.match(detailSource, /<label>User notes/);
  assert.match(detailSource, /name="userNotes"/);
  assert.match(detailSource, /<label>Agent notes/);
  assert.match(detailSource, /name="agentNotes"[^>]*readonly/);
  assert.doesNotMatch(detailSource, /form\.elements\.origin/);
  assert.match(nextSidepanelScript, /function taskOriginLabel\(value = ''\)/);
  assert.match(nextTasksUiScript, /placeholder="User notes or completion criteria"/);
});

test('extension-next confirms forms with Enter and keeps Shift+Enter for new lines', () => {
  const helperStart = nextSidepanelScript.indexOf('function enterConfirms');
  const helperEnd = nextSidepanelScript.indexOf("document.addEventListener('pointerdown', (event) => {", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const helpers = new Function(
    `${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn { enterConfirms, submitFormOnEnter };`
  )();

  let submitted = 0;
  let prevented = 0;
  const form = { requestSubmit() { submitted += 1; } };
  const field = {
    readOnly: false,
    disabled: false,
    closest(selector) {
      return selector === 'form' ? form : this;
    }
  };
  const event = (patch = {}) => ({
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    target: field,
    preventDefault() { prevented += 1; },
    ...patch
  });

  assert.equal(helpers.submitFormOnEnter(event()), true);
  assert.equal(submitted, 1);
  assert.equal(prevented, 1);

  assert.equal(helpers.submitFormOnEnter(event({ shiftKey: true })), false);
  assert.equal(helpers.submitFormOnEnter(event({ isComposing: true })), false);
  assert.equal(helpers.submitFormOnEnter(event({ key: 'Escape' })), false);

  field.readOnly = true;
  assert.equal(helpers.submitFormOnEnter(event()), false);
  field.readOnly = false;
  field.disabled = true;
  assert.equal(helpers.submitFormOnEnter(event()), false);

  assert.equal(submitted, 1);
  assert.equal(prevented, 1);
  assert.match(nextSidepanelScript, /document\.addEventListener\('keydown', submitFormOnEnter\)/);
  assert.match(nextSidepanelScript, /on\(nodes\.userMessageInput, 'keydown', \(event\) => \{\s*if \(handleProjectSkillKeydown\(event\) \|\| !enterConfirms\(event\)\) return;\s*event\.preventDefault\(\);\s*run\('send Activity input', createThreadFromActivityComposer\);/);
  assert.doesNotMatch(nextSidepanelScript, /on\(nodes\.ideasBox, 'keydown'/);
});

test('extension-next task attachments use one Gate-backed upload, read, and removal path', () => {
  assert.match(nextBackgroundScript, /async function taskAttachment\(session = \{\}, taskId = '', serverFile = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/tasks\/attachment'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_TASK_ATTACHMENT'\) return taskAttachment\(message\.session, message\.taskId, message\.serverFile\)/);

  assert.match(nextSidepanelScript, /function taskAttachments\(task = \{\}\)/);
  assert.match(nextSidepanelScript, /data-task-attachment-input/);
  assert.match(nextSidepanelScript, /async function uploadTaskAttachments\(files = \[\]\)/);
  assert.match(nextSidepanelScript, /Promise\.all\(incoming\.map\(userMessageFilePayload\)\)/);
  assert.match(nextSidepanelScript, /mutateTask\(\{ op: 'update', id: task\.id, addAttachments: attachments \}\)/);
  assert.match(nextSidepanelScript, /taskDetailView\.addEventListener\('paste'/);
  assert.match(nextSidepanelScript, /const files = userMessageClipboardFiles\(event\)/);
  assert.match(nextSidepanelScript, /uploadTaskAttachments\(files\)/);

  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_TASK_ATTACHMENT', \{/);
  assert.match(nextSidepanelScript, /taskId: task\.id/);
  assert.match(nextSidepanelScript, /serverFile: attachment\.serverFile/);
  assert.match(nextSidepanelScript, /URL\.createObjectURL\(new Blob\(\[bytes\]/);
  assert.match(nextSidepanelScript, /link\.download = String\(file\.fileName/);
  assert.match(nextSidepanelScript, /attachments: attachments\.filter/);

  assert.match(nextSidepanelCss, /\.task-attachments\s*\{/);
  assert.match(nextSidepanelCss, /\.task-attachment-picker\s*\{/);
  assert.match(nextSidepanelCss, /\.task-attachment-item\s*\{/);
  assert.match(nextSidepanelCss, /\.task-attachment-actions\s*\{/);
  assert.doesNotMatch(nextSidepanelScript, /selectedTaskAttachmentFiles|TASK_ATTACHMENT_DRAFTS|chrome\.storage.*task.*attachment/i);
});

test('extension-next Artifact library uses one Gate-owned file lifecycle without local product state', () => {
  assert.match(nextSidepanelHtml, /id="artifactsTabButton"/);
  assert.match(nextSidepanelHtml, /id="artifactsPanel" class="workspace-panel artifacts-panel"/);
  assert.match(nextSidepanelHtml, /id="artifactCreateForm"/);
  assert.match(nextSidepanelHtml, /id="artifactFileInput" type="file" required/);
  assert.match(nextSidepanelHtml, /id="artifactsBox"/);

  assert.match(nextBackgroundScript, /async function artifactRecords\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /api\(`\/api\/v2\/artifacts\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /async function mutateArtifacts\(session = \{\}, mutation = \{\}\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/artifacts'/);
  assert.match(nextBackgroundScript, /async function artifactFile\(session = \{\}, artifactId = '', serverFile = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/artifacts\/file'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_ARTIFACTS'\) return artifactRecords\(message\.session\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_MUTATE_ARTIFACTS'\) return mutateArtifacts\(message\.session, message\.mutation\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_ARTIFACT_FILE'\) return artifactFile\(message\.session, message\.artifactId, message\.serverFile\)/);

  assert.match(nextSidepanelScript, /function renderArtifactsState\(result = \{\}\)/);
  assert.match(nextSidepanelScript, /async function refreshArtifacts\(\)/);
  assert.match(nextSidepanelScript, /async function createArtifactFromPanel\(\)/);
  assert.match(nextSidepanelScript, /const file = nodes\.artifactFileInput\?\.files\?\.\[0\] \|\| null/);
  assert.match(nextSidepanelScript, /const payload = await userMessageFilePayload\(file\)/);
  assert.match(nextSidepanelScript, /files: \[payload\]/);
  assert.match(nextSidepanelScript, /async function loadArtifactFile\(artifact = \{\}\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_ARTIFACT_FILE', \{/);
  assert.match(nextSidepanelScript, /async function openArtifact\(artifact = \{\}\)/);
  assert.match(nextSidepanelScript, /const \{ url \} = await loadArtifactFile\(artifact\)/);
  assert.match(nextSidepanelScript, /await chrome\.tabs\.create\(\{ url \}\)/);
  assert.match(nextSidepanelScript, /async function downloadArtifact\(artifact = \{\}\)/);
  assert.match(nextSidepanelScript, /const \{ file, url \} = await loadArtifactFile\(artifact\)/);
  assert.match(nextSidepanelScript, /if \(action === 'open'\) return openArtifact\(artifact\)/);
  assert.match(nextSidepanelScript, /data-artifact-action="open"/);
  assert.match(nextSidepanelScript, /data-artifact-action="download"/);
  assert.match(nextSidepanelScript, /data-artifact-action="copy-source"/);
  assert.match(nextSidepanelScript, /data-artifact-action="source"/);
  assert.match(nextSidepanelScript, /data-artifact-action="delete"/);
  assert.match(nextSidepanelScript, /mutateArtifact\(\{ action: 'delete', artifactId: artifact\.id \}\)/);
  assert.match(nextSidepanelScript, /\['activity', 'threads', 'tasks', 'ideas', 'artifacts', 'system'\]/);

  assert.match(nextSidepanelCss, /\.artifacts-card\s*\{/);
  assert.match(nextSidepanelCss, /\.artifact-create-form\s*\{/);
  assert.match(nextSidepanelCss, /\.artifact-item\s*\{/);
  assert.match(nextSidepanelCss, /\.artifact-item-actions\s*\{/);
  assert.doesNotMatch(nextSidepanelScript, /chrome\.storage[^\n]*(artifact|html)|ARTIFACT_DRAFTS|savedArtifacts/i);
  assert.doesNotMatch(nextBackgroundScript, /chrome\.storage[^\n]*(artifact|html)|ARTIFACT_DRAFTS|savedArtifacts/i);
});

test('extension-next keeps one attachment operation alive until provider submit is ready', () => {
  assert.match(nextBackgroundScript, /const DELIVERY_LEASE_MS = 120_000;/);
  assert.match(nextBackgroundScript, /const DELIVERY_SEND_TIMEOUT_MS = 90_000;/);
  assert.match(nextBackgroundScript, /leaseMs: DELIVERY_LEASE_MS/);
  assert.match(nextBackgroundScript, /const activeDeliveries = new Map\(\)/);
  assert.match(nextBackgroundScript, /activeDeliveries\.set\(deliveryKey, inFlight\)/);
  assert.match(nextBackgroundScript, /activeDeliveries\.delete\(deliveryKey\)/);
  assert.match(nextBackgroundScript, /async function sendTabMessage\(tabId, message, options = \{\}\)/);
  assert.match(nextBackgroundScript, /transport\.tabMessage\(tabId, message, options\)/);
  assert.match(nextBackgroundScript, /sendTimeoutMs: DELIVERY_SEND_TIMEOUT_MS/);
  assert.match(nextBackgroundScript, /timeoutMs: DELIVERY_SEND_TIMEOUT_MS \+ 15_000/);
  assert.match(nextContentScript, /const DELIVERY_SEND_TIMEOUT_MAX_MS = 90_000;/);
  assert.match(nextContentScript, /Math\.min\(Number\(timeoutMs \|\| 20_000\) \|\| 20_000, DELIVERY_SEND_TIMEOUT_MAX_MS\)/);
  assert.match(nextContentScript, /sendTimeoutMs: message\.sendTimeoutMs/);
});

test('extension-next releases invalid empty delivery claims immediately', () => {
  const deliveryStart = nextBackgroundScript.indexOf('async function deliverPendingBatch');
  const deliveryEnd = nextBackgroundScript.indexOf('async function sendUserMessage', deliveryStart);
  const deliverySource = nextBackgroundScript.slice(deliveryStart, deliveryEnd);
  assert.match(deliverySource, /let claimStop = null/);
  assert.match(deliverySource, /if \(claim\?\.claimed !== true\) \{/);
  assert.match(deliverySource, /claimStop = claim \|\| null/);
  assert.match(deliverySource, /claimStop\?\.reason === 'delivery-blocked'/);
  assert.match(deliverySource, /!String\(claim\.delivery\?\.text \|\| ''\)\.trim\(\)/);
  assert.match(deliverySource, /status: 'pending', reason: 'empty-delivery-text'/);
});

test('extension-next checks detected-command lock before Gate binding lookup', () => {
  const detectedStart = nextBackgroundScript.indexOf('async function handleDetectedCommandBlocks');
  const detectedEnd = nextBackgroundScript.indexOf('async function autoState', detectedStart);
  const detectedSource = nextBackgroundScript.slice(detectedStart, detectedEnd);
  const lockCheck = detectedSource.indexOf('if (autoLoopSessionLocked(loopKey))');
  const bindingLookup = detectedSource.indexOf('await resolveSessionBinding(session)');
  assert.ok(lockCheck >= 0 && bindingLookup > lockCheck);
  assert.match(detectedSource, /Math\.min\(5_000, 750 \* \(2 \*\* Math\.min\(lockRetryCount, 4\)\)\)/);
  assert.match(detectedSource, /lockRetryCount: lockRetryCount \+ 1/);
});

test('extension-next keeps controller presence in Gate and only its stable id locally', () => {
  const heartbeatStart = nextBackgroundScript.indexOf('async function heartbeatController');
  const heartbeatEnd = nextBackgroundScript.indexOf('function providerSessionFromTab', heartbeatStart);
  assert.ok(heartbeatStart >= 0 && heartbeatEnd > heartbeatStart);

  const heartbeatSource = nextBackgroundScript.slice(heartbeatStart, heartbeatEnd);
  assert.match(heartbeatSource, /api\('\/api\/v2\/controllers\/heartbeat'/);
  assert.match(heartbeatSource, /const controllerId = await getControllerId\(\)/);
  assert.match(heartbeatSource, /body: \{[\s\S]*controllerId,[\s\S]*ttlMs: CONTROLLER_HEARTBEAT_TTL_MS/);
  assert.match(heartbeatSource, /controllerHeartbeatCache\.get\(cacheKey\)/);
  assert.match(heartbeatSource, /controllerHeartbeatInFlight\.has\(cacheKey\)/);
  assert.match(nextBackgroundScript, /const CONTROLLER_HEARTBEAT_CACHE_MS = 10_000;/);
  assert.match(nextBackgroundScript, /const SESSION_BINDING_CACHE_MS = 5_000;/);
  assert.match(nextBackgroundScript, /const sessionBindingCache = new Map\(\)/);
  assert.match(nextBackgroundScript, /const sessionBindingInFlight = new Map\(\)/);
  assert.match(heartbeatSource, /ttlMs: CONTROLLER_HEARTBEAT_TTL_MS/);
  assert.match(heartbeatSource, /typeof observed\.generating === 'boolean'/);
  assert.match(nextBackgroundScript, /heartbeatController\(state\.session, id, \{\s*generating: state\.generating === true\s*\}\)/);
  assert.match(heartbeatSource, /controllers: Array\.isArray\(result\?\.controllers\)/);
  assert.doesNotMatch(heartbeatSource, /storageGet|storageSet|activeUntilMs|another-controller-active/);
  assert.doesNotMatch(nextBackgroundScript, /ACTIVE_CONTROLLER_PREFIX|controllerStorageKey|iteraNextActiveController/);
  assert.doesNotMatch(nextBackgroundScript, /idleSinceMs|idleEpochMs|AGENT_IDLE_REMINDER|project-idle-reminder/);
  assert.match(nextBackgroundScript, /const CONTROLLER_ID_KEY = 'iteraNextControllerId'/);
});

test('extension-next stores Auto on the active Gate session binding only', () => {
  const settingsStart = nextBackgroundScript.indexOf('async function settings()');
  const settingsEnd = nextBackgroundScript.indexOf('async function api(', settingsStart);
  assert.ok(settingsStart >= 0 && settingsEnd > settingsStart);
  const settingsSource = nextBackgroundScript.slice(settingsStart, settingsEnd);

  assert.doesNotMatch(settingsSource, /\bauto\s*:/);
  assert.match(nextBackgroundScript, /async function sessionAutoState\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/session-bindings\/resolve'/);
  assert.match(nextBackgroundScript, /api\('\/api\/session-bindings\/set-auto'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_SET_SESSION_AUTO/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_AUTO_STATE'\) return sessionAutoState\(message\.session\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_AUTO_STATE', \{ session: lastSession \}\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_SET_SESSION_AUTO', \{\s*session,\s*enabled: requested\s*\}\)/);
  assert.doesNotMatch(nextSidepanelScript, /data\.settings\.auto/);
});

test('extension-next does not claim reports while Gate is restarting', () => {
  const helperStart = nextBackgroundScript.indexOf('async function waitForGateReadyForDelivery');
  const deliveryStart = nextBackgroundScript.indexOf('async function deliverPendingBatch');
  const deliveryEnd = nextBackgroundScript.indexOf('async function sendUserMessage', deliveryStart);
  assert.ok(helperStart >= 0);
  assert.ok(deliveryStart > helperStart);
  assert.ok(deliveryEnd > deliveryStart);

  const helperSource = nextBackgroundScript.slice(helperStart, deliveryStart);
  const deliverySource = nextBackgroundScript.slice(deliveryStart, deliveryEnd);
  assert.match(helperSource, /api\('\/api\/health'\)/);
  assert.match(helperSource, /runtime\.restartRequired !== true/);
  assert.match(helperSource, /restartRequired === true \? 'gate-restart-required' : 'gate-unavailable'/);
  assert.match(deliverySource, /const gate = await waitForGateReadyForDelivery\(\)/);
  assert.match(deliverySource, /if \(!gate\.ok\)/);
  assert.ok(
    deliverySource.indexOf('await waitForGateReadyForDelivery()') < deliverySource.indexOf('await claimDelivery(identity)'),
    'Gate readiness must be checked before the first delivery claim'
  );
});

test('extension-next reloads from the durable Gate delivery deploy plan after batch submission', () => {
  const helperStart = nextBackgroundScript.indexOf('function deployPlanHasAction');
  const helperEnd = nextBackgroundScript.indexOf('function scheduleAutoLoop', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  let scheduled = null;
  let reloadCount = 0;
  const helpers = new Function(
    'chrome',
    'setTimeout',
    `${nextBackgroundScript.slice(helperStart, helperEnd)}\nreturn { deployPlanHasAction, deliveryClaimsRequireExtensionReload, scheduleExtensionReloadAfterDelivery };`
  )(
    { runtime: { reload() { reloadCount += 1; } } },
    (callback, delay) => {
      scheduled = { callback, delay };
      return 1;
    }
  );

  const reloadClaims = [{
    delivery: { deployPlan: [{ action: 'reload-extension' }] }
  }];
  const serverOnlyClaims = [{
    delivery: { deployPlan: [{ action: 'restart-server' }] }
  }];

  assert.equal(helpers.deliveryClaimsRequireExtensionReload(reloadClaims), true);
  assert.equal(helpers.deliveryClaimsRequireExtensionReload(serverOnlyClaims), false);
  assert.equal(helpers.scheduleExtensionReloadAfterDelivery(serverOnlyClaims), false);
  assert.equal(scheduled, null);
  assert.equal(helpers.scheduleExtensionReloadAfterDelivery(reloadClaims), true);
  assert.equal(scheduled.delay, 120);
  assert.equal(reloadCount, 0);
  scheduled.callback();
  assert.equal(reloadCount, 1);

  assert.doesNotMatch(nextBackgroundScript, /SELF_RELOAD_FILES|checkSelfReload|extensionCodeHash|ingestResultsRequireExtensionReload/);
  assert.match(nextBackgroundScript, /scheduleExtensionReloadAfterDelivery\(orderedClaims\)/);
  assert.doesNotMatch(nextBackgroundScript, /scheduleExtensionReloadAfterDelivery\(ingestResults/);
});

test('extension-next delivers each direct user or Thread message separately', () => {
  const helpersStart = nextBackgroundScript.indexOf('function markdownFenceForText');
  const helpersEnd = nextBackgroundScript.indexOf('async function deliverPendingBatch', helpersStart);
  assert.ok(helpersStart >= 0 && helpersEnd > helpersStart);

  const helpers = new Function(
    `${nextBackgroundScript.slice(helpersStart, helpersEnd)}\nreturn { deliveryClaimIsDirectMessage, deliveryClaimsForNextBatch, deliveryClaimText, deliveryBatchText };`
  )();

  const noteStart = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const noteEnd = ['END', 'ITERA', 'USER', 'NOTE'].join('_');
  const reportStart = ['ITERA', 'EDIT', 'REPORT', 'V1'].join('_');
  const reportEnd = ['END', 'ITERA', 'EDIT', 'REPORT'].join('_');
  const claim = (deliveryId, text, sourceType) => ({
    delivery: { deliveryId, text },
    activity: { source: { type: sourceType } }
  });

  const claims = [
    claim('report-1', `${reportStart}\nid: report-1\n${reportEnd}`, 'command-result'),
    claim('note-1', `${noteStart}\nid: note-1\nfirst\n${noteEnd}`, 'sidepanel-user-message'),
    claim('report-2', `${reportStart}\nid: report-2\n${reportEnd}`, 'command-result'),
    claim('note-2', `${noteStart}\nid: note-2\nsecond\n${noteEnd}`, 'sidepanel-user-message')
  ];

  const next = helpers.deliveryClaimsForNextBatch(claims);
  assert.deepEqual(next.claims.map((item) => item.delivery.deliveryId), ['note-1']);
  assert.deepEqual(
    next.deferred.map((item) => item.delivery.deliveryId),
    ['report-1', 'report-2', 'note-2']
  );
  assert.equal(helpers.deliveryClaimIsDirectMessage(next.claims[0]), true);
  assert.equal(helpers.deliveryClaimText(next.claims[0]).startsWith(noteStart), true);
  assert.equal(helpers.deliveryClaimText(next.claims[0]).includes(`\`\`\`\n${noteStart}`), false);

  const reportsOnly = helpers.deliveryClaimsForNextBatch([
    claims[0],
    claims[2]
  ]);
  assert.deepEqual(
    reportsOnly.claims.map((item) => item.delivery.deliveryId),
    ['report-1', 'report-2']
  );
  assert.deepEqual(reportsOnly.deferred, []);
  assert.ok(helpers.deliveryClaimText(reportsOnly.claims[0]).includes(`\`\`\`\n${reportStart}`));

  const questionReminder = [
    'ITERA_PROJECT_REMINDER_V1',
    'Открытые вопросы:',
    '- Context: Which path?',
    'END_ITERA_PROJECT_REMINDER'
  ].join('\n');
  const fullReminder = [
    'ITERA_PROJECT_REMINDER_V1',
    'Keep architecture minimal.',
    '',
    'Открытые вопросы:',
    '- Context: Which path?',
    '',
    'Фоновые задачи:',
    '- task-background — Background work',
    'END_ITERA_PROJECT_REMINDER'
  ].join('\n');
  const remindedReports = reportsOnly.claims.map((item, index) => ({
    ...item,
    projectReminder: index === 0 ? questionReminder : fullReminder
  }));
  const reportBatchText = helpers.deliveryBatchText(remindedReports);
  assert.equal(reportBatchText.match(/ITERA_PROJECT_REMINDER_V1/g)?.length, 1);
  assert.match(reportBatchText, /Keep architecture minimal\./);
  assert.match(reportBatchText, /Фоновые задачи:/);

  const isolatedNoteText = helpers.deliveryBatchText([{
    ...next.claims[0],
    projectReminder: questionReminder
  }]);
  assert.ok(isolatedNoteText.startsWith(noteStart));
  assert.equal(isolatedNoteText.match(/ITERA_PROJECT_REMINDER_V1/g)?.length, 1);
  assert.match(isolatedNoteText, /Открытые вопросы:/);

  assert.match(nextBackgroundScript, /const nextBatch = deliveryClaimsForNextBatch\(claims\)/);
  const threadStart = ['ITERA', 'THREAD', 'MESSAGE', 'V1'].join('_');
  const threadEnd = ['END', 'ITERA', 'THREAD', 'MESSAGE'].join('_');
  const threadClaim = claim(
    'thread-1',
    `${threadStart}\nthreadId: thread-1\nmessageId: message-1\n${threadEnd}`,
    'thread-message'
  );
  const threadBatch = helpers.deliveryClaimsForNextBatch([
    claims[0],
    threadClaim,
    claims[2]
  ]);
  assert.deepEqual(threadBatch.claims.map((item) => item.delivery.deliveryId), ['thread-1']);
  assert.deepEqual(threadBatch.deferred.map((item) => item.delivery.deliveryId), ['report-1', 'report-2']);
  assert.equal(helpers.deliveryClaimIsDirectMessage(threadClaim), true);
  assert.equal(helpers.deliveryClaimText(threadClaim).startsWith(threadStart), true);
  assert.equal(helpers.deliveryClaimText(threadClaim).includes(`\`\`\`\n${threadStart}`), false);

  assert.match(nextBackgroundScript, /reason: 'separate-direct-message-batch'/);
  assert.match(nextBackgroundScript, /autoTick\('delivery-batch-continued'\)/);
  assert.match(nextBackgroundScript, /const text = deliveryBatchText\(orderedClaims\)/);
  assert.doesNotMatch(nextBackgroundScript, /deliveryClaimsInBatchOrder/);
});

test('extension-next sorts Ideas by real message activity or creation date', () => {
  assert.match(nextSidepanelHtml, /id="ideaSortSelect"/);
  assert.match(nextSidepanelHtml, /<option value="activity">Recent activity<\/option>/);
  assert.match(nextSidepanelHtml, /<option value="newest">Newest first<\/option>/);
  assert.match(nextSidepanelHtml, /<option value="oldest">Oldest first<\/option>/);

  const helperStart = nextSidepanelScript.indexOf('function ideaMessageThread');
  const helperEnd = nextSidepanelScript.indexOf('function ideaTitle', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const sortedIdeaItems = new Function(
    `${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn sortedIdeaItems;`
  )();
  const ideas = [
    {
      id: 'old-active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-10T00:00:00.000Z',
      seenMessageId: 'reply-old',
      messages: [{
        id: 'reply-old',
        role: 'agent',
        text: 'Older reply',
        createdAt: '2026-01-05T00:00:00.000Z'
      }]
    },
    {
      id: 'newest-created',
      createdAt: '2026-01-04T00:00:00.000Z',
      updatedAt: '2026-01-04T00:00:00.000Z',
      messages: []
    },
    {
      id: 'recent-question',
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messages: [{
        id: 'question-recent',
        role: 'user',
        text: 'Newest question',
        createdAt: '2026-01-06T00:00:00.000Z'
      }]
    }
  ];

  assert.deepEqual(
    sortedIdeaItems(ideas, 'activity').map((idea) => idea.id),
    ['recent-question', 'old-active', 'newest-created']
  );
  assert.deepEqual(
    sortedIdeaItems(ideas, 'newest').map((idea) => idea.id),
    ['newest-created', 'recent-question', 'old-active']
  );
  assert.deepEqual(
    sortedIdeaItems(ideas, 'oldest').map((idea) => idea.id),
    ['old-active', 'recent-question', 'newest-created']
  );
  assert.deepEqual(ideas.map((idea) => idea.id), ['old-active', 'newest-created', 'recent-question']);

  assert.match(nextSidepanelScript, /let ideaSortMode = 'activity'/);
  assert.match(nextSidepanelScript, /ideaLatestMessageTimestamp\(left\.idea\) \|\| ideaCreatedTimestamp\(left\.idea\)/);
  assert.match(nextSidepanelScript, /on\(nodes\.ideaSortSelect, 'change'/);
  const sortHelperStart = nextSidepanelScript.indexOf('function normalizeIdeaSortMode');
  const sortHelperSource = nextSidepanelScript.slice(sortHelperStart, helperEnd);
  assert.doesNotMatch(sortHelperSource, /seenMessageId|idea\.updatedAt\s*\|\|\s*idea\.createdAt/);
  assert.match(nextSidepanelCss, /\.idea-sort-control\s*\{/);
  assert.match(nextSidepanelCss, /\.idea-sort-control select\s*\{/);
});

test('extension-next exposes one Gate-owned Threads surface with exact reply read and cancel', () => {
  assert.match(nextSidepanelHtml, /id="threadsTabButton"/);
  assert.match(nextSidepanelHtml, /id="threadsUnreadCounter"/);
  assert.match(nextSidepanelHtml, /id="threadsPanel" class="workspace-panel threads-panel"/);
  assert.match(nextSidepanelHtml, /id="threadCreateForm"/);
  assert.match(nextSidepanelHtml, /id="threadCreateFileInput" type="file" multiple/);
  assert.match(nextSidepanelHtml, /id="threadsBox"/);

  assert.match(nextBackgroundScript, /async function threadRecords\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /api\(`\/api\/v2\/threads\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /async function threadRecord\(session = \{\}, threadId = ''\)/);
  assert.match(nextBackgroundScript, /api\(`\/api\/v2\/threads\/\$\{encodeURIComponent\(id\)\}\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /async function mutateThread\(session = \{\}, mutation = \{\}\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/threads'/);
  assert.match(nextBackgroundScript, /async function cancelThreadMessage\(session = \{\}, messageId = ''\)/);
  assert.match(nextBackgroundScript, /`\/api\/v2\/threads\/\$\{encodeURIComponent\(id\)\}\/cancel`/);
  assert.match(nextBackgroundScript, /async function markThreadReplyRead\(session = \{\}, replyMessageId = ''\)/);
  assert.match(nextBackgroundScript, /`\/api\/v2\/threads\/\$\{encodeURIComponent\(id\)\}\/read`/);
  assert.match(nextBackgroundScript, /async function threadAttachment\(session = \{\}, messageId = '', serverFile = ''\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/threads\/attachment'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_THREADS'\) return threadRecords\(message\.session\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_THREAD'\) return threadRecord\(message\.session, message\.threadId\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_MUTATE_THREAD'\) return mutateThread\(message\.session, message\.mutation\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_CANCEL_THREAD_MESSAGE'\) return cancelThreadMessage\(message\.session, message\.messageId\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_MARK_THREAD_REPLY_READ'\) return markThreadReplyRead\(message\.session, message\.replyMessageId\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_THREAD_ATTACHMENT'\) return threadAttachment\(message\.session, message\.messageId, message\.serverFile\)/);

  assert.match(nextBackgroundScript, /type === 'activity\.removed' && message\.activityId/);
  assert.match(nextBackgroundScript, /filter\(\(record\) => activityRecordKey\(record\) !== activityId\)/);

  assert.match(nextSidepanelScript, /const THREAD_DRAFTS_KEY = 'iteraNextThreadDrafts'/);
  assert.match(nextSidepanelScript, /function renderThreadsState\(result = \{\}\)/);
  assert.match(nextSidepanelScript, /async function refreshThreads\(\)/);
  assert.match(nextSidepanelScript, /async function createThreadFromPanel\(\)/);
  assert.match(nextSidepanelScript, /mutation: \{ action: 'create', text, files \}/);
  assert.match(nextSidepanelScript, /mutation: \{ action: 'append', threadId, text, files \}/);
  assert.match(nextSidepanelScript, /async function cancelThreadMessageFromPanel\(messageId = ''\)/);
  assert.match(nextSidepanelScript, /result\.threadDeleted/);
  assert.match(nextSidepanelScript, /fileFromThreadDraft/);
  assert.match(nextSidepanelScript, /async function markOpenedThreadReplyRead\(replyMessageId = '', options = \{\}\)/);
  assert.match(nextSidepanelScript, /function threadUnreadReplyIds\(detail = \{\}\)/);
  assert.match(nextSidepanelScript, /async function markOpenedThreadRepliesRead\(replyMessageIds = \[\]\)/);
  assert.match(nextSidepanelScript, /message\.role === 'agent' && !message\.readAt/);
  assert.match(nextSidepanelScript, /await markOpenedThreadReplyRead\(id, \{ refresh: false \}\)/);
  assert.match(nextSidepanelScript, /const unreadReplyIds = threadUnreadReplyIds\(result\)/);
  assert.match(nextSidepanelScript, /if \(unreadReplyIds\.length\) await markOpenedThreadRepliesRead\(unreadReplyIds\)/);
  assert.doesNotMatch(nextSidepanelScript, /threadLatestUnreadReply\(result\.thread\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_MARK_THREAD_REPLY_READ'/);
  assert.match(nextSidepanelScript, /data-activity-action="open-thread"/);
  assert.match(nextSidepanelScript, /replyMessageId: button\.dataset\.threadReplyId/);
  assert.match(nextSidepanelScript, /thread\.pendingMessageId \? 'Waiting for reply' : 'Ready'/);
  assert.doesNotMatch(nextSidepanelScript, /selectedThreads|THREAD_RECORDS|THREAD_ITEMS_KEY|iteraNextThreads(?!Drafts)/i);
  assert.match(nextSidepanelScript, /const THREAD_DRAFTS_KEY = 'iteraNextThreadDrafts'/);
  assert.match(nextSidepanelScript, /chrome\.storage\.local\.get\(\[THREAD_DRAFTS_KEY\]\)/);
  assert.match(nextSidepanelScript, /chrome\.storage\.local\.set\(\{ \[THREAD_DRAFTS_KEY\]: drafts \}\)/);

  assert.match(nextSidepanelCss, /\.threads-card\s*\{/);
  assert.match(nextSidepanelCss, /\.thread-item\s*\{/);
  assert.match(nextSidepanelCss, /\.thread-conversation\s*\{/);
  assert.match(nextSidepanelCss, /\.thread-turn\.is-agent\.is-unread\s*\{/);
  assert.match(nextSidepanelCss, /\.thread-waiting\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-item\.is-thread-message\s*\{/);
});

test('extension-next keeps an Activity-opened Thread live and refreshes after mutation unlocks', () => {
  const visibleStart = nextSidepanelScript.indexOf('async function refreshVisibleWorkspaceView');
  const visibleEnd = nextSidepanelScript.indexOf('async function refreshState', visibleStart);
  const sendStart = nextSidepanelScript.indexOf('async function sendThreadReply');
  const sendEnd = nextSidepanelScript.indexOf('function fileFromThreadDraft', sendStart);
  assert.ok(visibleStart >= 0 && visibleEnd > visibleStart);
  assert.ok(sendStart >= 0 && sendEnd > sendStart);

  const visibleSource = nextSidepanelScript.slice(visibleStart, visibleEnd);
  const sendSource = nextSidepanelScript.slice(sendStart, sendEnd);
  assert.match(
    visibleSource,
    /if \(activeThreadId && threadDetailView\?\.hidden === false\) result = await threadsRefresh/
  );
  assert.ok(
    visibleSource.indexOf('activeThreadId && threadDetailView?.hidden === false')
      < visibleSource.indexOf("activeWorkspaceTab === 'threads'"),
    'a visible Thread detail must refresh before routing by the underlying workspace tab'
  );

  assert.match(sendSource, /let result;/);
  const unlockIndex = sendSource.lastIndexOf('threadMutationBusy = false;');
  const refreshIndex = sendSource.lastIndexOf('await refreshThreads();');
  const returnIndex = sendSource.lastIndexOf('return result;');
  assert.ok(unlockIndex >= 0 && refreshIndex > unlockIndex);
  assert.ok(returnIndex > refreshIndex);
});

test('extension-next preserves open Thread DOM, scroll, focus, and sent composer state', () => {
  const renderStart = nextSidepanelScript.indexOf('function renderThreadDetail');
  const renderEnd = nextSidepanelScript.indexOf('async function markOpenedThreadReplyRead', renderStart);
  const sendStart = nextSidepanelScript.indexOf('async function sendThreadReply');
  const sendEnd = nextSidepanelScript.indexOf('function fileFromThreadDraft', sendStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  assert.ok(sendStart >= 0 && sendEnd > sendStart);

  const renderSource = nextSidepanelScript.slice(renderStart, renderEnd);
  const sendSource = nextSidepanelScript.slice(sendStart, sendEnd);
  assert.match(nextSidepanelScript, /let lastThreadDetailSignature = '';/);
  assert.match(renderSource, /if \(signature === lastThreadDetailSignature\) return result;/);
  assert.match(renderSource, /const previousScrollTop = previousConversation\?\.scrollTop \|\| 0;/);
  assert.match(renderSource, /const wasNearBottom = previousConversation/);
  assert.match(renderSource, /input\.focus\(\{ preventScroll: true \}\)/);
  assert.match(renderSource, /input\.setSelectionRange\(selectionStart, selectionEnd\)/);
  assert.match(renderSource, /conversation\.scrollTop = wasNearBottom/);
  assert.match(renderSource, /lastThreadDetailSignature = signature;/);

  assert.match(sendSource, /input\.value = '';/);
  assert.match(sendSource, /autosizeComposerInput\(input\)/);
  assert.match(sendSource, /if \(status\) status\.textContent = '';/);
  assert.ok(
    sendSource.indexOf("status.textContent = ''") < sendSource.lastIndexOf('await refreshThreads();'),
    'the sent composer must leave Sending state before the follow-up refresh'
  );
});

test('extension-next renders Gate-owned Thread mini chats inside Activity', () => {
  assert.match(nextSidepanelScript, /const activityThreadDetails = new Map\(\)/);
  assert.match(nextSidepanelScript, /const activityThreadDetailRequests = new Map\(\)/);
  assert.match(nextSidepanelScript, /const activityThreadReplyOpen = new Set\(\)/);
  assert.match(nextSidepanelScript, /function hydrateActivityThreadDetails\(records = \[\]\)/);
  assert.match(
    nextSidepanelScript,
    /message\('ITERA_NEXT_THREAD', \{ session: requestSession, threadId \}\)/
  );
  assert.match(nextSidepanelScript, /activityThreadDetailRequests\.get\(threadId\) === version/);
  assert.match(nextSidepanelScript, /function activityThreadPair\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /message\?\.parentMessageId/);
  assert.match(nextSidepanelScript, /class="activity-thread-turn is-\$\{role\}"/);
  assert.match(nextSidepanelScript, /compactText\(fullText, 180\)/);
  assert.match(nextSidepanelScript, /data-activity-thread-reply-toggle/);
  assert.match(nextSidepanelScript, /if \(!activityThreadReplyOpen\.has\(threadId\)\) return ''/);
  assert.match(nextSidepanelScript, /data-activity-thread-reply-form/);
  assert.match(nextSidepanelScript, /data-activity-thread-reply-input/);
  assert.match(nextSidepanelScript, /function sendActivityThreadReply\(form = null\)/);
  assert.match(
    nextSidepanelScript,
    /mutation: \{ action: 'append', threadId, text, files: \[\] \}/
  );
  assert.match(nextSidepanelScript, /scheduleThreadDraftSave\(form\?\.dataset\?\.threadId, input\.value\)/);
  assert.match(nextSidepanelScript, /await clearThreadDraft\(threadId\)/);
  assert.match(nextSidepanelScript, /activityThreadReplyOpen\.delete\(threadId\)/);
  assert.match(nextSidepanelScript, /activityThreadLatest: latest/);
  assert.match(nextSidepanelScript, /activityThreadReplyOpen: activityThreadReplyOpen\.has\(threadId\)/);
  assert.match(nextSidepanelScript, /restoreActivityThreadDrafts\(\)\.catch/);
  assert.doesNotMatch(nextSidepanelScript, /activityThreadMessagesLocal|ACTIVITY_THREAD_DRAFTS_KEY/);
  const itemStart = nextSidepanelScript.indexOf('function activityItemHtml');
  const itemEnd = nextSidepanelScript.indexOf('function activityDomKey', itemStart);
  const itemSource = nextSidepanelScript.slice(itemStart, itemEnd);
  assert.doesNotMatch(itemSource, /activity-thread-card-head|activity-thread-card-actions/);
  assert.doesNotMatch(itemSource, /activity-kind-badge">Thread/);
  assert.match(itemSource, /class="activity-thread-open"/);
  assert.match(itemSource, /activityThreadTurnHtml\(pair\.user, 'user'\)/);
  assert.match(itemSource, /activityThreadTurnHtml\(pair\.agent, 'agent'\)/);

  assert.match(nextSidepanelCss, /\.activity-thread-chat\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-item\.is-thread-message\s*\{[\s\S]*?border:\s*0;[\s\S]*?background:\s*transparent;/);
  assert.doesNotMatch(nextSidepanelCss, /\.activity-thread-card-head\s*\{/);
  assert.doesNotMatch(nextSidepanelCss, /\.activity-thread-card-actions\s*\{/);
  assert.doesNotMatch(nextSidepanelCss, /\.activity-thread-action\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-turn\.is-agent\s*\{[\s\S]*?max-width:\s*calc\(100% - 56px\);/);
  assert.match(nextSidepanelCss, /\.activity-thread-reply-toggle,\s*\n\.activity-thread-open\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-turn\.is-user\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-turn\.is-agent\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-agent-row\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-reply-toggle,\s*\n\.activity-thread-open\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-thread-reply-composer\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\) 24px;/);
  assert.match(nextSidepanelCss, /\.activity-thread-reply-composer textarea\s*\{[\s\S]*?height:\s*28px;[\s\S]*?max-height:\s*120px;[\s\S]*?transition:\s*height 150ms ease;/);
  assert.match(nextSidepanelCss, /\.activity-thread-reply-composer \.chat-composer-status:empty\s*\{[\s\S]*?display:\s*none;/);
});

test('extension-next scopes Activity Thread detail requests to the active session', () => {
  const transitionStart = nextSidepanelScript.indexOf('function beginSessionTransition');
  const transitionEnd = nextSidepanelScript.indexOf('function finishSessionTransition', transitionStart);
  const hydrateStart = nextSidepanelScript.indexOf('function hydrateActivityThreadDetails');
  const hydrateEnd = nextSidepanelScript.indexOf('function activityThreadPair', hydrateStart);
  assert.ok(transitionStart >= 0 && transitionEnd > transitionStart);
  assert.ok(hydrateStart >= 0 && hydrateEnd > hydrateStart);

  const transitionSource = nextSidepanelScript.slice(transitionStart, transitionEnd);
  const hydrateSource = nextSidepanelScript.slice(hydrateStart, hydrateEnd);
  assert.match(transitionSource, /lastActivityResult = \{ ok: true, activityRecords: \[\] \};/);
  assert.match(transitionSource, /activityThreadDetails\.clear\(\)/);
  assert.match(transitionSource, /activityThreadDetailRequests\.clear\(\)/);
  assert.match(hydrateSource, /const requestEpoch = sessionEpoch;/);
  assert.match(hydrateSource, /const requestSessionKey = userMessageDraftKey\(lastSession\);/);
  assert.match(hydrateSource, /const requestSession = lastSession;/);
  assert.match(hydrateSource, /requestEpoch === sessionEpoch/);
  assert.match(hydrateSource, /requestSessionKey === userMessageDraftKey\(lastSession\)/);
  assert.match(
    hydrateSource,
    /message\('ITERA_NEXT_THREAD', \{ session: requestSession, threadId \}\)/
  );
  assert.match(hydrateSource, /if \(!requestIsCurrent\(\)\) return;/);
});

test('extension-next attachment failure never fails deferred claims from the same sweep', () => {
  const deliveryStart = nextBackgroundScript.indexOf('async function deliverPendingBatch');
  const deliveryEnd = nextBackgroundScript.indexOf('async function sendUserMessage', deliveryStart);
  assert.ok(deliveryStart >= 0 && deliveryEnd > deliveryStart);

  const deliverySource = nextBackgroundScript.slice(deliveryStart, deliveryEnd);
  assert.match(deliverySource, /let failedIds = orderedClaims/);
  assert.match(deliverySource, /\.filter\(\(deliveryId\) => deliveryIds\.includes\(deliveryId\)\)/);
  assert.doesNotMatch(deliverySource, /let failedIds = claims/);
});

test('extension-next creates tasks later by default and keeps Add next explicit', () => {
  assert.match(nextTasksUiScript, /id="taskCreateQueueSelect"/);
  assert.match(nextTasksUiScript, /id="taskAddNextButton" type="button">Add next<\/button>/);
  assert.match(nextTasksUiScript, /id="taskAddLaterButton" type="submit">Add later<\/button>/);
  assert.match(nextSidepanelScript, /async function createTask\(placement = 'later'\)/);

  const handlersStart = nextSidepanelScript.indexOf("on(nodes.taskAddNextButton, 'click'");
  const handlersEnd = nextSidepanelScript.indexOf("on(nodes.threadCreateButton, 'click'", handlersStart);
  assert.ok(handlersStart >= 0 && handlersEnd > handlersStart);

  const handlersSource = nextSidepanelScript.slice(handlersStart, handlersEnd);
  assert.match(handlersSource, /createTask\('next'\)/);
  assert.match(handlersSource, /on\(nodes\.taskCreateForm, 'submit'[\s\S]*createTask\(\)/);
  assert.doesNotMatch(handlersSource, /createTask\('later'\)/);
});

test('Tasks tab and Tasks page mount the same shared create UI', () => {
  assert.match(nextSidepanelHtml, /id="taskCreateMount"/);
  assert.match(nextTasksUiScript, /function taskCreateFormHtml\(queues = \[\], selectedId = ''\)/);
  assert.match(nextSidepanelScript, /taskCreateMount\.innerHTML = globalThis\.IteraTasksUi\.taskCreateFormHtml\(\)/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_SET_TASK_QUEUE/);
  assert.match(nextSidepanelScript, /taskQueueId,\s*ops: \[op\]/);
  assert.doesNotMatch(nextSidepanelScript, /chrome\.storage[^\n]*taskCreateQueue/i);
});

test('extension-next sorts archived tasks newest first by default and can reverse the order', () => {
  require(path.join(__dirname, '..', '..', 'extension-next', 'tasks-ui.js'));
  const tasks = [
    { id: 'active', title: 'Active', status: 'todo', updatedAt: '2026-07-20T09:00:00.000Z' },
    { id: 'old', title: 'Old archive', status: 'done', archivedAt: '2026-07-18T09:00:00.000Z' },
    { id: 'new', title: 'New archive', status: 'parked', archivedAt: '2026-07-20T09:00:00.000Z' },
    { id: 'legacy', title: 'Legacy archive', status: 'done', updatedAt: '2026-07-19T09:00:00.000Z' }
  ];

  const newest = globalThis.IteraTasksUi.taskListView(tasks);
  const oldest = globalThis.IteraTasksUi.taskListView(tasks, { archiveSort: 'oldest', archiveOpen: true });

  assert.deepEqual(newest.archived.map((task) => task.id), ['new', 'legacy', 'old']);
  assert.equal(newest.archiveSort, 'newest');
  assert.deepEqual(oldest.archived.map((task) => task.id), ['old', 'legacy', 'new']);
  assert.match(newest.html, /data-task-archive-sort/);
  assert.match(newest.html, /value="newest" selected/);
  assert.match(oldest.html, /<details class="task-archive" open>/);
  assert.match(oldest.html, /value="oldest" selected/);

  assert.match(nextSidepanelScript, /let taskArchiveSort = 'newest'/);
  assert.match(nextSidepanelScript, /archiveSort: taskArchiveSort/);
  assert.match(nextSidepanelScript, /taskArchiveOpen = true/);
  assert.match(nextSidepanelScript, /normalizeArchiveSort\(select\.value\)/);
  assert.match(nextSidepanelCss, /\.task-archive-toolbar select\s*\{/);
});

test('extension-next Add next inserts after the current doing task', () => {
  require(path.join(__dirname, '..', '..', 'extension-next', 'tasks-ui.js'));
  const tasks = [
    { id: 'queued-before', status: 'todo' },
    { id: 'current', status: 'doing' },
    { id: 'queued-after', status: 'todo' }
  ];

  assert.equal(globalThis.IteraTasksUi.currentTaskQueueIndex(tasks), 1);
  assert.match(nextSidepanelScript, /return globalThis\.IteraTasksUi\.currentTaskQueueIndex\(tasks\)/);
  assert.match(nextSidepanelScript, /index: currentTaskQueueIndex\(tasks\) \+ 1/);
  assert.match(nextTasksUiScript, /normalizeTaskStatus\(task\.status\) === 'todo'/);
});

test('shared Tasks UI highlights the doing task inline without a Next badge', () => {
  require(path.join(__dirname, '..', '..', 'extension-next', 'tasks-ui.js'));
  const view = globalThis.IteraTasksUi.taskListView([
    { id: 'current', title: 'Current work', status: 'doing' },
    { id: 'next', title: 'Queued work', status: 'todo' }
  ]);

  assert.equal((view.html.match(/data-task-id="current"/g) || []).length, 1);
  assert.match(view.html, /class="task-item is-doing"[^>]*data-task-id="current"/);
  assert.match(view.html, /data-task-id="next"[\s\S]*class="task-state-label">todo<\/span>/);
  assert.doesNotMatch(view.html, /task-current|task-current-label|is-next|>Next<\/span>/);
  assert.match(nextSidepanelCss, /\.task-item\.is-doing\s*\{[\s\S]*box-shadow/);
  assert.doesNotMatch(nextSidepanelCss, /\.task-current|\.task-item\.is-next/);
});

test('extension-next keeps Activity projection isolated between simultaneous chat sessions', () => {
  const helperStart = nextBackgroundScript.indexOf('function activityRecordKey');
  const helperEnd = nextBackgroundScript.indexOf('function rememberActivityStreamMessage', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const helpers = new Function(`
    const activityStreams = new Map();
    function sessionIdentity(session = {}) {
      const providerId = String(session.providerId || session.provider || '').trim();
      const sessionKey = String(session.sessionKey || session.key || '').trim();
      return providerId && sessionKey ? { providerId, sessionKey } : null;
    }
    function nowIso() { return '2026-07-11T23:00:00.000Z'; }
    ${nextBackgroundScript.slice(helperStart, helperEnd)}
    return {
      activityStreamForSession,
      activityStreamSnapshot,
      rememberActivityRecord
    };
  `)();

  const firstSession = { providerId: 'chatgpt', sessionKey: 'chat-first' };
  const secondSession = { providerId: 'chatgpt', sessionKey: 'chat-second' };
  const firstStream = helpers.activityStreamForSession(firstSession);
  firstStream.state = {
    ...firstStream.state,
    workspaceId: 'itera-core',
    activityRecords: [{ id: 'activity-old', status: 'done' }],
    activityRecordCount: 1
  };

  helpers.rememberActivityRecord({
    id: 'activity-first-note',
    activityId: 'v2-command:user-note-first',
    workspaceId: 'itera-core',
    status: 'done',
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: firstSession
  });

  helpers.rememberActivityRecord({
    id: 'activity-second-note',
    activityId: 'v2-command:user-note-second',
    workspaceId: 'itera-core',
    status: 'done',
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: secondSession
  });

  let firstState = helpers.activityStreamSnapshot(firstSession);
  const secondState = helpers.activityStreamSnapshot(secondSession);
  assert.equal(firstState.activityRecordCount, 2);
  assert.deepEqual(firstState.activityRecords.map((item) => item.id), ['activity-old', 'activity-first-note']);
  assert.equal(secondState.activityRecordCount, 1);
  assert.deepEqual(secondState.activityRecords.map((item) => item.id), ['activity-second-note']);
  assert.equal(firstState.activityRecords.some((item) => item.id === 'activity-second-note'), false);
  assert.equal(secondState.activityRecords.some((item) => item.id === 'activity-first-note'), false);

  helpers.rememberActivityRecord({
    id: 'activity-first-note',
    activityId: 'v2-command:user-note-first',
    workspaceId: 'itera-core',
    status: 'confirmed',
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: firstSession
  });

  firstState = helpers.activityStreamSnapshot(firstSession);
  assert.equal(firstState.activityRecordCount, 2);
  assert.equal(firstState.activityRecords.find((item) => item.id === 'activity-first-note').status, 'confirmed');
  assert.equal(helpers.activityStreamSnapshot(secondSession).activityRecords[0].status, 'done');

  helpers.rememberActivityRecord({
    id: 'activity-first-note',
    activityId: 'v2-command:user-note-first',
    workspaceId: 'itera-core',
    status: 'queued',
    executionStatus: 'queued',
    deliveryStatus: 'none',
    updatedAtMs: 10,
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: firstSession
  });
  helpers.rememberActivityRecord({
    id: 'activity-first-note',
    activityId: 'v2-command:user-note-first',
    workspaceId: 'itera-core',
    status: 'done',
    executionStatus: 'done',
    deliveryStatus: 'confirmed',
    updatedAtMs: 20,
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: firstSession
  });
  helpers.rememberActivityRecord({
    id: 'activity-first-note',
    activityId: 'v2-command:user-note-first',
    workspaceId: 'itera-core',
    status: 'queued',
    executionStatus: 'queued',
    deliveryStatus: 'none',
    updatedAtMs: 15,
    source: { type: 'sidepanel-user-message' }
  }, {
    workspaceId: 'itera-core',
    session: firstSession
  });

  firstState = helpers.activityStreamSnapshot(firstSession);
  assert.equal(firstState.activityRecords.find((item) => item.id === 'activity-first-note').executionStatus, 'done');
  assert.equal(firstState.activityRecords.find((item) => item.id === 'activity-first-note').deliveryStatus, 'confirmed');

  const sendStart = nextBackgroundScript.indexOf('async function sendUserMessage');
  const sendEnd = nextBackgroundScript.indexOf('function setAutoLoopState', sendStart);
  const sendUserMessageSource = nextBackgroundScript.slice(sendStart, sendEnd);
  assert.match(sendUserMessageSource, /api\('\/api\/v2\/user-messages'/);
  assert.match(sendUserMessageSource, /rememberActivityRecord\(queued\.activity/);
  assert.match(sendUserMessageSource, /session:\s*state\.session/);
  assert.match(sendUserMessageSource, /activity:\s*queued\.activity \|\| null/);
  assert.match(sendUserMessageSource, /files:\s*attachments/);
});

test('extension-next Activity identity accepts an empty session transition', () => {
  const start = nextBackgroundScript.indexOf('function sessionIdentity(session = {})');
  const end = nextBackgroundScript.indexOf('function sessionIdentityKey', start);
  assert.ok(start >= 0 && end > start);
  const sessionIdentity = new Function(
    `${nextBackgroundScript.slice(start, end)}\nreturn sessionIdentity;`
  )();

  assert.equal(sessionIdentity(null), null);
  assert.equal(sessionIdentity(undefined), null);
  assert.deepEqual(
    sessionIdentity({ providerId: 'chatgpt', sessionKey: 'chat-1' }),
    { providerId: 'chatgpt', sessionKey: 'chat-1' }
  );
});

test('extension-next Auto sweep visits every open provider session once', async () => {
  const helperStart = nextBackgroundScript.indexOf('function providerSessionFromTab');
  const helperEnd = nextBackgroundScript.indexOf('function activeBrowserTab', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  let query = null;
  const openDriverTabs = new Function(
    'chrome',
    'automationPlugins',
    `${nextBackgroundScript.slice(helperStart, helperEnd)}\nreturn openDriverTabs;`
  )(
    {
      tabs: {
        async query(value) {
          query = value;
          return [
            { id: 31, active: false, title: 'First duplicate', url: 'https://chatgpt.com/c/first' },
            { id: 32, active: true, title: 'First active', url: 'https://chatgpt.com/g/project/c/first' },
            { id: 41, active: false, title: 'Second', url: 'https://chatgpt.com/c/second' },
            { id: 51, active: false, title: 'Unsupported', url: 'https://example.com/' }
          ];
        }
      }
    },
    testAutomationPlugins()
  );

  const tabs = await openDriverTabs();
  assert.deepEqual(query, {});
  assert.deepEqual(tabs.map((tab) => tab.id), [32, 41]);
  assert.deepEqual(
    tabs.map((tab) => providerSession.chatSessionFromUrl(tab.url).path),
    ['/c/first', '/c/second']
  );
});


test('extension-next WebContainer bridge sweeps every open provider session', () => {
  const bridgeStart = nextBackgroundScript.indexOf('async function webContainerBridgeTick');
  const bridgeEnd = nextBackgroundScript.indexOf('function scheduleWebContainerBridge', bridgeStart);
  assert.ok(bridgeStart >= 0 && bridgeEnd > bridgeStart);

  const bridgeSource = nextBackgroundScript.slice(bridgeStart, bridgeEnd);
  assert.match(bridgeSource, /const tabs = await openDriverTabs\(\)/);
  assert.match(bridgeSource, /Promise\.all\(tabs\.map\(async \(tab\) =>/);
  assert.match(bridgeSource, /const session = providerSessionFromTab\(tab\)/);
  assert.match(bridgeSource, /await heartbeatController\(session, tab\.id\)/);
  assert.match(bridgeSource, /controller\?\.active !== true/);
  assert.match(bridgeSource, /await claimWebContainerRuntime\(session\)/);
  assert.match(bridgeSource, /sessionCount: results\.length/);
  assert.doesNotMatch(bridgeSource, /activeSessionState\(/);
  assert.doesNotMatch(bridgeSource, /activeSessionTab\(/);
});

test('extension-next isolates failed command blocks and continues the batch', async () => {
  const helperStart = nextBackgroundScript.indexOf('async function ingestCommandBlocks');
  const helperEnd = nextBackgroundScript.indexOf('\nasync function taskRecords', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const calls = [];
  const ingestCommandBlocks = new Function(
    'ingestRawCommand',
    'runtimeError',
    `${nextBackgroundScript.slice(helperStart, helperEnd)}\nreturn ingestCommandBlocks;`
  )(
    async (rawText, session, source) => {
      calls.push({ rawText, session, source });
      if (rawText === 'bad-command') {
        const error = new Error('Gate rejected one command.');
        error.code = 'COMMAND_REJECTED';
        error.status = 400;
        throw error;
      }
      return { ok: true, commandId: rawText };
    },
    (message, extra = {}) => ({ ok: false, error: message, ...extra })
  );

  const session = { providerId: 'chatgpt', sessionKey: 'chat-1' };
  const blocks = [
    { rawText: 'bad-command', marker: 'ITERA_V2_COMMAND', messageId: 'message-1', codeIndex: 0 },
    { rawText: 'good-command-1', marker: 'ITERA_V2_COMMAND', messageId: 'message-1', codeIndex: 1 },
    { rawText: 'good-command-2', marker: 'ITERA_V2_COMMAND', messageId: 'message-1', codeIndex: 2 }
  ];

  const results = await ingestCommandBlocks(blocks, session, (block) => ({ codeIndex: block.codeIndex }));
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => call.rawText), ['bad-command', 'good-command-1', 'good-command-2']);
  assert.equal(results.length, 3);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].ingestFailed, true);
  assert.equal(results[0].code, 'COMMAND_REJECTED');
  assert.equal(results[1].ok, true);
  assert.equal(results[2].ok, true);

  const detectedStart = nextBackgroundScript.indexOf('async function handleDetectedCommandBlocks');
  const detectedEnd = nextBackgroundScript.indexOf('\nasync function autoState', detectedStart);
  const tickStart = nextBackgroundScript.indexOf('async function autoTickProviderTab');
  const tickEnd = nextBackgroundScript.indexOf('\nasync function reportWorkerStartAutoSweep', tickStart);
  const detectedSource = nextBackgroundScript.slice(detectedStart, detectedEnd);
  const tickSource = nextBackgroundScript.slice(tickStart, tickEnd);
  assert.match(detectedSource, /await ingestCommandBlocks\(blocks, session/);
  assert.match(tickSource, /await ingestCommandBlocks\(blocks, state\.session/);
  assert.doesNotMatch(detectedSource, /ingestResults\.push\(await ingestRawCommand/);
  assert.doesNotMatch(tickSource, /ingestResults\.push\(await ingestRawCommand/);
});

test('extension-next delivers pending reports even when provider DOM scan fails', async () => {
  const helperStart = nextBackgroundScript.indexOf('async function autoTickProviderTab');
  const helperEnd = nextBackgroundScript.indexOf('\nasync function autoTick(', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const session = { providerId: 'chatgpt', sessionKey: 'chatgpt.com/c/inactive-session' };
  const state = {
    ok: true,
    session,
    tab: { id: 41, url: 'https://chatgpt.com/c/inactive-session' },
    controller: { active: true },
    generating: false
  };
  let deliveryCall = null;

  const autoTickProviderTab = new Function(
    'nowIso',
    'providerStateForTab',
    'automationPluginEnabled',
    'resolveSessionBinding',
    'sendTabMessage',
    'activityStreamConnected',
    'connectActivityStream',
    'ingestCommandBlocks',
    'deliverPendingBatch',
    'scheduleExtensionReloadAfterDelivery',
    'autoLoopStateForDelivery',
    'setAutoLoopState',
    'runtimeError',
    'activityStreamKey',
    'autoLoopSessionLocked',
    'autoLoopRunningSessions',
    'providerSessionFromTab',
    `${nextBackgroundScript.slice(helperStart, helperEnd)}\nreturn autoTickProviderTab;`
  )(
    () => '2026-07-14T17:00:00.000Z',
    async (tabId) => ({ ...state, tab: { ...state.tab, id: tabId } }),
    async () => true,
    async () => ({ workspaceId: 'itera-core', auto: true }),
    async (_tabId, message) => {
      assert.equal(message.type, 'ITERA_NEXT_SCAN');
      throw new Error('DOM scan unavailable');
    },
    () => true,
    async () => null,
    async (blocks) => {
      assert.deepEqual(blocks, []);
      return [];
    },
    async (deliveredSession, options) => {
      deliveryCall = { deliveredSession, options };
      return { ok: true, delivered: true };
    },
    () => false,
    (delivery, deliveryReason) => ({
      enabled: delivery?.autoPaused !== true,
      paused: delivery?.autoPaused === true,
      reason: deliveryReason
    }),
    (patch) => ({ ...patch, updatedAt: '2026-07-14T17:00:00.000Z' }),
    (message, extra = {}) => ({ ok: false, error: message, ...extra }),
    (value) => `${value.providerId}:${value.sessionKey}`,
    () => false,
    new Map(),
    () => session
  );

  const result = await autoTickProviderTab(state.tab, 'alarm');
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.scanError, 'DOM scan unavailable');
  assert.deepEqual(deliveryCall.deliveredSession, session);
  assert.equal(deliveryCall.options.state.tab.id, 41);

  state.controller.active = false;
  deliveryCall = null;
  const passiveResult = await autoTickProviderTab(state.tab, 'alarm');
  assert.equal(passiveResult.ok, true);
  assert.equal(passiveResult.delivered, true);
  assert.equal(passiveResult.scanError, null);
  assert.deepEqual(deliveryCall.deliveredSession, session);
  assert.equal(deliveryCall.options.state.tab.id, 41);
});

test('extension-next patches Activity by stable key instead of replacing the whole list', () => {
  assert.match(nextSidepanelHtml, /<div class="activity-placeholder" data-activity-empty-state>/);
  assert.match(nextSidepanelHtml, /data-activity-empty-state[\s\S]*id="activityPagination"/);
  assert.match(nextSidepanelScript, /const activityRecordSignatures = new Map\(\)/);
  assert.match(nextSidepanelScript, /function activityDomKey\(item = \{\}, index = 0\)/);
  assert.match(nextSidepanelScript, /function syncActivityNode\(current, next\)/);
  assert.match(nextSidepanelScript, /function patchActivityRecords\(records = \[\], state = \{\}\)/);
  assert.match(nextSidepanelScript, /nodes\.activityBox\.querySelector\('\[data-activity-empty-state\]'\)\?\.remove\(\)/);
  assert.match(nextSidepanelScript, /activityRecordSignatures\.get\(key\) !== signature/);
  assert.match(nextSidepanelScript, /syncActivityNode\(current, next\)/);
  assert.match(nextSidepanelScript, /patchActivityRecords\(visibleRecords, state\)/);
  assert.doesNotMatch(nextSidepanelScript, /nodes\.activityBox\.innerHTML\s*=/);
});

test('extension-next scopes Activity and keeps legacy USER NOTE transport off the main composer', async () => {
  const activeTabStart = nextBackgroundScript.indexOf('function providerSessionFromTab');
  const activeTabEnd = nextBackgroundScript.indexOf('async function sendTabMessage', activeTabStart);
  assert.ok(activeTabStart >= 0 && activeTabEnd > activeTabStart);

  const activeSessionTab = new Function(
    'chrome',
    'automationPlugins',
    `${nextBackgroundScript.slice(activeTabStart, activeTabEnd)}\nreturn activeSessionTab;`
  )({
    tabs: {
      async query(query) {
        assert.deepEqual(query, { active: true, currentWindow: true });
        return [{ id: 7, url: 'https://example.com/' }];
      }
    }
  }, testAutomationPlugins());

  assert.equal(await activeSessionTab(), null);
  const activeSessionSource = nextBackgroundScript.slice(
    nextBackgroundScript.indexOf('function activeSessionTab', activeTabStart),
    nextBackgroundScript.indexOf('async function openDriverTabs', activeTabStart)
  );
  assert.doesNotMatch(activeSessionSource, /chrome\.tabs\.query\(\{\}\)/);
  assert.match(nextBackgroundScript, /async function openDriverTabs\(\)/);
  assert.match(nextBackgroundScript, /chrome\.tabs\.query\(\{\}\)/);
  assert.match(nextBackgroundScript, /const activeDeliveries = new Map\(\)/);
  assert.match(nextBackgroundScript, /const deliveryKey = activityStreamKey\(identity\)/);
  assert.match(nextBackgroundScript, /activeDeliveries\.get\(deliveryKey\)/);
  assert.match(nextBackgroundScript, /activeDeliveries\.set\(deliveryKey, inFlight\)/);
  assert.match(nextBackgroundScript, /activeDeliveries\.delete\(deliveryKey\)/);
  assert.match(nextBackgroundScript, /Promise\.all\(tabs\.map\(\(tab\) => autoTickProviderTab\(tab, reason\)\)\)/);

  assert.match(nextBackgroundScript, /const activityStreams = new Map\(\)/);
  assert.match(nextBackgroundScript, /function activityStreamKey\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /function activityStreamForSession\(session = \{\}, options = \{\}\)/);
  assert.match(nextBackgroundScript, /async function activityStateForSession\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /await connectActivityStream\(identity\)/);
  assert.doesNotMatch(nextBackgroundScript, /\bactivityStreamState\b|\bactivitySocket\b/);
  assert.match(
    nextBackgroundScript,
    /ITERA_NEXT_ACTIVITY_STATE'\) return activityStateForSession\(message\.session\)/
  );
  assert.match(
    nextBackgroundScript,
    /async function sendUserMessage\(text = '', expectedSession = \{\}, files = \[\], options = \{\}\)/
  );
  assert.match(
    nextBackgroundScript,
    /expectedIdentity && !sameSession\(state\.session, expectedIdentity\)/
  );
  assert.doesNotMatch(nextBackgroundScript, /ITERA_NEXT_SEND_USER_MESSAGE/);
  assert.match(
    nextBackgroundScript,
    /ITERA_NEXT_SEND_PROJECT_PROMPT'\) return sendProjectSystemPrompt\(/
  );
  assert.match(nextBackgroundScript, /activeProviderState\(options\.windowId\)/);

  const activityComposerStart = nextSidepanelScript.indexOf('async function createThreadFromActivityComposer()');
  const activityComposerEnd = nextSidepanelScript.indexOf('async function run', activityComposerStart);
  assert.ok(activityComposerStart >= 0 && activityComposerEnd > activityComposerStart);
  const activityComposerSource = nextSidepanelScript.slice(activityComposerStart, activityComposerEnd);
  assert.match(
    activityComposerSource,
    /message\('ITERA_NEXT_MUTATE_THREAD', \{\s*session: lastSession,\s*mutation: \{ action: 'create', text, files \}\s*\}\)/
  );
  assert.match(activityComposerSource, /refreshThreads\(\)/);
  assert.match(activityComposerSource, /refreshActivity\(\)/);
  assert.doesNotMatch(activityComposerSource, /ITERA_NEXT_SEND_USER_MESSAGE/);
  assert.doesNotMatch(nextSidepanelScript, /ITERA_NEXT_SEND_USER_MESSAGE/);
  assert.match(nextSidepanelScript, /async function refreshActiveSession\(/);
  assert.match(
    nextSidepanelScript,
    /message\('ITERA_NEXT_ACTIVITY_STATE', \{ session: lastSession \}\)/
  );
  assert.match(nextSidepanelScript, /ITERA_NEXT_ACTIVE_TAB_CHANGED/);
  assert.match(nextSidepanelScript, /async function refreshAfterActiveTabChange\(/);
  assert.match(
    nextSidepanelScript,
    /refreshAfterActiveTabChange\(message\.reason \|\| 'tab-changed'\)/
  );
  assert.match(nextSidepanelScript, /expectedEpoch !== sessionEpoch/);
  assert.match(nextSidepanelScript, /activityRecordSignatures\.clear\(\)/);
  assert.match(nextSidepanelScript, /userMessageFilePayload/);
  assert.match(nextSidepanelScript, /clearSelectedUserMessageFiles\(\)/);
  assert.match(nextSidepanelScript, /selectedUserMessageFiles\.length === 0/);
});

test('extension-next pins delivery to the originating tab and exact conversation', () => {
  assert.match(nextBackgroundScript, /async function providerStateForTab\(tabId\)/);
  assert.match(nextBackgroundScript, /tab = await chrome\.tabs\.get\(id\)/);
  assert.match(nextBackgroundScript, /if \(!sameSession\(state\.session, identity\)\)/);
  assert.match(nextBackgroundScript, /code: 'DELIVERY_TARGET_SESSION_MISMATCH'/);
  assert.match(nextBackgroundScript, /expectedSession: identity/);
  assert.match(nextBackgroundScript, /await deliverPendingBatch\(state\.session, \{ state \}\)/);
  assert.match(nextBackgroundScript, /await providerStateForTab\(sender\.tab\.id\)/);
  assert.doesNotMatch(
    nextBackgroundScript.slice(
      nextBackgroundScript.indexOf('async function handleDetectedCommandBlocks'),
      nextBackgroundScript.indexOf('async function autoState')
    ),
    /deliverPendingBatch\(session\)(?!,)/
  );
});

test('extension-next rejects empty or changed provider sessions before touching composer files or text', () => {
  const providerStart = nextContentScript.indexOf('function providerSessionFromLocation');
  const providerEnd = nextContentScript.indexOf('function rawCommandBlocksFromText', providerStart);
  const deliveryStart = nextContentScript.indexOf('async function attachDeliveryFiles');
  const deliveryEnd = nextContentScript.indexOf("if (document.readyState === 'loading')", deliveryStart);
  assert.ok(providerStart >= 0 && providerEnd > providerStart);
  assert.ok(deliveryStart >= 0 && deliveryEnd > deliveryStart);

  const providerSource = nextContentScript.slice(providerStart, providerEnd);
  const deliverySource = nextContentScript.slice(deliveryStart, deliveryEnd);
  assert.match(providerSource, /providerSessionApi\(\)\?\.chatSessionFromUrl\?\.\(window\.location\.href, document\.title \|\| ''\)/);
  assert.match(providerSource, /resolved\.conversation !== true/);
  assert.match(providerSource, /const sessionKey = key\.startsWith\(prefix\) \? key\.slice\(prefix\.length\) : key/);
  assert.doesNotMatch(providerSource, /chatMatch|host\.includes\('chatgpt/);
  assert.match(providerSource, /function assertDeliveryTargetSession\(expectedSession = \{\}\)/);
  assert.match(providerSource, /DELIVERY_TARGET_SESSION_MISMATCH/);
  assert.match(deliverySource, /assertDeliveryTargetSession\(expectedSession\);\s*setInputFiles\(input, files\)/);
  assert.match(deliverySource, /assertDeliveryTargetSession\(options\.expectedSession\);[\s\S]*?const composer = composerElement\(\)/);
  assert.match(deliverySource, /const deliveryFiles = \(Array\.isArray\(options\.files\) \? options\.files : \[\]\)\.filter\(Boolean\)/);
  assert.match(deliverySource, /await attachDeliveryFiles\(deliveryFiles, composer, options\.expectedSession\)/);
  assert.match(deliverySource, /assertDeliveryTargetSession\(options\.expectedSession\);[\s\S]*?button\.click\(\)/);
  assert.match(nextContentScript, /expectedSession: message\.expectedSession/);
  assert.match(nextContentScript, /deferred: error\.deferred === true/);
});

test('extension-next Projects is a global header switcher and expandable chat-session directory', () => {
  assert.match(nextSidepanelHtml, /id="projectsButton" class="project-switcher"/);
  assert.match(nextSidepanelHtml, /id="projectSwitcherName">Projects</);
  assert.match(nextSidepanelHtml, /aria-expanded="false"/);
  assert.match(nextSidepanelHtml, /id="projectsPanel" class="detail-view projects-detail-view"/);
  assert.match(nextSidepanelHtml, /id="projectsBackButton"/);
  assert.doesNotMatch(nextSidepanelHtml, /<h1>itera next<\/h1>/);
  assert.doesNotMatch(nextSidepanelHtml, /class="top-menu-link top-menu-action"[^>]*>\s*<span>Projects<\/span>/);
  assert.doesNotMatch(nextSidepanelHtml, /id="projectsTabButton"/);
  assert.doesNotMatch(nextSidepanelHtml, /Create & bind/);

  assert.match(nextSidepanelScript, /function renderProjectSwitcher\(state = lastActiveState\)/);
  assert.match(nextSidepanelScript, /state\?\.binding\?\.workspaceId/);
  assert.match(nextSidepanelScript, /projectDisplayName\(workspace \|\| \{ id: workspaceId \}\)/);
  assert.match(nextSidepanelScript, /nodes\.projectsButton\?\.setAttribute\('aria-expanded', 'true'\)/);
  assert.match(nextSidepanelScript, /nodes\.projectsButton\?\.setAttribute\('aria-expanded', 'false'\)/);
  assert.match(nextSidepanelScript, /function openProjectsView\(\)/);
  assert.match(nextSidepanelScript, /function projectSessionUrl\(binding = \{\}\)/);
  assert.match(nextSidepanelScript, /data-project-action="open-session"/);
  assert.match(nextSidepanelScript, /data-project-action="copy-session"/);
  assert.doesNotMatch(nextSidepanelScript, /data-project-action="send-prompt"/);
  assert.match(nextSidepanelHtml, /id="startPromptButton" class="top-menu-link top-menu-action"/);
  assert.match(nextSidepanelHtml, /<span id="startPromptLabel">Start prompt<\/span>/);
  assert.match(nextSidepanelScript, /startPromptButton: document\.getElementById\('startPromptButton'\)/);
  assert.match(nextSidepanelScript, /on\(nodes\.startPromptButton, 'click'/);
  assert.match(nextSidepanelScript, /workspaceId: lastActiveState\?\.binding\?\.workspaceId/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_OPEN_PROJECT_SESSION/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_SEND_PROJECT_PROMPT/);
  assert.doesNotMatch(nextSidepanelScript, /ITERA_NEXT_BIND_PROJECT|ITERA_NEXT_UNBIND_PROJECT|ITERA_NEXT_OPEN_PREVIEW/);
  assert.doesNotMatch(nextSidepanelScript, /\['activity', 'tasks', 'ideas', 'projects', 'system'\]/);

  assert.match(nextBackgroundScript, /async function projectState\(\)/);
  assert.match(nextBackgroundScript, /async function projectSystemPrompt\(workspaceId = '', expectedSession = \{\}\)/);
  assert.match(nextBackgroundScript, /async function sendProjectSystemPrompt\(workspaceId = '', expectedSession = \{\}, windowId = null\)/);
  assert.match(nextBackgroundScript, /const identity = sessionIdentity\(expectedSession\)/);
  assert.match(nextBackgroundScript, /const query = new URLSearchParams\(\{/);
  assert.match(nextBackgroundScript, /prompt = await api\(`\/api\/agent-contract\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /messageType: 'project-system-prompt'/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_PROJECTS'\) return projectState\(\)/);
  assert.match(nextSidepanelHtml, /id="projectRuntimeSelect"/);
  assert.match(nextSidepanelHtml, /<option value="container">Container<\/option>/);
  assert.match(nextSidepanelHtml, /<option value="webcontainer">WebContainer<\/option>/);
  assert.match(nextSidepanelScript, /const runnerMode = String\(nodes\.projectRuntimeSelect\?\.value \|\| 'container'\)/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_CREATE_PROJECT', \{ name, runnerMode \}/);
  assert.match(nextBackgroundScript, /async function createWorkspace\(name = '', runnerMode = 'container'\)/);
  assert.match(nextBackgroundScript, /body: \{\s*name: projectName,\s*runner: \{ mode \}\s*\}/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_CREATE_PROJECT'\) return createWorkspace\(message\.name, message\.runnerMode\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_OPEN_PROJECT_SESSION'\) return openProjectSession\(message\.url\)/);
  assert.match(
    nextBackgroundScript,
    /ITERA_NEXT_SEND_PROJECT_PROMPT'\) return sendProjectSystemPrompt\(\s*message\.workspaceId,\s*message\.session,\s*message\.windowId\s*\)/
  );
  assert.match(nextBackgroundScript, /workspaceId: prompt\.workspaceId,\s*windowId/);
  assert.match(nextSidepanelScript, /if \(action === 'send-prompt'\)/);
  assert.match(nextSidepanelScript, /session: lastSession/);
  assert.match(nextSidepanelScript, /refreshPending\(\)/);
  assert.match(nextSidepanelScript, /refreshActivity\(\)/);
  assert.doesNotMatch(nextBackgroundScript, /ITERA_NEXT_BIND_PROJECT|ITERA_NEXT_UNBIND_PROJECT|ITERA_NEXT_OPEN_PREVIEW/);

  assert.match(nextSidepanelCss, /\.project-switcher\s*\{/);
  assert.match(nextSidepanelCss, /\.project-switcher-copy strong/);
  assert.match(nextSidepanelCss, /\.project-switcher\[aria-expanded="true"\] \.project-switcher-chevron/);
  assert.match(nextSidepanelCss, /\.project-session-list/);
  assert.match(nextSidepanelCss, /\.project-item\[open\] \.project-item-chevron/);
});

test('extension-next Projects accordion keeps at most one project open', () => {
  const helperStart = nextSidepanelScript.indexOf('function projectItemHtml');
  const helperEnd = nextSidepanelScript.indexOf('function renderProjectsState', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const projectItemHtml = new Function(
    'projectSessions',
    'projectDisplayName',
    'stateBadge',
    'escapeHtml',
    `${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn projectItemHtml;`
  )(
    () => [],
    (workspace) => workspace.name || workspace.id,
    (label) => `<span>${label}</span>`,
    (value) => String(value)
  );

  const first = projectItemHtml({ id: 'first', name: 'First' }, { openProjectId: 'first' });
  const second = projectItemHtml({ id: 'second', name: 'Second' }, { openProjectId: 'first' });
  assert.match(first, /<details class="project-item" data-project-id="first" open>/);
  assert.doesNotMatch(second, /\sopen>/);

  assert.match(nextSidepanelScript, /let openProjectId = '';/);
  assert.match(nextSidepanelScript, /openProjectId = openProjectId === id \? '' : id;/);
  assert.match(nextSidepanelScript, /projectItemHtml\(workspace, \{ \.\.\.result, openProjectId \}\)/);
  assert.match(nextSidepanelScript, /projectCreateBusy,\s*openProjectId/);
  assert.doesNotMatch(nextSidepanelScript, /openProjectIds|querySelectorAll\('\.project-item\[open\]'/);

  assert.match(nextSidepanelCss, /\.project-item-head\s*\{[\s\S]*?min-height:\s*42px;[\s\S]*?padding:\s*7px 8px;/);
  assert.match(nextSidepanelCss, /\.project-session\s*\{[\s\S]*?min-height:\s*34px;[\s\S]*?padding:\s*5px 6px;/);
  assert.match(nextSidepanelCss, /\.project-item-actions button\s*\{[\s\S]*?min-height:\s*22px;/);
  assert.match(nextSidepanelCss, /\.projects-feed\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;[\s\S]*?overflow-y:\s*auto;/);
  assert.match(nextSidepanelCss, /\.project-item\[open\]\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?grid-template-rows:\s*auto auto;/);
  assert.match(nextSidepanelCss, /\.project-item-body\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*visible;/);
  assert.match(nextSidepanelCss, /\.project-session-list\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*visible;/);
  assert.doesNotMatch(nextSidepanelCss, /\.project-session-list\s*\{[\s\S]*?overflow-y:\s*auto;/);
  assert.match(nextSidepanelScript, /sessions\.length\s*\? `<div class="project-session-list">\$\{sessions\.map\(projectSessionHtml\)\.join\(''\)\}<\/div>`/);
});

test('extension-next shows the Gate-owned runtime type in every project row', () => {
  const helperStart = nextSidepanelScript.indexOf('function projectItemHtml');
  const helperEnd = nextSidepanelScript.indexOf('function renderProjectsState', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const projectItemHtml = new Function(
    'projectSessions',
    'projectDisplayName',
    'stateBadge',
    'escapeHtml',
    `${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn projectItemHtml;`
  )(
    () => [],
    (workspace) => workspace.name || workspace.id,
    (label) => `<span>${label}</span>`,
    (value) => String(value)
  );

  assert.match(
    projectItemHtml({ id: 'docker-project', name: 'Docker project', runner: { mode: 'container' } }, {}),
    />Docker</
  );
  assert.match(
    projectItemHtml({ id: 'browser-project', name: 'Browser project', runner: { mode: 'webcontainer' } }, {}),
    />WebContainer</
  );
});

test('extension-next opens project sessions only from canonical Gate binding URLs', () => {
  const helperStart = nextSidepanelScript.indexOf('function projectSessionUrl');
  const helperEnd = nextSidepanelScript.indexOf('function projectSessions', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const projectSessionUrl = new Function(
    `${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn projectSessionUrl;`
  )();

  assert.equal(
    projectSessionUrl({
      providerId: 'deepseek',
      sessionKey: 'chat.deepseek.com/a/chat/s/abc',
      url: 'https://chat.deepseek.com/a/chat/s/abc'
    }),
    'https://chat.deepseek.com/a/chat/s/abc'
  );
  assert.equal(
    projectSessionUrl({
      providerId: 'chatgpt',
      sessionKey: 'chatgpt.com/c/abc',
      url: 'https://chatgpt.com/?iteraSessionId=009-chatgpt-test&iteraProjectId=test&iteraSessionManager=1'
    }),
    ''
  );
  assert.equal(
    projectSessionUrl({
      providerId: 'chatgpt',
      sessionKey: 'chatgpt.com/c/abc'
    }),
    ''
  );
});

test('extension-next keeps Projects open during unbound refresh and does not rebuild an unchanged select', () => {
  const renderStart = nextSidepanelScript.indexOf('function renderUnboundState');
  const renderEnd = nextSidepanelScript.indexOf('async function bindCurrentSessionToProject', renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  const renderSource = nextSidepanelScript.slice(renderStart, renderEnd);

  assert.doesNotMatch(renderSource, /projectsPanel\) nodes\.projectsPanel\.hidden = true/);
  assert.match(renderSource, /const optionsSignature = JSON\.stringify\(workspaces\.map/);
  assert.match(renderSource, /dataset\.optionsSignature !== optionsSignature/);
  assert.match(renderSource, /dataset\.optionsSignature = optionsSignature/);

  assert.match(renderSource, /nodes\.unboundProjectField\.hidden = !controlsAvailable/);
  assert.match(renderSource, /nodes\.unboundBindButton\.hidden = !controlsAvailable/);
  assert.match(renderSource, /const selectedExists = workspaces\.some/);
  assert.match(renderSource, /nodes\.unboundProjectSelect\.value = selectedExists \? selectedBefore : workspaces\[0\]\?\.id \|\| ''/);
  assert.match(renderSource, /nodes\.unboundProjectSelect\.disabled = !controlsAvailable \|\| unboundBindBusy/);

  const openStart = nextSidepanelScript.indexOf('function openProjectsView');
  const closeStart = nextSidepanelScript.indexOf('function closeProjectsView', openStart);
  const sessionsStart = nextSidepanelScript.indexOf('function projectSessionUrl', closeStart);
  assert.ok(openStart >= 0 && closeStart > openStart && sessionsStart > closeStart);
  assert.match(nextSidepanelScript.slice(openStart, closeStart), /projectsPanel\.hidden = false/);
  assert.match(nextSidepanelScript.slice(closeStart, sessionsStart), /projectsPanel\.hidden = true/);

  const selectRule = nextSidepanelCss.match(/\.unbound-project-field select\s*\{([\s\S]*?)\}/);
  assert.ok(selectRule, 'unbound project select CSS rule must exist');
  assert.match(selectRule[1], /padding-right:\s*34px/);
  assert.match(selectRule[1], /appearance:\s*none/);
  assert.match(selectRule[1], /min-height:\s*38px/);
  assert.match(selectRule[1], /padding-right:\s*34px/);
  assert.match(selectRule[1], /background-position:\s*right 12px center/);
  assert.match(selectRule[1], /background-size:\s*12px 12px/);
  assert.match(selectRule[1], /background-image:\s*url\(/);
});

test('extension-next System cards keep their natural height instead of stretching', () => {
  const match = nextSidepanelCss.match(/\.system-panel\s*\{([\s\S]*?)\}/);
  assert.ok(match, 'System panel CSS rule must exist');

  const rule = match[1];
  assert.match(rule, /min-height:\s*0;/);
  assert.match(rule, /align-content:\s*start;/);
  assert.match(rule, /align-items:\s*start;/);
  assert.match(rule, /grid-auto-rows:\s*max-content;/);
  assert.match(rule, /overflow-y:\s*auto;/);
  assert.doesNotMatch(rule, /align-content:\s*stretch/);
  assert.doesNotMatch(rule, /grid-auto-rows:\s*1fr/);
});

test('extension-next measures rolling agent command throughput over ten minutes', () => {
  const helperStart = nextSidepanelScript.indexOf('function activityStartedTimestamp');
  const helperEnd = nextSidepanelScript.indexOf('function renderSessionSpeed', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);

  const sessionSpeedSnapshot = new Function(
    'activityCommandShape',
    'activityDeliveryComplete',
    `const AGENT_THROUGHPUT_WINDOW_MS = 10 * 60 * 1000;\nconst AGENT_THROUGHPUT_SAMPLE_MS = 60 * 1000;\nconst SLOW_AGENT_COMMANDS_PER_WINDOW = 1;\n${nextSidepanelScript.slice(helperStart, helperEnd)}\nreturn sessionSpeedSnapshot;`
  )(
    (item) => item.commandShape || {},
    (item) => item.deliveryComplete === true
  );

  const records = [
    {
      id: 'command-old',
      commandId: 'command-old',
      commandShape: { id: 'command-old', kind: 'context' },
      ingestedAt: '2026-07-13T11:59:00.000Z'
    },
    {
      id: 'command-1',
      commandId: 'command-1',
      commandShape: { id: 'command-1', kind: 'context' },
      ingestedAt: '2026-07-13T12:02:00.000Z'
    },
    {
      id: 'command-2',
      commandId: 'command-2',
      commandShape: { id: 'command-2', kind: 'edit' },
      ingestedAt: '2026-07-13T12:06:00.000Z',
      deliveryComplete: true,
      delivery: { confirmedAt: '2026-07-13T12:06:30.000Z' }
    },
    {
      id: 'command-3',
      commandId: 'command-3',
      commandShape: { id: 'command-3', kind: 'terminal' },
      ingestedAt: '2026-07-13T12:09:30.000Z'
    },
    {
      id: 'user-message',
      source: { type: 'sidepanel-user-message' },
      commandShape: { id: 'not-an-agent-command', kind: 'delivery' },
      deliveryComplete: true,
      delivery: { confirmedAt: '2026-07-13T12:10:00.000Z' }
    }
  ];

  const snapshot = sessionSpeedSnapshot(records, Date.parse('2026-07-13T12:10:00.000Z'));
  assert.equal(snapshot.count, 3);
  assert.equal(snapshot.samples.length, 12);
  assert.equal(snapshot.samples.at(-1), 3);
  assert.equal(snapshot.waiting, true);
  assert.equal(snapshot.slow, false);

  const slow = sessionSpeedSnapshot(
    [{
      id: 'waiting-input',
      deliveryComplete: true,
      delivery: { confirmedAt: '2026-07-13T12:00:00.000Z' }
    }],
    Date.parse('2026-07-13T12:10:00.000Z')
  );
  assert.equal(slow.count, 0);
  assert.equal(slow.waiting, true);
  assert.equal(slow.slow, true);

  assert.match(nextSidepanelHtml, /<h2>Agent throughput<\/h2>/);
  assert.match(nextSidepanelHtml, /Commands created in the last 10 minutes/);
  assert.match(nextSidepanelScript, /const AGENT_THROUGHPUT_WINDOW_MS = 10 \* 60 \* 1000;/);
  assert.match(nextSidepanelScript, /const AGENT_THROUGHPUT_SAMPLE_MS = 60 \* 1000;/);
  assert.match(nextSidepanelScript, /const SLOW_AGENT_COMMANDS_PER_WINDOW = 1;/);
  assert.match(nextSidepanelScript, /Array\.from\(\{ length: 12 \}/);
  assert.match(nextSidepanelScript, /command\$\{count === 1 \? '' : 's'\} \/ 10 min/);
  assert.match(nextSidepanelCss, /\.session-speed-chart/);
  assert.doesNotMatch(nextSidepanelScript, /SLOW_AGENT_STEP_SECONDS|latestSeconds|waitingSeconds|formatSessionSpeed/);
  assert.doesNotMatch(nextSidepanelHtml, /Delivered input → next agent command|completed agent step/);
});

test('extension-next returns to the task list after saving task details', () => {
  const detailStart = nextSidepanelScript.indexOf('function ensureTaskDetailView');
  const detailEnd = nextSidepanelScript.indexOf('function closeTaskDetail', detailStart);
  assert.ok(detailStart >= 0 && detailEnd > detailStart);

  const detailSource = nextSidepanelScript.slice(detailStart, detailEnd);
  assert.match(
    detailSource,
    /await mutateTask\(\{ op: 'update', id, title, userNotes, status \}\);\s*if \(taskQueueId !== currentQueueId\) await moveTaskToQueue\(id, taskQueueId\);\s*closeTaskDetail\(\);/
  );
  assert.doesNotMatch(detailSource, /const updated = taskRecordById\(id\)/);
  assert.doesNotMatch(detailSource, /renderTaskDetail\(updated\)/);
});

test('extension-next requires explicit project binding before showing workspace UI', () => {
  assert.match(nextSidepanelHtml, /id="unboundPanel" class="unbound-panel"/);
  assert.match(nextSidepanelHtml, /id="unboundProjectField" class="unbound-project-field"/);
  assert.match(nextSidepanelHtml, /id="unboundProjectSelect"/);
  assert.match(nextSidepanelHtml, /id="unboundBindButton"/);
  assert.match(nextSidepanelHtml, />Bind to project</);

  assert.match(nextSidepanelCss, /\.shell\.is-unbound \.top-actions/);
  assert.match(nextSidepanelCss, /\.shell\.is-unbound \.workspace-tabs/);
  assert.match(nextSidepanelCss, /\.shell\.is-unbound \.workspace-panel/);
  assert.match(nextSidepanelCss, /\.unbound-panel\[hidden\]/);

  assert.match(nextSidepanelScript, /function activeStateIsBound\(state = lastActiveState\)/);
  assert.match(nextSidepanelScript, /function renderUnboundState\(state = lastActiveState\)/);
  assert.match(nextSidepanelScript, /classList\.toggle\('is-unbound', !bound\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_BIND_SESSION', \{\s*session: lastSession,\s*workspaceId\s*\}\)/);
  assert.match(nextSidepanelScript, /if \(!activeStateIsBound\(active\.state\)\) \{/);
  assert.match(nextSidepanelScript, /on\(nodes\.unboundBindButton, 'click'/);

  assert.match(nextBackgroundScript, /async function bindSessionToWorkspaceExplicitly\(session = \{\}, workspaceId = ''\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_BIND_SESSION'\) return bindSessionToWorkspaceExplicitly\(message\.session, message\.workspaceId\)/);
  assert.match(nextBackgroundScript, /reason: 'session-unbound'/);
  assert.match(nextBackgroundScript, /Bind this session to a project before sending a message\./);
  assert.match(nextBackgroundScript, /Bind this chat to a project before changing Auto\./);
  assert.doesNotMatch(nextBackgroundScript, /bindSessionToWorkspace\(/);
});

test('extension-next does not expose a saved manual project on a new unsupported tab', () => {
  const stateStart = nextBackgroundScript.indexOf('async function activeSessionState');
  const stateEnd = nextBackgroundScript.indexOf('async function sendTabMessage', stateStart);
  assert.ok(stateStart >= 0 && stateEnd > stateStart);
  const stateSource = nextBackgroundScript.slice(stateStart, stateEnd);

  assert.match(stateSource, /const useManualSession = config\.sessionMode === 'manual'/);
  assert.match(stateSource, /const session = useManualSession\s*\? manualSessionForWorkspace\(config\.workspaceId\)\s*: resolvedSession/);
  assert.doesNotMatch(stateSource, /config\.sessionMode !== 'manual' && Boolean\(resolvedSession\)/);
  assert.doesNotMatch(stateSource, /const session = useResolvedSession\s*\? resolvedSession\s*: manualSessionForWorkspace/);
});

test('extension-next shows a dedicated unsupported-site panel when no provider adapter exists', () => {
  assert.match(nextSidepanelHtml, /id="noAdapterPanel" class="unbound-panel no-adapter-panel"/);
  assert.match(nextSidepanelHtml, /Itera is not available on this site/);
  assert.match(nextSidepanelHtml, /ChatGPT, Google AI Studio, or DeepSeek/);
  assert.match(nextSidepanelCss, /\.no-adapter-mark\s*\{/);

  const renderStart = nextSidepanelScript.indexOf('function renderUnboundState');
  const renderEnd = nextSidepanelScript.indexOf('async function bindCurrentSessionToProject', renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  const renderSource = nextSidepanelScript.slice(renderStart, renderEnd);

  assert.match(nextSidepanelScript, /noAdapterPanel: document\.getElementById\('noAdapterPanel'\)/);

  assert.match(renderSource, /nodes\.unboundPanel\.hidden = !showUnbound/);
  assert.match(renderSource, /nodes\.noAdapterPanel\.hidden = !showNoAdapter/);
});

test('extension-next names idle reminder Activity consistently as Project reminder', () => {
  assert.match(nextSidepanelScript, /item\.activityType === 'project-idle-reminder'[\s\S]{0,120}return 'Project reminder'/);
  assert.match(nextSidepanelScript, /activityKindLabel\(item\) === 'Project reminder'\) return 'Project reminder'/);
  assert.doesNotMatch(nextSidepanelScript, /return 'Project idle reminder'/);
});

test('extension-next unifies command ingest, report handoff, and automation plugin controls in Activity', () => {
  assert.doesNotMatch(nextSidepanelHtml, /manualHandoffCard|Manual handoff|Use manually/);
  assert.match(nextSidepanelHtml, /id="automationPluginMenu"/);
  assert.match(nextSidepanelHtml, />Automation plugins</);
  assert.match(nextSidepanelHtml, /id="autoEnabledInput"/);

  assert.match(nextBackgroundScript, /async function importCommandEnvelope\(rawText = '', session = \{\}, sourceType = 'sidepanel-command'\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_IMPORT_COMMAND'\) return importManualResponse\(message\.rawText, message\.session\)/);
  assert.match(nextBackgroundScript, /async function importManualResponse\(rawText = '', session = \{\}\)/);
  assert.match(nextBackgroundScript, /return importCommandEnvelope\(rawText, session, 'manual-import'\)/);
  assert.match(nextBackgroundScript, /disabledAutomationPluginIds/);
  assert.match(nextBackgroundScript, /async function syncAutomationPluginsFromSettings\(\)/);
  assert.match(nextBackgroundScript, /async function automationPluginEnabled\(id = ''\)/);
  assert.match(nextBrowserToolRuntimeScript, /automationPluginEnabled\(candidate\.id\)/);
  assert.doesNotMatch(nextBrowserToolRuntimeScript, /assertEnabled[\s\S]{0,500}capabilityAvailable/);
  assert.match(nextBackgroundScript, /async function setAutomationPluginEnabled\(id = '', enabled = true\)/);
  assert.match(nextBackgroundScript, /if \(disabled\.has\(plugin\.id\)\) await automationPlugins\.stop/);
  assert.doesNotMatch(nextBackgroundScript, /disabled\.has\(plugin\.id\) \|\|.*permissionGranted/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_AUTOMATION_PLUGINS'\) return automationPluginState\(\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_SET_AUTOMATION_PLUGIN'\) return setAutomationPluginEnabled/);

  assert.match(nextAutomationPluginHostScript, /function isStarted\(plugin = \{\}\)/);

  assert.match(nextAutomationPluginHostScript, /isStarted\(plugin\) && hasCapability\(plugin, wanted\)/);

  const composerStart = nextSidepanelScript.indexOf('function userMessageCommandEnvelope');
  const composerEnd = nextSidepanelScript.indexOf('async function run', composerStart);
  assert.ok(composerStart >= 0 && composerEnd > composerStart);
  const composerSource = nextSidepanelScript.slice(composerStart, composerEnd);
  assert.match(composerSource, /\['ITERA', 'V2', 'COMMAND'\]\.join\('_'\)/);
  assert.match(composerSource, /\['END', 'ITERA', 'V2', 'COMMAND'\]\.join\('_'\)/);
  assert.match(composerSource, /message\('ITERA_NEXT_IMPORT_COMMAND'/);
  assert.match(composerSource, /message\('ITERA_NEXT_MUTATE_THREAD'/);
  assert.match(composerSource, /Command envelopes cannot include attachments/);

  assert.match(nextSidepanelScript, /function activityReportReady\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /function activityReportBarHtml\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /data-activity-report-drag/);
  assert.match(nextSidepanelScript, /data-activity-action="copy-result"/);
  assert.match(nextSidepanelScript, /event\.dataTransfer\.setData\('text\/plain', text\)/);
  assert.match(nextSidepanelScript, /itemNode\.dataset\.activityReportReady === 'true'/);

  assert.match(nextSidepanelScript, /async function refreshAutomationPluginMenu\(\)/);
  assert.match(nextSidepanelScript, /async function setAutomationPluginFromMenu\(pluginId = '', enabled = true, permissionOrigins = \[\]\)/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_SET_AUTOMATION_PLUGIN/);
  assert.doesNotMatch(nextSidepanelScript, /manualHandoff|copyManualDelivery|manualImportForm|data-project-action="use-manual"/);

  assert.match(nextSidepanelCss, /\.activity-report-ready\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-report-copy\s*\{/);
  assert.match(nextSidepanelCss, /\.automation-plugin-menu\s*\{/);
  assert.match(nextSidepanelCss, /\.automation-plugin-item button\[aria-pressed="true"\]/);
  assert.doesNotMatch(nextSidepanelCss, /\.manual-handoff-card\s*\{|\.project-manual-actions\s*\{/);
});

test('extension-next supports Activity text drag and direct file attach', () => {
  assert.match(nextBackgroundScript, /if \(target\.hydrateFiles === true\) query\.set\('hydrateFiles', '1'\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_ACTIVITY_INSPECT'\) return inspectActivity\(message\.session, message\)/);

  assert.match(nextSidepanelScript, /const activityReportDragCache = new Map\(\)/);
  assert.match(nextSidepanelScript, /const activityReportDragRequests = new Map\(\)/);
  assert.match(nextSidepanelScript, /function activityReportFiles\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /function activityReportDragAttributes\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /data-activity-report-ready=.*activityReportDragAttributes\(item\)/);
  assert.match(nextSidepanelScript, /function activityHydratedFile\(spec = \{\}, index = 0\)/);
  assert.match(nextSidepanelScript, /hydrateFiles: true/);
  assert.match(nextSidepanelScript, /hydrateActivityReportDragFiles\(visibleRecords\)/);
  assert.doesNotMatch(nextSidepanelScript, /setNativeActivityFileDragData|setDownloadUrlActivityDragData|dataTransfer\.items\.add\(entry\.file\)|setData\('DownloadURL'|URL\.createObjectURL\(entry\.file\)/);
  assert.doesNotMatch(nextSidepanelScript, /native-files|download-url|large-text-test|single-file-chip/);
  assert.match(nextSidepanelScript, /data-activity-handoff-action="attach-files"/);
  assert.match(nextSidepanelScript, /let activityHandoffAttachState = null/);
  assert.match(nextSidepanelScript, /status: 'attaching'/);
  assert.match(nextSidepanelScript, /status: 'attached'/);
  assert.match(nextSidepanelScript, /status: 'failed'/);
  assert.doesNotMatch(nextSidepanelScript, /if \(!target\.isConnected\) return/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_ATTACH_ACTIVITY_FILES/);
  assert.match(nextSidepanelScript, /selectedFileEntries/);
  assert.match(nextSidepanelScript, /application\/x-itera-activity-report/);
  assert.doesNotMatch(nextSidepanelScript, /ACTIVITY_FILE_DRAG_TYPE|ITERA_NEXT_REGISTER_ACTIVITY_FILE_DRAG|ITERA_NEXT_CONSUME_ACTIVITY_FILE_DRAG|itera-activity-files:/);
  assert.match(nextBackgroundScript, /async function attachActivityFiles\(expectedSession = \{\}, files = \[\], options = \{\}\)/);
  assert.match(nextBackgroundScript, /Object\.prototype\.hasOwnProperty\.call\(file, 'content'\)/);
  assert.match(nextBackgroundScript, /\{ contentBase64, encoding: 'base64' \}/);
  assert.match(nextBackgroundScript, /\{ content: String\(file\.content \?\? file\.text \?\? ''\) \}/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_ATTACH_ACTIVITY_FILES'\) return attachActivityFiles/);
  assert.match(nextBackgroundScript, /type: 'ITERA_NEXT_ATTACH_FILES'/);
  assert.doesNotMatch(nextBackgroundScript, /activityFileDrags|registerActivityFileDrag|consumeActivityFileDrag/);
  assert.match(nextContentScript, /async function attachActivityFiles\(files = \[\], expectedSession = \{\}\)/);
  assert.match(nextContentScript, /attachDeliveryFiles\(files, composer, expectedSession\)/);
  assert.match(nextContentScript, /ITERA_NEXT_ATTACH_FILES'\) return attachActivityFiles/);
  assert.doesNotMatch(nextContentScript, /activityFileDragToken|attachActivityFileDrag|handleActivityFileDrop|ACTIVITY_FILE_DRAG_TYPE/);
  assert.match(nextSidepanelScript, /Drag text ·/);
  assert.match(nextSidepanelScript, /activityReportDragCache\.clear\(\)/);
  assert.match(nextSidepanelHtml, /id="activityHandoffTray"/);
  assert.match(nextSidepanelHtml, /<details id="activityHandoffTray"[^>]* open/);
  assert.match(nextSidepanelHtml, /<summary class="activity-handoff-head">/);
  assert.match(nextSidepanelHtml, /activity-handoff-chevron/);
  assert.doesNotMatch(nextSidepanelHtml, /activityHandoffAddAllButton|activityHandoffCopyButton|activityHandoffClearButton/);
  assert.match(nextSidepanelScript, /function activityReportRenderSignature\(item = \{\}\)/);
  assert.match(nextSidepanelScript, /function activityHandoffRecords\(records = \[\]\)/);
  const handoffRecordsStart = nextSidepanelScript.indexOf('function activityHandoffRecords(records = [])');
  const handoffRecordsEnd = nextSidepanelScript.indexOf('function activityHandoffBundle(records = [])', handoffRecordsStart);
  const handoffRecordsSource = nextSidepanelScript.slice(handoffRecordsStart, handoffRecordsEnd);
  assert.match(handoffRecordsSource, /!activityDeliveryComplete\(item\)/);
  assert.match(nextSidepanelScript, /pending response/);
  assert.match(nextSidepanelScript, /No pending responses/);
  assert.match(nextSidepanelScript, /function activityHandoffBundle\(records = \[\]\)/);
  assert.match(nextSidepanelScript, /reports\.map\(activityReportText\)\.filter\(Boolean\)\.join\('\\n\\n'\)/);
  assert.match(nextSidepanelScript, /data-activity-handoff-drag="text"/);
  assert.match(nextSidepanelScript, /data-activity-handoff-action="attach-files"/);
  assert.match(nextSidepanelScript, /data-handoff-file-id/);
  assert.match(nextSidepanelScript, /renderActivityHandoffTray\(visibleRecords\)/);
  assert.match(nextSidepanelScript, /const signature = activityReportRenderSignature\(item\)/);
  assert.match(nextSidepanelScript, /function setActivityDragData\(event, text = '', metadata = \{\}\)/);
  assert.doesNotMatch(nextSidepanelScript, /function setNativeActivityFileDragData|function setDownloadUrlActivityDragData/);
  assert.match(nextSidepanelScript, /activityHandoffExcludedFiles/);
  assert.doesNotMatch(nextSidepanelScript, /activityHandoffKeys|handoff-toggle|activityReportAssetsHtml/);

  assert.match(nextSidepanelCss, /\.activity-report-ready\.is-preparing\s*\{/);
  assert.match(nextSidepanelCss, /cursor: progress/);
  assert.match(nextSidepanelCss, /\.activity-item\[data-activity-report-ready="true"\]\[draggable="true"\]/);
  assert.match(nextSidepanelCss, /user-select: none/);
  assert.match(nextSidepanelCss, /\.activity-handoff-tray\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-handoff-tray:not\(\[open\]\) > :not\(summary\)\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-handoff-tray\[open\] \.activity-handoff-chevron\s*\{/);
  assert.match(nextSidepanelCss, /\.activity-handoff-targets\s*\{/);
  assert.match(nextSidepanelCss, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(nextSidepanelCss, /\.activity-handoff-file\.is-excluded\s*\{/);
  assert.doesNotMatch(nextSidepanelCss, /\.activity-report-handoff-toggle|\.activity-report-chip/);
});

test('extension-next separates Browser automation, Browser tool, and report delivery', () => {
  assert.match(nextBrowserPageDriverPluginScript, /id: 'browser-page-driver'[\s\S]{0,120}label: 'Browser automation'/);
  assert.match(nextBrowserToolDriverPluginScript, /id: 'browser-tool-driver'[\s\S]{0,120}label: 'Browser tool'/);
  assert.match(nextBackgroundScript, /plugins: automationPlugins\.list\(\)/);
  assert.doesNotMatch(nextBackgroundScript, /CORE_AUTOMATION_PLUGIN_IDS/);
  assert.match(nextBackgroundScript, /function supportedDriverTab[\s\S]{0,180}pluginForTab\?\.\(tab, 'page\.deliver'\)/);
  assert.match(nextBackgroundScript, /const controllerActive = state\.controller\?\.active === true/);
  assert.match(nextBackgroundScript, /const pageAutomationEnabled = controllerActive &&[\s\S]{0,80}automationPluginEnabled\('browser-page-driver'\)/);
  assert.doesNotMatch(nextBackgroundScript, /if \(state\.controller\?\.active !== true\) \{[\s\S]{0,500}return setAutoLoopState/);
  assert.doesNotMatch(nextBackgroundScript, /if \(!state\.controller\?\.active\) return runtimeError\('This tab is passive/);
  assert.match(nextBackgroundScript, /if \(pageAutomationEnabled\) \{[\s\S]{0,350}ITERA_NEXT_SCAN/);
  assert.match(nextAutomationPluginHostScript, /plugin\.id === 'browser-page-driver'[\s\S]{0,150}'page\.deliver'[\s\S]{0,80}'page\.inject'/);
});

test('extension-next keeps Gate session identity when Browser page automation is stopped', async () => {
  const pluginHost = require(path.join(__dirname, '..', '..', 'extension-next', 'automation-plugin-host.js'));
  const pluginId = 'test-stopped-session-resolver';
  const tab = { id: 71, url: 'https://chatgpt.com/c/activity-stays-visible' };

  pluginHost.unregister(pluginId);
  pluginHost.register({
    id: pluginId,
    label: 'Stopped session resolver',
    capabilities: ['session.resolve', 'page.scan', 'page.inject'],
    providerIds: ['chatgpt'],
    contentScriptFiles: ['content.js'],
    matchesTab(candidate = {}) {
      return candidate.url === tab.url;
    },
    resolveSession() {
      return { providerId: 'chatgpt', sessionKey: 'activity-stays-visible' };
    }
  });

  try {
    assert.equal(pluginHost.resolveSessionForTab(tab)?.sessionKey, 'activity-stays-visible');
    assert.equal(pluginHost.pluginForTab(tab, 'page.scan'), null);

    await pluginHost.start(pluginId, {});
    assert.equal(pluginHost.resolveSessionForTab(tab)?.automationPluginEnabled, true);
    assert.equal(pluginHost.pluginForTab(tab, 'page.scan')?.id, pluginId);

    await pluginHost.stop(pluginId, {});
    const stoppedSession = pluginHost.resolveSessionForTab(tab);
    assert.equal(stoppedSession?.sessionKey, 'activity-stays-visible');
    assert.equal(stoppedSession?.automationPluginEnabled, false);
    assert.deepEqual(stoppedSession?.automationCapabilities, ['session.resolve']);
    assert.equal(pluginHost.pluginForTab(tab, 'page.scan'), null);
    assert.equal(pluginHost.pluginForTab(tab, 'page.inject'), null);
  } finally {
    pluginHost.unregister(pluginId);
  }

  assert.match(nextBackgroundScript, /const sessionPlugin = tab \? automationPlugins\?\.pluginForTab\?\.\(tab, 'session\.resolve'\)/);
  assert.match(nextBackgroundScript, /const pageAutomationPlugin = tab \? automationPlugins\?\.pluginForTab\?\.\(tab, 'page\.scan'\)/);
  assert.match(nextBackgroundScript, /automationAvailable: Boolean\(pageAutomationPlugin\)/);
  assert.match(nextBackgroundScript, /availableAutomationSession: pageAutomationPlugin \? resolvedSession : null/);
});

test('extension-next Runtime card uses one Gate-owned lifecycle contract', () => {
  assert.match(nextSidepanelHtml, /<h2>Runtime<\/h2>/);
  assert.match(nextSidepanelHtml, /id="runtimeBox"/);
  assert.match(nextSidepanelHtml, /id="runtimeActions"/);
  assert.match(nextSidepanelHtml, /id="runtimeOpenButton"/);
  const runtimeCardStart = nextSidepanelHtml.indexOf('<section class="card runtime-card">');
  const runtimeCardEnd = nextSidepanelHtml.indexOf('</section>', runtimeCardStart);
  assert.ok(runtimeCardStart >= 0 && runtimeCardEnd > runtimeCardStart);
  assert.doesNotMatch(nextSidepanelHtml.slice(runtimeCardStart, runtimeCardEnd), /Docker|WebContainer/);

  assert.match(nextBackgroundScript, /async function runtimeState\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /api\(`\/api\/v2\/runtime\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /async function runtimeAction\(session = \{\}, action = 'status'\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/runtime'/);
  assert.match(nextBackgroundScript, /async function waitForWebContainerPreview\(identity = \{\}, initialResult = \{\}\)/);
  assert.match(nextBackgroundScript, /const WEBCONTAINER_PREVIEW_WAIT_TIMEOUT_MS = 45_000;/);
  assert.match(nextBackgroundScript, /const WEBCONTAINER_PREVIEW_POLL_INTERVAL_MS = 250;/);
  assert.match(nextBackgroundScript, /await claimWebContainerRuntime\(identity\)/);
  assert.match(nextBackgroundScript, /api\(`\/api\/v2\/runtime\?\$\{query\.toString\(\)\}`\)/);
  assert.match(nextBackgroundScript, /runtime\?\.preview\?\.ready === true/);
  assert.match(nextBackgroundScript, /WEBCONTAINER_PREVIEW_TIMEOUT/);
  assert.match(nextBackgroundScript, /async function openRuntimePreview\(session = \{\}\)/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/runtime\/preview'/);
  assert.match(nextBackgroundScript, /result = await waitForWebContainerPreview\(identity, result\)/);
  const previewStart = nextBackgroundScript.indexOf('async function openRuntimePreview');
  const previewEnd = nextBackgroundScript.indexOf('function sameSession', previewStart);
  assert.ok(previewStart >= 0 && previewEnd > previewStart);
  const previewSource = nextBackgroundScript.slice(previewStart, previewEnd);
  assert.doesNotMatch(previewSource, /pending:\s*true/);
  assert.ok(
    previewSource.indexOf('await waitForWebContainerPreview(identity, result)') < previewSource.indexOf('chrome.tabs.create'),
    'WebContainer readiness must be awaited before opening the preview tab'
  );
  assert.match(nextBackgroundScript, /ITERA_NEXT_RUNTIME'\) return runtimeState\(message\.session\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_RUNTIME_ACTION'\) return runtimeAction\(message\.session, message\.action\)/);
  assert.match(nextBackgroundScript, /ITERA_NEXT_OPEN_RUNTIME_PREVIEW'\) return openRuntimePreview\(message\.session\)/);

  assert.match(nextSidepanelScript, /function renderRuntimeState\(result = \{\}\)/);
  assert.match(nextSidepanelScript, /async function refreshRuntime\(\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_RUNTIME', \{ session: lastSession \}\)/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_RUNTIME_ACTION', \{/);
  assert.match(nextSidepanelScript, /message\('ITERA_NEXT_OPEN_RUNTIME_PREVIEW', \{ session: lastSession \}\)/);
  assert.match(nextSidepanelScript, /Array\.isArray\(runtime\.actions\)/);
  assert.match(nextSidepanelScript, /data-runtime-action/);
  assert.match(nextSidepanelScript, /activeWorkspaceTab === 'system'/);

  const runtimeStart = nextSidepanelScript.indexOf('function runtimeStatePresentation');
  const runtimeEnd = nextSidepanelScript.indexOf('function renderAutoState', runtimeStart);
  assert.ok(runtimeStart >= 0 && runtimeEnd > runtimeStart);
  const runtimeSource = nextSidepanelScript.slice(runtimeStart, runtimeEnd);
  assert.doesNotMatch(runtimeSource, /chrome\.storage|localStorage|sessionStorage/);
  assert.doesNotMatch(runtimeSource, /Docker/);

  assert.match(nextSidepanelCss, /\.runtime-card\s*\{/);
  assert.match(nextSidepanelCss, /\.runtime-actions\s*\{/);
  assert.match(nextSidepanelCss, /\.runtime-actions\[hidden\]/);
});

test('extension-next opens WebContainer previews through the Gate-hosted wrapper page', () => {
  // The wrapper MUST be served from Gate (127.0.0.1), never a chrome-extension
  // page: only a top-level 127.0.0.1 tab shares the (127.0.0.1, webcontainer-api.io)
  // partition where the offscreen-booted container registered its preview
  // service worker. A chrome-extension wrapper is a different partition and its
  // iframe can never reach that SW — it just shows "no server". The raw
  // *.webcontainer-api.io URL must also never be opened as a top-level tab.
  assert.match(nextBackgroundScript, /function webContainerPreviewPageUrl\(previewUrl = '', workspaceId = '', serverUrl = ''\)/);
  assert.match(nextBackgroundScript, /async function openWebContainerPreviewTab\(previewUrl = '', workspaceId = '', serverUrl = ''\)/);
  assert.match(nextBackgroundScript, /\$\{String\(serverUrl \|\| ''\)\.replace\(\/\\\/\$\/, ''\)\}\/webcontainer-preview/);
  assert.doesNotMatch(nextBackgroundScript, /chrome\.runtime\.getURL\(`preview\.html/);

  const previewStart = nextBackgroundScript.indexOf('async function openRuntimePreview');
  const previewEnd = nextBackgroundScript.indexOf('function sameSession', previewStart);
  assert.ok(previewStart >= 0 && previewEnd > previewStart);
  const previewSource = nextBackgroundScript.slice(previewStart, previewEnd);
  assert.match(previewSource, /target === 'webcontainer'\s*\n?\s*\? await openWebContainerPreviewTab\(previewUrl/);

  // Storage partitioning: a chrome-extension page's embedded iframe only shares
  // the top-level partition (and thus the WebContainer preview service worker)
  // when the extension holds host permission for that site. Without it the
  // preview iframe is partitioned and the SW never intercepts — blank preview.
  assert.ok(nextManifest.host_permissions?.includes('https://*.webcontainer-api.io/*'));
  assert.ok(nextManifest.host_permissions?.includes('https://*.webcontainer.io/*'));

  // The wrapper is served by Gate, so its script must be an absolute Gate path,
  // and Gate must map both the page and its script.
  assert.match(nextPreviewHtml, /src="\/webcontainer-preview\.js"/);
  assert.match(nextPreviewScript, /const PREVIEW_HOST_SUFFIX = '\.webcontainer-api\.io'/);
  assert.match(nextPreviewScript, /url\.protocol !== 'https:'/);
  assert.match(nextPreviewScript, /document\.createElement\('iframe'\)/);

  // The preview origin's service worker only gets registered when the preview
  // loads inside the page that booted the container; without the host's hidden
  // frame, extension preview tabs get a cold CDN 404 and render blank.
  assert.match(nextWebContainerHostScript, /function ensurePreviewFrame\(url = ''\)/);
  const readyStart = nextWebContainerHostScript.indexOf("container.on('server-ready'");
  const readyEnd = nextWebContainerHostScript.indexOf('});', readyStart);
  assert.match(nextWebContainerHostScript.slice(readyStart, readyEnd), /ensurePreviewFrame\(state\.previewUrl\)/);
  assert.match(nextWebContainerHostScript, /removePreviewFrame\(\)/);

  const serverSource = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'src', 'server.js'), 'utf8');
  assert.match(serverSource, /"child-src 'self' https:\/\/stackblitz\.com https:\/\/\*\.stackblitz\.com https:\/\/\*\.webcontainer-api\.io"/);
  assert.match(serverSource, /"frame-src 'self' https:\/\/stackblitz\.com https:\/\/\*\.stackblitz\.com https:\/\/\*\.webcontainer-api\.io"/);
  // Gate must serve the wrapper page and its script so the preview tab is a
  // 127.0.0.1 top-level page sharing the container's SW partition.
  assert.match(serverSource, /'\/webcontainer-preview': 'preview\.html'/);
  assert.match(serverSource, /'\/webcontainer-preview\.js': 'preview\.js'/);
  assert.match(serverSource, /pathname === '\/webcontainer-preview'/);
  assert.match(serverSource, /pathname === '\/webcontainer-preview\.js'/);

  // After-apply restarts mint a NEW preview URL (subdomain + port change), so a
  // stale open preview tab must be navigated to the fresh URL — a plain reload
  // of its old URL hits a dead container. This happens only on the non-ready ->
  // ready transition, never on repeated ready heartbeats.
  assert.match(nextBackgroundScript, /async function refreshPreviewTabsOnReady\(event = \{\}\)/);
  assert.match(nextBackgroundScript, /state !== 'ready' \|\| !previous \|\| previous === 'ready'/);
  assert.match(nextBackgroundScript, /await refreshPreviewTabsOnReady\(event\)\.catch/);
  assert.match(nextBackgroundScript, /const previewUrl = String\(event\.previewUrl \|\| ''\)\.trim\(\)/);
  assert.match(nextBackgroundScript, /const nextUrl = webContainerPreviewPageUrl\(previewUrl, workspaceId, serverUrl\)/);
  assert.match(nextBackgroundScript, /await chrome\.tabs\.update\(tab\.id, \{ url: nextUrl \}\)/);
});

test('WebContainer workspace operations hydrate an unmounted container before executing', () => {
  // A freshly booted container (after extension reload or wedge recovery) can
  // receive operations before any start command mounts the workspace; without
  // hydration files.read/process.exec silently run on an empty filesystem.
  assert.match(nextWebContainerHostScript, /async function ensureWorkspaceMounted\(container, sources = \[\]\)/);
  assert.match(nextWebContainerHostScript, /await ensureWorkspaceMounted\(container, sources\)/);
  assert.match(nextWebContainerHostScript, /executeWorkspaceOperation\(message\.operation, message\.workspaceId, message\.sources\)/);
  assert.match(nextWebContainerHostScript, /state\.mounted = true/);
  assert.match(nextWebContainerOffscreenScript, /sources: command\.sources/);

  const hydrateStart = nextWebContainerHostScript.indexOf('async function ensureWorkspaceMounted');
  const hydrateEnd = nextWebContainerHostScript.indexOf('async function executeWorkspaceOperation', hydrateStart);
  assert.ok(hydrateStart >= 0 && hydrateEnd > hydrateStart);
  const hydrateSource = nextWebContainerHostScript.slice(hydrateStart, hydrateEnd);
  assert.match(hydrateSource, /if \(state\.mounted\) return;/);
  assert.match(hydrateSource, /container\.mount\(sourceTree\(files\)\)/);
});

test('WebContainer host watchdog fails a wedged start and background recovers on the marker', () => {
  // A wedged container hangs boot/mount/spawn forever while the heartbeat keeps
  // ticking, so without a watchdog Gate believes the runtime is alive and every
  // operation dies with WEBCONTAINER_RUNTIME_UNAVAILABLE.
  assert.match(nextWebContainerHostScript, /const START_WATCHDOG_TIMEOUT_MS = 4 \* 60_000;/);
  assert.match(nextWebContainerHostScript, /function startWatchdog\(\)/);

  const watchdogStart = nextWebContainerHostScript.indexOf('function startWatchdog()');
  const watchdogEnd = nextWebContainerHostScript.indexOf('async function boot', watchdogStart);
  assert.ok(watchdogStart >= 0 && watchdogEnd > watchdogStart);
  const watchdogSource = nextWebContainerHostScript.slice(watchdogStart, watchdogEnd);
  assert.match(watchdogSource, /if \(state\.lifecycle !== 'starting'\) return;/);
  assert.match(watchdogSource, /WEBCONTAINER_HOST_WEDGED/);
  // The failed report must go out before the teardown attempt: teardown of a
  // wedged container can hang and would otherwise swallow the report.
  const emitAt = watchdogSource.indexOf("emit({ state: 'failed'");
  const teardownAt = watchdogSource.indexOf('teardownContainer().catch');
  assert.ok(emitAt >= 0 && teardownAt > emitAt);

  assert.match(nextWebContainerHostScript, /startHeartbeat\(\);\s*startWatchdog\(\);/);

  const serverReadyStart = nextWebContainerHostScript.indexOf("container.on('server-ready'");
  const serverReadyEnd = nextWebContainerHostScript.indexOf('});', serverReadyStart);
  assert.match(nextWebContainerHostScript.slice(serverReadyStart, serverReadyEnd), /stopWatchdog\(\)/);

  assert.match(nextBackgroundScript, /WEBCONTAINER_RECOVERY_PATTERN = \/unable to create more instances\|webcontainer_host_wedged\/i/);
  assert.match(nextBackgroundScript, /WEBCONTAINER_RECOVERY_PATTERN\.test\(error\)/);
  assert.match(nextBackgroundScript, /recoverWebContainerRuntime\(message\.session, event\)/);
});

test('WebContainer host keeps reporting after ready and does not restart on command redelivery', () => {
  // Gate redelivers the runtime command after WEBCONTAINER_CLIENT_TTL_MS of
  // report silence. A ready host must therefore keep heartbeating, and a
  // redelivered already-completed command must not kill the live preview.
  const serverReadyStart = nextWebContainerHostScript.indexOf("container.on('server-ready'");
  const serverReadyEnd = nextWebContainerHostScript.indexOf('});', serverReadyStart);
  assert.ok(serverReadyStart >= 0 && serverReadyEnd > serverReadyStart);
  const serverReadySource = nextWebContainerHostScript.slice(serverReadyStart, serverReadyEnd);
  assert.doesNotMatch(serverReadySource, /stopHeartbeat/);
  assert.match(serverReadySource, /state\.lifecycle = 'ready'/);
  assert.match(serverReadySource, /state\.completedCommandId = state\.command\?\.commandId \|\| null/);

  assert.match(nextWebContainerHostScript, /emit\(\{ state: state\.lifecycle \}\)/);
  assert.match(
    nextWebContainerHostScript,
    /commandId === state\.completedCommandId && state\.previewUrl && state\.process/
  );
});

test('WebContainer host treats textual ENOENT as an absent file during empty-workspace pre-read', () => {
  assert.match(nextWebContainerHostScript, /function missingFileError\(error = null\)/);
  assert.match(nextWebContainerHostScript, /error\?\.code === 'ENOENT'/);
  assert.match(nextWebContainerHostScript, /\\bENOENT\\b\|no such file or directory/i);
  assert.match(nextWebContainerHostScript, /if \(missingFileError\(error\)\) return \{ path, exists: false, content: '', bytes: 0 \}/);
  assert.doesNotMatch(nextWebContainerHostScript, /if \(error\?\.code === 'ENOENT'\) return \{ path, exists: false/);
});

test('extension-next WebContainer host is a thin Gate-driven execution surface', () => {
  assert.ok(nextManifest.permissions?.includes('offscreen'));
  assert.match(nextWebContainerHostHtml, /webcontainer-boundary-transport\.js/);
  assert.match(nextWebContainerHostHtml, /webcontainer-host\.js/);
  assert.match(nextWebContainerOffscreenHtml, /boundary-transport\.js/);
  assert.match(nextWebContainerOffscreenHtml, /webcontainer-offscreen\.js/);

  assert.match(nextBackgroundScript, /api\('\/api\/v2\/runtime\/bridge\/claim'/);
  assert.match(nextBackgroundScript, /api\('\/api\/v2\/runtime\/bridge\/report'/);
  assert.match(nextBackgroundScript, /chrome\.offscreen\.createDocument/);
  assert.match(nextBackgroundScript, /WEBCONTAINER_OFFSCREEN_URL = 'webcontainer-offscreen\.html'/);
  assert.match(nextBackgroundScript, /sources: claimed\.sources/);
  assert.match(nextBackgroundScript, /runtimeConfig: claimed\.runtimeConfig/);

  assert.match(nextWebContainerHostScript, /import\('\/vendor\/webcontainer-api\.bundle\.mjs'\)/);
  assert.match(nextWebContainerHostScript, /container\.mount\(sourceTree\(command\.sources\)\)/);
  assert.match(nextWebContainerHostScript, /container\.spawn\(words\[0\], words\.slice\(1\)\)/);
  assert.match(nextWebContainerHostScript, /container\.on\('server-ready'/);
  assert.match(nextWebContainerHostScript, /emit\(\{ state: 'ready', previewUrl: state\.previewUrl \}\)/);
  assert.match(nextWebContainerHostScript, /setInterval\(\(\) => \{\s*emit\(\{ state: state\.lifecycle \}\);\s*\}, 15_000\)/);

  assert.match(nextWebContainerOffscreenScript, /frameWorkspaceId === targetWorkspaceId/);
  assert.match(nextWebContainerOffscreenScript, /transport\.windowMessage\(frame\.contentWindow/);
  assert.match(nextWebContainerOffscreenScript, /transport\.runtimeMessage\(/);
  assert.match(nextWebContainerOffscreenScript, /session: runtimeSession/);

  for (const source of [nextBackgroundScript, nextWebContainerHostScript, nextWebContainerOffscreenScript]) {
    assert.doesNotMatch(source, /localStorage|sessionStorage/);
    assert.doesNotMatch(source, /WEBCONTAINER_OFFSCREEN_STATE_KEY|terminal-request:v1|terminal-response:|debug:v1/);
  }
  assert.doesNotMatch(nextWebContainerHostScript, /chrome\.storage/);
  assert.doesNotMatch(nextWebContainerOffscreenScript, /chrome\.storage/);
});



test('extension-next refreshes the Threads unread counter while Activity remains active', () => {
  const visibleStart = nextSidepanelScript.indexOf('async function refreshVisibleWorkspaceView');
  const visibleEnd = nextSidepanelScript.indexOf('async function refreshState', visibleStart);
  assert.ok(visibleStart >= 0 && visibleEnd > visibleStart);

  const visibleSource = nextSidepanelScript.slice(visibleStart, visibleEnd);
  assert.match(visibleSource, /const threadsRefresh = refreshThreads\(\)\.catch\(\(\) => null\)/);
  assert.match(visibleSource, /else \{\s*result = await refreshActivity\(\);\s*\}/);
  assert.match(visibleSource, /await Promise\.all\(\[autoRefresh, threadsRefresh\]\)/);
  assert.equal((visibleSource.match(/refreshThreads\(\)/g) || []).length, 1);
});


test('extension-next executes Gate-owned scheduled reloads through the existing Auto alarm', () => {
  assert.match(nextSidepanelHtml, /id="reloadJobForm"/);
  assert.match(nextSidepanelHtml, /id="reloadJobAtInput" type="datetime-local"/);
  assert.match(nextSidepanelHtml, /id="reloadJobsBox"/);
  assert.match(nextSidepanelScript, /async function refreshReloadJobs\(\)/);
  assert.match(nextSidepanelScript, /ITERA_NEXT_MUTATE_RELOAD_JOB/);
  assert.match(nextSidepanelScript, /activeWorkspaceTab === 'system'[\s\S]*refreshReloadJobs\(\)/);
  assert.match(nextBackgroundScript, /async function reloadJobsTick\(reason = 'manual'\)/);
  assert.match(nextBackgroundScript, /const tabs = await openDriverTabs\(\)/);
  assert.match(nextBackgroundScript, /action: 'claim'/);
  assert.match(nextBackgroundScript, /await chrome\.tabs\.reload\(tab\.id\)/);
  assert.match(nextBackgroundScript, /action: 'report'/);
  assert.match(nextBackgroundScript, /alarm\?\.name === AUTO_LOOP_ALARM[\s\S]*reloadJobsTick\('alarm'\)[\s\S]*autoTick\('alarm'\)/);
  assert.match(nextBackgroundScript, /reloadJobsTick\('worker-start'\)[\s\S]*autoTick\('worker-start'\)/);
  assert.doesNotMatch(nextBackgroundScript, /RELOAD_JOB_ALARM|scheduleReloadJobAlarm|setTimeout\([^)]*reloadJobsTick/);
});

// One placeholder covered three different situations — no bound session, a
// connect in flight, and a dropped stream backing off — so the panel could not
// be used to tell them apart. "Waiting for the server snapshot" in particular
// was shown for `idle`, the state the background returns when there is no
// session at all, which meant it never resolved and never explained why.
test('extension-next Activity placeholder names the actual stream state', () => {
  // No session is its own state, checked before any spinner.
  assert.match(
    nextSidepanelScript,
    /if \(!state\.session\?\.providerId \|\| !state\.session\?\.sessionKey\) \{[\s\S]{0,900}No provider session/
  );
  // A backing-off stream is distinguishable from a first connect, with attempt.
  assert.match(nextSidepanelScript, /if \(status === 'reconnecting'\)/);
  assert.match(nextSidepanelScript, /Reconnecting to Activity/);
  assert.match(nextSidepanelScript, /state\.reconnectAttempt/);
  // The no-session message must name the tab the worker inspected, otherwise
  // it cannot be checked from the panel itself.
  assert.match(nextSidepanelScript, /const observed = lastActiveState\?\.tab \|\| null/);
  assert.match(nextSidepanelScript, /This window&rsquo;s active tab is/);
  // A bound session whose stream is down must say so instead of blaming the
  // user for not opening a conversation.
  assert.match(nextSidepanelScript, /Activity stream \$\{escapeHtml\(status \|\| 'closed'\)\}/);
  assert.doesNotMatch(nextSidepanelScript, /No live connection/);
  // The no-session branch must come first, otherwise the idle spinner wins again.
  const noSession = nextSidepanelScript.indexOf('No provider session');
  const connecting = nextSidepanelScript.indexOf('Connecting to Activity');
  assert.ok(noSession > 0 && connecting > noSession, 'the no-session branch must precede the connecting spinner');
});

// The sidepanel's window id decides which window's active tab Activity follows.
// It was resolved once and cached for the life of the page, so a single wrong
// answer pinned the panel to another window's active tab — indistinguishable
// from "no bound conversation", and only clearable by reloading the extension.
test('extension-next re-resolves the sidepanel window instead of caching it forever', () => {
  assert.match(nextSidepanelScript, /function invalidateSidepanelWindowId\(\) \{[\s\S]{0,160}sidepanelWindowId = null;[\s\S]{0,80}sidepanelWindowPromise = null;/);
  assert.match(nextSidepanelScript, /document\.addEventListener\('visibilitychange'[\s\S]{0,160}invalidateSidepanelWindowId\(\)/);
  assert.match(nextSidepanelScript, /window\.addEventListener\('focus', invalidateSidepanelWindowId\)/);
});

test('WebContainer output relay fails closed before reporting operation success', () => {
  assert.match(nextWebContainerOffscreenScript, /const operationOutputErrors = new Map\(\)/);
  assert.match(nextWebContainerOffscreenScript, /if \(isOutput\) \{[\s\S]*await transport\.runtimeMessage\(relayMessage\);[\s\S]*operationOutputErrors\.set\(operationId, relayErrorText\(error\)\)/);
  assert.match(nextWebContainerOffscreenScript, /if \(isFinalOperation\) \{[\s\S]*operationStatus: 'failed'[\s\S]*operationOk: false[\s\S]*operationResult: null[\s\S]*Canonical terminal output upload failed:/);
  assert.match(nextWebContainerOffscreenScript, /eventRelay = eventRelay[\s\S]*\.then\(\(\) => relayHostEvent\(message, relayMessage\)\)/);
  assert.doesNotMatch(nextWebContainerOffscreenScript, /eventRelay = eventRelay\s*\.catch\(\(\) => \{\}\)/);
});
