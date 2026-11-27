'use strict';

importScripts(
  'boundary-transport.js',
  'automation-plugin-host.js',
  'automation-bootstrap.js',
  'browser-tool-runtime.js'
);

const transport = globalThis.IteraBoundaryTransport;
const automationPlugins = globalThis.IteraAutomationPlugins;
const DEFAULT_SERVER_URL = 'http://127.0.0.1:17373';
const DEFAULT_WORKSPACE_ID = 'itera-core';
const SETTINGS_KEY = 'iteraNextSettings';
const CONTROLLER_ID_KEY = 'iteraNextControllerId';
const CONTROLLER_HEARTBEAT_TTL_MS = 45_000;
const CONTROLLER_HEARTBEAT_CACHE_MS = 10_000;
const SESSION_BINDING_CACHE_MS = 5_000;
const EVAL_WORKSPACE_CACHE_MS = 60_000;
const AUTO_LOOP_ALARM = 'itera-next-auto-loop';
const DELIVERY_LEASE_MS = 120_000;
const DELIVERY_SEND_TIMEOUT_MS = 90_000;

// Constructed after the constants it reads. `const` bindings sit in the
// temporal dead zone until their own declaration runs, so building the runtime
// above `DELIVERY_SEND_TIMEOUT_MS` threw at the service worker's top level —
// which kills the whole worker, not just the browser tool: no heartbeat, no
// scan, no ingest, no claim, and a side panel stuck on "session-missing".
// Construct the runtime after all of its dependencies are initialized.
const browserToolRuntime = globalThis.IteraBrowserToolRuntime.create({
  chrome: globalThis.chrome,
  transport,
  automationPlugins,
  automationPluginEnabled,
  api,
  sendTabMessage,
  sessionIdentity,
  activityStreamKey,
  nowIso,
  deliverySendTimeoutMs: DELIVERY_SEND_TIMEOUT_MS
});
const WEBCONTAINER_BRIDGE_ALARM = 'itera-next-webcontainer-bridge';
const WEBCONTAINER_OFFSCREEN_URL = 'webcontainer-offscreen.html';
const WEBCONTAINER_FRAME_COMMAND = 'ITERA_NEXT_WEBCONTAINER_FRAME_COMMAND';
const WEBCONTAINER_FRAME_STATE = 'ITERA_NEXT_WEBCONTAINER_FRAME_STATE';
const WEBCONTAINER_PREVIEW_WAIT_TIMEOUT_MS = 45_000;
const WEBCONTAINER_PREVIEW_POLL_INTERVAL_MS = 250;
const WEBCONTAINER_RECOVERY_PATTERN = /unable to create more instances|webcontainer_host_wedged/i;
const WEBCONTAINER_INSTANCE_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const webContainerInstanceRecoveryAt = new Map();
const webContainerLastLifecycle = new Map();
const controllerHeartbeatCache = new Map();
const controllerHeartbeatInFlight = new Map();
const sessionBindingCache = new Map();
const sessionBindingInFlight = new Map();
const sessionBindingCacheVersion = new Map();
// Идентификаторы эвал-полигонов (workspace.eval === true) из /api/workspaces.
// Список меняется только правкой config/workspaces.json, поэтому кэша на
// минуту достаточно, а пустой кэш просто означает «DOM не снимаем».
let evalWorkspaceIdsCache = { ids: new Set(), expiresAtMs: 0 };

const activityStreams = new Map();

let autoSweepRunning = false;
let autoSweepStartedMs = 0;
// Ceiling on how long a single sweep may hold the lock. A healthy sweep settles
// in seconds; if one ever runs longer it is presumed wedged and the next
// background-owned alarm or explicit queue event may reclaim it.
const AUTO_SWEEP_MAX_MS = 60_000;
let autoSweepState = {
  ok: true,
  enabled: false,
  running: false,
  reason: null,
  session: null,
  controller: null,
  blockCount: 0,
  ingested: 0,
  duplicateCount: 0,
  delivered: false,
  passive: false,
  error: null,
  updatedAt: null
};
// loopKey -> startedMs. A Map (not a Set) so a session lock that was never
// released — its holder's `finally` skipped because the worker stayed alive on
// the persistent activity stream — can be reclaimed by age. Without this the
// per-session guard sits before scan/claim, so every tick heartbeats then bails
// `skipped`: presence stays fresh while the auto loop silently never drives.
const autoLoopRunningSessions = new Map();
const AUTO_LOOP_SESSION_MAX_MS = 60_000;
const autoLoopStates = new Map();

function autoLoopSessionLocked(loopKey) {
  const startedMs = autoLoopRunningSessions.get(loopKey);
  return startedMs !== undefined && (Date.now() - startedMs) < AUTO_LOOP_SESSION_MAX_MS;
}
const activeDeliveries = new Map();

// A provider cooldown is an account-wide anti-abuse window, not a property of
// one delivery: while it holds, every claim would burn an attempt against a
// chat that cannot accept anything. So the gate sits in front of the claim
// loop, not around the send.
const DELIVERY_COOLDOWN_DEFAULT_MS = 5 * 60 * 1000;
const DELIVERY_COOLDOWN_MAX_MS = 60 * 60 * 1000;
const DELIVERY_COOLDOWN_JITTER_MS = 45_000;
// Paces successful batches. The throttle is triggered by machine-regular
// cadence as much as by volume, so the gap is deliberately uneven.
const DELIVERY_MIN_GAP_MS = 8_000;
const DELIVERY_GAP_JITTER_MS = 7_000;
// Storage, not a module Map: this is an MV3 service worker, so Chrome tears the
// worker down after seconds of idle and the auto-loop alarm wakes a fresh one
// with empty module state. A 29-minute window held in memory would not survive
// the first sleep — and scheduleExtensionReloadAfterDelivery wipes it outright.
const DELIVERY_GATES_KEY = 'iteraNextDeliveryGates';
const DELIVERY_GATE_BUCKETS = Object.freeze(['cooldown', 'pacing']);

async function readDeliveryGates() {
  const stored = await storageGet([DELIVERY_GATES_KEY]).catch(() => null);
  const gates = stored?.[DELIVERY_GATES_KEY];
  return gates && typeof gates === 'object' ? gates : {};
}

function liveDeliveryGates(bucket, nowMs) {
  const kept = {};
  for (const [key, entry] of Object.entries(bucket || {})) {
    if (Number(entry?.untilMs || 0) > nowMs) kept[key] = entry;
  }
  return kept;
}

// Null once the window has passed, so callers read "paused or not" rather than
// having to compare timestamps themselves.
async function deliveryGateEntry(bucketName, key) {
  const gates = await readDeliveryGates();
  const entry = gates?.[bucketName]?.[key] || null;
  const remainingMs = Number(entry?.untilMs || 0) - Date.now();
  return remainingMs > 0 ? { ...entry, remainingMs } : null;
}

// Expired entries of every bucket are dropped on each write: sessions come and
// go, and nothing else would ever clean up after them.
async function startDeliveryGate(bucketName, key, untilMs, extra = {}) {
  const nowMs = Date.now();
  const gates = await readDeliveryGates();
  const entry = { untilMs, startedAt: new Date(nowMs).toISOString(), ...extra };
  const next = {};
  for (const name of DELIVERY_GATE_BUCKETS) next[name] = liveDeliveryGates(gates[name], nowMs);
  next[bucketName] = { ...next[bucketName], [key]: entry };
  await storageSet({ [DELIVERY_GATES_KEY]: next }).catch(() => null);
  return entry;
}

function startDeliveryCooldown(key, retryAfterMs, reason) {
  // Honour the provider's own number when it named one, then add a random beat
  // on top: resuming the instant the timer expires is itself a machine-regular
  // pattern, and every session throttled together would resume in lockstep.
  const named = Number(retryAfterMs) > 0 ? Number(retryAfterMs) : DELIVERY_COOLDOWN_DEFAULT_MS;
  const base = Math.min(DELIVERY_COOLDOWN_MAX_MS, named);
  const untilMs = Date.now() + base + Math.floor(Math.random() * DELIVERY_COOLDOWN_JITTER_MS);
  return startDeliveryGate('cooldown', key, untilMs, { reason: compactText(reason, 200) });
}

function startDeliveryPacing(key) {
  const gap = DELIVERY_MIN_GAP_MS + Math.floor(Math.random() * DELIVERY_GAP_JITTER_MS);
  return startDeliveryGate('pacing', key, Date.now() + gap);
}

function nowIso() {
  return new Date().toISOString();
}

function compactText(value, limit = 300) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

function storageSet(value) {
  return chrome.storage.local.set(value);
}

function runtimeError(message, extra = {}) {
  return { ok: false, error: String(message || 'Unknown error.'), ...extra };
}

function notifyActiveTabChanged(reason = 'tab-changed', tabId = null, windowId = null) {
  try {
    const pending = transport.runtimeMessage({
      type: 'ITERA_NEXT_ACTIVE_TAB_CHANGED',
      reason,
      tabId: Number(tabId || 0) || null,
      windowId: Number(windowId || 0) || null,
      changedAt: nowIso()
    });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {}

  setTimeout(async () => {
    try {
      if (await activeDriverTab()) await autoTick(reason);
    } catch {}
  }, 0);
}

function deployPlanHasAction(plan = [], action = '') {
  const wanted = String(action || '').trim();
  if (!wanted) return false;
  return (Array.isArray(plan) ? plan : [])
    .some((item) => String(item?.action || '').trim() === wanted);
}

function deliveryClaimsRequireExtensionReload(claims = []) {
  return (Array.isArray(claims) ? claims : [])
    .some((claim) => deployPlanHasAction(claim?.delivery?.deployPlan, 'reload-extension'));
}

function scheduleExtensionReloadAfterDelivery(claims = []) {
  if (!deliveryClaimsRequireExtensionReload(claims)) return false;
  setTimeout(() => chrome.runtime.reload(), 120);
  return true;
}

function scheduleAutoLoop() {
  if (!chrome.alarms?.create) throw new Error('chrome.alarms is required for autonomous Auto.');
  const result = chrome.alarms.create(AUTO_LOOP_ALARM, {
    delayInMinutes: 0.5,
    periodInMinutes: 0.5
  });
  if (result && typeof result.catch === 'function') result.catch(() => {});
}

async function settings() {
  const stored = await storageGet([SETTINGS_KEY]);
  const value = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === 'object' ? stored[SETTINGS_KEY] : {};
  return {
    serverUrl: String(value.serverUrl || DEFAULT_SERVER_URL).replace(/\/$/, ''),
    apiToken: value.apiToken || '',
    workspaceId: String(value.workspaceId || DEFAULT_WORKSPACE_ID).trim() || DEFAULT_WORKSPACE_ID,
    sessionMode: value.sessionMode === 'manual' ? 'manual' : 'automatic',
    disabledAutomationPluginIds: [...new Set((Array.isArray(value.disabledAutomationPluginIds)
      ? value.disabledAutomationPluginIds
      : []).map((id) => String(id || '').trim()).filter(Boolean))]
  };
}

async function saveSettings(patch = {}) {
  const previous = await settings();
  const next = {
    serverUrl: String(patch.serverUrl || previous.serverUrl || DEFAULT_SERVER_URL).replace(/\/$/, ''),
    apiToken: patch.apiToken === undefined ? previous.apiToken : String(patch.apiToken || ''),
    workspaceId: String(patch.workspaceId || previous.workspaceId || DEFAULT_WORKSPACE_ID).trim() || DEFAULT_WORKSPACE_ID,
    sessionMode: patch.sessionMode === undefined
      ? previous.sessionMode
      : patch.sessionMode === 'manual' ? 'manual' : 'automatic',
    disabledAutomationPluginIds: patch.disabledAutomationPluginIds === undefined
      ? previous.disabledAutomationPluginIds
      : [...new Set((Array.isArray(patch.disabledAutomationPluginIds)
        ? patch.disabledAutomationPluginIds
        : []).map((id) => String(id || '').trim()).filter(Boolean))]
  };
  await storageSet({ [SETTINGS_KEY]: next });
  return next;
}

async function api(path, options = {}) {
  let config = await settings();
  if (!config.apiToken && !['/api/pair', '/api/pair-auto', '/api/health'].includes(String(path || ''))) {
    await pairAuto();
    config = await settings();
  }
  const headers = {
    'Content-Type': 'application/json',
    ...(config.apiToken ? { Authorization: `Bearer ${config.apiToken}` } : {})
  };
  const response = await transport.http(`${config.serverUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      const error = new Error(`Gate returned a non-JSON response (${response.status}): ${compactText(text, 240) || 'empty body'}`);
      error.status = response.status;
      error.code = 'GATE_INVALID_JSON';
      error.details = { contentType: response.headers.get('content-type') || null };
      throw error;
    }
  }
  if (!response.ok || data.ok === false) {
    const error = new Error(data.error?.message || `Gate request failed: ${response.status}`);
    error.status = response.status;
    error.code = data.error?.code || null;
    error.details = data.error?.details || null;
    throw error;
  }
  return data;
}

async function pairWithCode(code) {
  const data = await api('/api/pair', {
    method: 'POST',
    body: { code: String(code || '').trim(), extensionId: chrome.runtime.id }
  });
  if (!data.token) throw new Error('Gate did not return an API token.');
  await saveSettings({ apiToken: data.token });
  return { ok: true, paired: true };
}

async function pairAuto() {
  const data = await api('/api/pair-auto', { method: 'POST', body: {} });
  if (!data.token) throw new Error('Gate did not return an API token.');
  await saveSettings({ apiToken: data.token });
  return { ok: true, paired: true };
}

async function getControllerId() {
  const stored = await storageGet([CONTROLLER_ID_KEY]);
  const existing = String(stored[CONTROLLER_ID_KEY] || '').trim();
  if (existing) return existing;
  const id = `controller:${crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`}`;
  await storageSet({ [CONTROLLER_ID_KEY]: id });
  return id;
}

function sessionIdentity(session = {}) {
  const providerId = String(session?.providerId || session?.provider || '').trim();
  const sessionKey = String(session?.sessionKey || session?.key || '').trim();
  if (!providerId || !sessionKey) return null;
  return { providerId, sessionKey };
}

function sessionIdentityKey(session = {}) {
  const identity = sessionIdentity(session);
  return identity ? `${identity.providerId}\n${identity.sessionKey}` : '';
}

function setSessionBindingCache(session = {}, binding = null) {
  const key = sessionIdentityKey(session);
  if (!key) return binding;
  sessionBindingCacheVersion.set(key, Number(sessionBindingCacheVersion.get(key) || 0) + 1);
  sessionBindingCache.set(key, {
    binding,
    expiresAtMs: Date.now() + SESSION_BINDING_CACHE_MS
  });
  return binding;
}

function invalidateSessionBindingCache(session = {}) {
  const key = sessionIdentityKey(session);
  if (!key) return;
  sessionBindingCacheVersion.set(key, Number(sessionBindingCacheVersion.get(key) || 0) + 1);
  sessionBindingCache.delete(key);
}

function manualSessionForWorkspace(workspaceId = '') {
  const id = String(workspaceId || '').trim();
  if (!id) return null;
  return {
    providerId: 'manual',
    providerLabel: 'Manual handoff',
    sessionKey: `workspace:${id}`,
    key: `workspace:${id}`,
    title: `Manual · ${id}`,
    url: '',
    manual: true,
    automationPluginId: null,
    automationCapabilities: []
  };
}

async function heartbeatController(session = {}, tabId = null, observed = {}) {
  const identity = sessionIdentity(session);
  if (!identity) return { ok: false, active: false, reason: 'session-missing' };

  const controllerId = await getControllerId();
  const normalizedTabId = Number(tabId || 0) || null;
  const observedGenerating = typeof observed.generating === 'boolean'
    ? String(observed.generating)
    : 'unknown';
  const cacheKey = [
    controllerId,
    identity.providerId,
    identity.sessionKey,
    normalizedTabId || 0,
    observedGenerating
  ].join('\n');
  const cached = controllerHeartbeatCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) return cached.result;
  if (controllerHeartbeatInFlight.has(cacheKey)) return controllerHeartbeatInFlight.get(cacheKey);

  const request = api('/api/v2/controllers/heartbeat', {
    method: 'POST',
    body: {
      ...identity,
      controllerId,
      tabId: normalizedTabId,
      ttlMs: CONTROLLER_HEARTBEAT_TTL_MS,
      ...(typeof observed.generating === 'boolean' ? { generating: observed.generating } : {})
    }
  }).then((result) => {
    const binding = result?.binding || null;
    if (result?.unbound === true || Object.prototype.hasOwnProperty.call(result || {}, 'binding')) {
      setSessionBindingCache(identity, binding);
    }
    const normalized = {
      ok: result?.ok !== false,
      active: result?.active !== false,
      passive: result?.passive === true,
      unbound: result?.unbound === true,
      workspaceId: result?.workspaceId || null,
      binding,
      controller: result?.controller || null,
      controllers: Array.isArray(result?.controllers) ? result.controllers : []
    };
    controllerHeartbeatCache.set(cacheKey, {
      result: normalized,
      expiresAtMs: Date.now() + CONTROLLER_HEARTBEAT_CACHE_MS
    });
    return normalized;
  }).finally(() => {
    if (controllerHeartbeatInFlight.get(cacheKey) === request) {
      controllerHeartbeatInFlight.delete(cacheKey);
    }
  });

  controllerHeartbeatInFlight.set(cacheKey, request);
  return request;
}

function providerSessionFromTab(tab = {}) {
  return automationPlugins?.resolveSessionForTab?.(tab) || null;
}

function supportedSessionTab(tab = {}) {
  return Boolean(tab?.id && providerSessionFromTab(tab));
}

function supportedDriverTab(tab = {}) {
  return Boolean(automationPlugins?.pluginForTab?.(tab, 'page.deliver'));
}

async function activeTabMatching(predicate, windowId = null) {
  const scopedWindowId = Number(windowId || 0) || null;
  const active = await chrome.tabs.query(scopedWindowId
    ? { active: true, windowId: scopedWindowId }
    : { active: true, currentWindow: true });
  return active.find(predicate) || null;
}

function activeSessionTab(windowId = null) {
  return activeTabMatching(supportedSessionTab, windowId);
}

function activeDriverTab(windowId = null) {
  return activeTabMatching(supportedDriverTab, windowId);
}

async function openDriverTabs() {
  const tabs = (await chrome.tabs.query({})).filter(supportedDriverTab);
  const unique = new Map();
  for (const tab of tabs) {
    const session = providerSessionFromTab(tab);
    const key = session ? `${session.providerId}:${session.sessionKey}` : '';
    if (!key) continue;
    const previous = unique.get(key);
    if (!previous || tab.active === true || Number(tab.id || 0) < Number(previous.id || 0)) {
      unique.set(key, tab);
    }
  }
  return [...unique.values()];
}


function activeBrowserTab(windowId = null) {
  return activeTabMatching((tab) => Boolean(tab?.id), windowId);
}

async function activeSessionState(windowId = null) {
  const [tab, config] = await Promise.all([
    activeBrowserTab(windowId).catch(() => null),
    settings()
  ]);
  const tabSnapshot = tab?.id
    ? { id: tab.id, title: tab.title || '', url: tab.url || '' }
    : null;
  const sessionPlugin = tab ? automationPlugins?.pluginForTab?.(tab, 'session.resolve') || null : null;
  const pageAutomationPlugin = tab ? automationPlugins?.pluginForTab?.(tab, 'page.scan') || null : null;
  const resolvedSession = tab ? providerSessionFromTab(tab) : null;
  const useManualSession = config.sessionMode === 'manual';
  const session = useManualSession
    ? manualSessionForWorkspace(config.workspaceId)
    : resolvedSession;
  // This state is window-scoped by design — the panel follows the active tab of
  // its own window — while Auto sweeps every window. So the panel can be blank
  // while commands keep flowing, and the old message ("No project is selected
  // for manual work") named a mode the user was not even in. Say which tab was
  // actually inspected; that is the difference between a wrong window, a
  // background tab, and a genuinely unsupported page.
  if (!session) {
    const where = tabSnapshot
      ? `Active tab in this window: ${compactText(tabSnapshot.title || tabSnapshot.url || `tab ${tabSnapshot.id}`, 90)}.`
      : 'This window has no active tab.';
    return runtimeError(
      useManualSession
        ? `Manual mode is on but no project is selected. ${where}`
        : `No provider conversation is active in this window. ${where}`,
      {
        tab: tabSnapshot,
        providerSupported: Boolean(sessionPlugin),
        automationAvailable: Boolean(pageAutomationPlugin),
        automationPlugins: automationPlugins?.list?.() || []
      }
    );
  }

  const providerSupported = session.manual === true || Boolean(sessionPlugin);
  try {
    const binding = session.manual === true
      ? await ensureManualWorkspaceBinding(config.workspaceId)
      : await resolveSessionBinding(session);
    const controller = await heartbeatController(session, session.manual === true ? null : tab?.id || null);
    return {
      ok: true,
      provider: session.providerId,
      providerSupported,
      automationAvailable: Boolean(pageAutomationPlugin),
      availableAutomationSession: pageAutomationPlugin ? resolvedSession : null,
      automationPlugins: automationPlugins?.list?.() || [],
      manual: session.manual === true,
      sessionMode: session.manual === true ? 'manual' : 'automatic',
      session,
      binding,
      tab: tabSnapshot,
      controller,
      driverReady: false,
      generating: null,
      composer: null
    };
  } catch (error) {
    return runtimeError(error.message || 'Gate is unavailable.', {
      code: error.code || null,
      status: error.status || null,
      gateUnavailable: true,
      provider: session.providerId,
      providerSupported,
      automationAvailable: Boolean(pageAutomationPlugin),
      availableAutomationSession: pageAutomationPlugin ? resolvedSession : null,
      automationPlugins: automationPlugins?.list?.() || [],
      manual: session.manual === true,
      sessionMode: session.manual === true ? 'manual' : 'automatic',
      session,
      binding: null,
      tab: tabSnapshot,
      controller: null,
      driverReady: false,
      generating: null,
      composer: null
    });
  }
}

async function sendTabMessage(tabId, message, options = {}) {
  try {
    const response = await transport.tabMessage(tabId, message, options);
    return response || runtimeError('Content script returned no response.');
  } catch (error) {
    return runtimeError(error.message || 'Content script did not answer.');
  }
}

async function ensureContentScript(tabId) {
  const ping = await sendTabMessage(tabId, { type: 'ITERA_NEXT_PING' });
  if (ping?.ok) return true;

  const tab = await chrome.tabs.get(Number(tabId || 0));
  const files = automationPlugins?.contentScriptFilesForTab?.(tab) || [];
  if (!files.length) throw new Error('No automation plugin can inject this tab.');

  await transport.executeScript(tabId, files);
  const ready = await sendTabMessage(tabId, { type: 'ITERA_NEXT_PING' });
  if (!ready?.ok) throw new Error(ready?.error || 'Automation plugin content script did not become ready.');
  return true;
}

async function providerStateForTab(tabId) {
  const id = Number(tabId || 0) || 0;
  if (!id) return runtimeError('Provider tab id is missing.', { tab: null });

  let tab;
  try {
    tab = await chrome.tabs.get(id);
  } catch (error) {
    return runtimeError(error.message || 'Provider tab is unavailable.', { tab: null });
  }
  if (!supportedDriverTab(tab)) return runtimeError('The delivery target is no longer a supported provider conversation.', { tab: null });

  await ensureContentScript(id);
  const state = await sendTabMessage(id, { type: 'ITERA_NEXT_PROVIDER_STATE' });
  if (!state?.ok) return state;
  const controller = await heartbeatController(state.session, id, {
    generating: state.generating === true
  });
  return { ...state, tab: { id, title: tab.title || '', url: tab.url || '' }, controller };
}

async function activeProviderState(windowId = null) {
  const tab = await activeDriverTab(windowId);
  if (!tab?.id) return runtimeError('No active supported provider tab.', { tab: null });
  return providerStateForTab(tab.id);
}

async function scanProviderTab(tabId) {
  const state = await providerStateForTab(tabId);
  if (!state.ok) return state;
  const scan = await sendTabMessage(state.tab.id, { type: 'ITERA_NEXT_SCAN' });
  return {
    ...scan,
    session: state.session,
    tab: state.tab,
    controller: state.controller,
    generating: state.generating === true
  };
}

async function scanActiveTab(windowId = null) {
  const tab = await activeDriverTab(windowId);
  if (!tab?.id) return runtimeError('No active supported provider tab.', { tab: null });
  return scanProviderTab(tab.id);
}

async function bindSessionToWorkspaceExplicitly(session = {}, workspaceId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot bind without provider session identity.');
  const binding = await resolveSessionBinding(identity);

  if (binding?.workspaceId) {
    await saveSettings({ workspaceId: binding.workspaceId });
    return { ok: true, binding, unchanged: true };
  }

  const targetWorkspaceId = String(workspaceId || (await settings()).workspaceId || DEFAULT_WORKSPACE_ID).trim() || DEFAULT_WORKSPACE_ID;
  invalidateSessionBindingCache(identity);
  const data = await api('/api/session-bindings/bind', {
    method: 'POST',
    body: {
      workspaceId: targetWorkspaceId,
      ...identity,
      title: session.title || null,
      sessionUrl: session.url || null,
      url: session.url || null,
      source: {
        type: 'extension-next',
        boundAt: nowIso()
      }
    }
  });
  setSessionBindingCache(identity, data?.binding || null);
  await saveSettings({ workspaceId: targetWorkspaceId });
  return data;
}

async function resolveSessionBinding(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot resolve Auto without provider session identity.');
  const key = sessionIdentityKey(identity);
  const cached = sessionBindingCache.get(key);
  if (cached && cached.expiresAtMs > Date.now()) return cached.binding;
  if (sessionBindingInFlight.has(key)) return sessionBindingInFlight.get(key);

  const version = Number(sessionBindingCacheVersion.get(key) || 0);
  const request = api('/api/session-bindings/resolve', {
    method: 'POST',
    body: identity
  }).then((result) => {
    const binding = result?.binding || null;
    if (Number(sessionBindingCacheVersion.get(key) || 0) === version) {
      sessionBindingCache.set(key, {
        binding,
        expiresAtMs: Date.now() + SESSION_BINDING_CACHE_MS
      });
    }
    return binding;
  }).finally(() => {
    if (sessionBindingInFlight.get(key) === request) sessionBindingInFlight.delete(key);
  });

  sessionBindingInFlight.set(key, request);
  return request;
}

async function ensureManualWorkspaceBinding(workspaceId = '') {
  const targetWorkspaceId = String(workspaceId || '').trim();
  const session = manualSessionForWorkspace(targetWorkspaceId);
  const identity = sessionIdentity(session);
  if (!targetWorkspaceId || !identity) throw new Error('Manual work requires a project workspace.');

  let binding = await resolveSessionBinding(identity);
  if (!binding?.workspaceId) {
    const created = await api('/api/session-bindings/bind', {
      method: 'POST',
      body: {
        workspaceId: targetWorkspaceId,
        ...identity,
        title: session.title,
        sessionUrl: null,
        url: null,
        source: {
          type: 'manual-core',
          boundAt: nowIso()
        }
      }
    });
    binding = setSessionBindingCache(identity, created?.binding || null);
  }
  if (binding?.workspaceId !== targetWorkspaceId) {
    throw new Error(`Manual session is bound to ${binding?.workspaceId || 'another project'}, not ${targetWorkspaceId}.`);
  }
  if (binding.auto !== false) {
    const paused = await api('/api/session-bindings/set-auto', {
      method: 'POST',
      body: { ...identity, auto: false }
    });
    binding = setSessionBindingCache(identity, paused?.binding || binding);
  }
  return binding;
}

async function projectState() {
  const [workspaceResult, bindingResult] = await Promise.all([
    api('/api/workspaces'),
    api('/api/session-bindings')
  ]);

  return {
    ok: true,
    workspaces: Array.isArray(workspaceResult.workspaces) ? workspaceResult.workspaces : [],
    bindings: Array.isArray(bindingResult.bindings) ? bindingResult.bindings : []
  };
}

async function evalWorkspaceIds() {
  if (Date.now() < evalWorkspaceIdsCache.expiresAtMs) return evalWorkspaceIdsCache.ids;
  const result = await api('/api/workspaces');
  const ids = new Set((Array.isArray(result.workspaces) ? result.workspaces : [])
    .filter((workspace) => workspace?.eval === true)
    .map((workspace) => String(workspace?.id || '').trim())
    .filter(Boolean));
  evalWorkspaceIdsCache = { ids, expiresAtMs: Date.now() + EVAL_WORKSPACE_CACHE_MS };
  return ids;
}

// Снимок DOM после доставки — единственная эвал-специфичная работа расширения.
// Снимаем только у сессий, привязанных к воркспейсу с eval: true: с рабочих
// чатов транскрипт наружу не уходит. Один снимок на доставку; stage говорит,
// успел ли к этому моменту confirm. Сбой снимка не трогает доставку.
async function captureEvalDomSnapshot(session = {}, tabId = 0, context = {}) {
  const identity = sessionIdentity(session);
  const id = Number(tabId || 0) || 0;
  if (!identity || !id) return { ok: false, captured: false, reason: 'session-or-tab-missing' };

  const binding = await resolveSessionBinding(identity).catch(() => null);
  const workspaceId = String(binding?.workspaceId || '').trim();
  if (!workspaceId) return { ok: true, captured: false, reason: 'session-unbound' };
  if (!(await evalWorkspaceIds()).has(workspaceId)) {
    return { ok: true, captured: false, reason: 'not-an-eval-workspace' };
  }

  const snapshot = await sendTabMessage(id, { type: 'ITERA_NEXT_EVAL_SNAPSHOT' });
  if (!snapshot?.ok || !String(snapshot.transcript || '').trim()) {
    return { ok: false, captured: false, reason: snapshot?.error || 'empty-transcript' };
  }

  const stored = await api('/api/eval/dom-snapshot', {
    method: 'POST',
    body: {
      ...identity,
      stage: context.confirmed === true ? 'confirm' : 'delivery',
      confirmed: context.confirmed === true,
      deliveryIds: Array.isArray(context.deliveryIds) ? context.deliveryIds : [],
      commandIds: Array.isArray(context.commandIds) ? context.commandIds : [],
      transcript: snapshot.transcript,
      composer: snapshot.composer || null,
      composerText: snapshot.composerText || '',
      url: snapshot.url || '',
      title: snapshot.title || ''
    }
  });

  return {
    ok: true,
    captured: true,
    workspaceId,
    fileRef: stored?.fileRef || null,
    hash: stored?.hash || null,
    chars: Number(stored?.chars || 0)
  };
}

async function createWorkspace(name = '', runnerMode = 'container') {
  const projectName = String(name || '').trim();
  const mode = String(runnerMode || 'container').trim().toLowerCase();
  if (!projectName) throw new Error('Project name is required.');
  if (!['container', 'webcontainer'].includes(mode)) throw new Error(`Unsupported project runtime: ${mode || '(missing)'}.`);

  const created = await api('/api/workspaces', {
    method: 'POST',
    body: {
      name: projectName,
      runner: { mode }
    }
  });
  if (!created.workspace?.id) throw new Error('Gate created a project without a workspace id.');
  return { ...(await projectState()), created: created.workspace };
}

async function openProjectSession(url = '') {
  let target;
  try {
    target = new URL(String(url || '').trim());
  } catch {
    throw new Error('Session URL is invalid.');
  }
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Session URL must use HTTP or HTTPS.');

  const tab = await chrome.tabs.create({ url: target.href, active: true });
  return {
    ok: true,
    url: target.href,
    tabId: tab?.id || null
  };
}

async function ensureWebContainerOffscreenHost() {
  if (!chrome.offscreen?.createDocument) {
    throw new Error('Chrome offscreen documents are unavailable.');
  }
  if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return true;

  try {
    await chrome.offscreen.createDocument({
      url: WEBCONTAINER_OFFSCREEN_URL,
      reasons: ['WORKERS', 'IFRAME_SCRIPTING'],
      justification: 'Host the Gate-origin WebContainer execution iframe.'
    });
  } catch (error) {
    if (!/single offscreen document|already exists/i.test(String(error?.message || ''))) throw error;
  }
  return true;
}

async function claimWebContainerRuntime(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('WebContainer bridge requires an active provider session.');

  const clientId = await getControllerId();
  const claimed = await api('/api/v2/runtime/bridge/claim', {
    method: 'POST',
    body: { ...identity, clientId }
  });
  if (claimed?.target !== 'webcontainer' || (!claimed?.command && !claimed?.operation)) return claimed;

  await ensureWebContainerOffscreenHost();
  const config = await settings();
  const response = await transport.runtimeMessage({
    type: WEBCONTAINER_FRAME_COMMAND,
    serverUrl: config.serverUrl,
    session: identity,
    command: {
      workspaceId: claimed.workspaceId,
      generation: claimed.command?.generation || 0,
      commandId: claimed.command?.id || null,
      action: claimed.command?.action || null,
      runtimeConfig: claimed.runtimeConfig,
      sourceRevision: claimed.sourceRevision,
      sources: claimed.sources,
      operation: claimed.operation || null
    }
  });
  if (!response?.ok) throw new Error(response?.error || 'WebContainer offscreen controller rejected the command.');
  return { ...claimed, bridge: response };
}

async function reportWebContainerRuntime(session = {}, event = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('WebContainer report requires provider session identity.');
  const clientId = await getControllerId();

  if (event.operationOutput && typeof event.operationOutput === 'object') {
    const output = event.operationOutput;
    return api('/api/v2/runtime/bridge/output', {
      method: 'POST',
      body: {
        ...identity,
        clientId,
        operationId: event.operationId,
        executionId: output.executionId,
        reset: output.reset === true,
        stream: output.stream,
        offset: output.offset,
        contentBase64: output.contentBase64
      }
    });
  }

  return api('/api/v2/runtime/bridge/report', {
    method: 'POST',
    body: {
      ...identity,
      clientId,
      generation: event.generation,
      commandId: event.commandId,
      state: event.state,
      previewUrl: event.previewUrl,
      logs: event.logs,
      error: event.error,
      operationId: event.operationId,
      operationStatus: event.operationStatus,
      operationOk: event.operationOk,
      operationResult: event.operationResult,
      operationError: event.operationError,
      operationCode: event.operationCode
    }
  });
}

async function refreshPreviewTabsOnReady(event = {}) {
  const workspaceId = String(event.workspaceId || '').trim();
  const state = String(event.state || '').trim().toLowerCase();
  if (!workspaceId || !state) return;
  const previous = webContainerLastLifecycle.get(workspaceId);
  webContainerLastLifecycle.set(workspaceId, state);
  // Point open preview tabs at the fresh URL only on a real non-ready -> ready
  // transition: ready heartbeats repeat every 15s and must not disturb a
  // working preview. Each container restart mints a NEW previewUrl (subdomain
  // and port change), so a stale tab must be navigated to the new URL — a plain
  // reload of its old URL hits a dead container and shows "no server".
  if (state !== 'ready' || !previous || previous === 'ready') return;
  const previewUrl = String(event.previewUrl || '').trim();
  if (!previewUrl) return;

  const serverUrl = (await settings()).serverUrl;
  const openTabs = await chrome.tabs.query({ url: `${webContainerPreviewBaseUrl(serverUrl)}*` }).catch(() => []);
  const nextUrl = webContainerPreviewPageUrl(previewUrl, workspaceId, serverUrl);
  for (const tab of openTabs || []) {
    try {
      if (!tab.id) continue;
      const tabUrl = new URL(String(tab.url || ''));
      if (tabUrl.searchParams.get('workspaceId') !== workspaceId) continue;
      if (tabUrl.searchParams.get('url') === previewUrl) await chrome.tabs.reload(tab.id);
      else await chrome.tabs.update(tab.id, { url: nextUrl });
    } catch {}
  }
}

function webContainerRecoveryKey(session = {}) {
  const identity = sessionIdentity(session);
  return identity ? `${identity.providerId}:${identity.sessionKey}` : '';
}

async function recoverWebContainerRuntime(session = {}, event = {}) {
  const identity = sessionIdentity(session);
  const key = webContainerRecoveryKey(identity);
  const error = String(event?.error || event?.operationError || '');
  if (!identity || !key || !WEBCONTAINER_RECOVERY_PATTERN.test(error)) return false;

  const lastAttemptAt = Number(webContainerInstanceRecoveryAt.get(key) || 0);
  if (Date.now() - lastAttemptAt < WEBCONTAINER_INSTANCE_RECOVERY_COOLDOWN_MS) return false;
  webContainerInstanceRecoveryAt.set(key, Date.now());

  if (chrome.offscreen?.closeDocument) {
    const exists = chrome.offscreen.hasDocument
      ? await chrome.offscreen.hasDocument().catch(() => true)
      : true;
    if (exists) await chrome.offscreen.closeDocument().catch(() => {});
  }

  await new Promise((resolve) => setTimeout(resolve, 250));
  const restarted = await api('/api/v2/runtime', {
    method: 'POST',
    body: { ...identity, action: 'restart' }
  });
  await claimWebContainerRuntime(identity);
  return restarted?.runtime || true;
}

async function webContainerBridgeTick(reason = 'manual') {
  const tabs = await openDriverTabs();
  if (!tabs.length) return { ok: true, skipped: true, reason: 'no-open-provider-sessions', results: [] };

  const results = await Promise.all(tabs.map(async (tab) => {
    const session = providerSessionFromTab(tab);
    if (!session) return { ok: true, skipped: true, reason: 'session-missing', tabId: tab.id || null };

    try {
      const controller = await heartbeatController(session, tab.id);
      if (controller?.active !== true) {
        return {
          ok: true,
          skipped: true,
          passive: true,
          reason: 'passive-controller',
          tabId: tab.id || null,
          session
        };
      }
      return {
        ok: true,
        tabId: tab.id || null,
        session,
        result: await claimWebContainerRuntime(session)
      };
    } catch (error) {
      return runtimeError(error.message, {
        reason,
        tabId: tab.id || null,
        session,
        code: error.code || null,
        status: error.status || null
      });
    }
  }));

  return {
    ok: results.every((item) => item?.ok !== false),
    reason,
    sessionCount: results.length,
    results
  };
}

function scheduleWebContainerBridge() {
  if (!chrome.alarms?.create) return;
  try {
    const result = chrome.alarms.create(WEBCONTAINER_BRIDGE_ALARM, { periodInMinutes: 0.5 });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {}
}

async function runtimeState(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Runtime state requires an active provider session.');
  const query = new URLSearchParams(identity);
  const result = await api(`/api/v2/runtime?${query.toString()}`);
  if (result?.runtime?.target === 'webcontainer') await claimWebContainerRuntime(identity);
  return result;
}

async function runtimeAction(session = {}, action = 'status') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Runtime actions require an active provider session.');
  const normalizedAction = String(action || 'status').trim().toLowerCase() || 'status';
  const result = await api('/api/v2/runtime', {
    method: 'POST',
    body: {
      ...identity,
      action: normalizedAction
    }
  });
  if (result?.runtime?.target === 'webcontainer') await claimWebContainerRuntime(identity);
  return result;
}

async function reloadJobsState(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Reload jobs require an active provider session.');
  const query = new URLSearchParams(identity);
  return api(`/api/v2/reload-jobs?${query.toString()}`);
}

async function mutateReloadJob(session = {}, mutation = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Reload jobs require an active provider session.');
  return api('/api/v2/reload-jobs', {
    method: 'POST',
    body: { ...identity, ...(mutation || {}) }
  });
}

let reloadJobsTickPromise = null;

async function reloadJobsTick(reason = 'manual') {
  if (reloadJobsTickPromise) return reloadJobsTickPromise;

  reloadJobsTickPromise = (async () => {
    const tabs = await openDriverTabs();
    const clientId = await getControllerId();
    const results = await Promise.all(tabs.map(async (tab) => {
      const session = providerSessionFromTab(tab);
      if (!session) return { ok: true, claimed: false, tabId: tab.id || null };

      let claimed;
      try {
        claimed = await mutateReloadJob(session, { action: 'claim', clientId });
      } catch (error) {
        return runtimeError(error.message, {
          reason,
          tabId: tab.id || null,
          session,
          code: error.code || null,
          status: error.status || null
        });
      }

      if (claimed?.claimed !== true || !claimed.job?.id) {
        return { ok: true, claimed: false, tabId: tab.id || null, session };
      }

      const job = claimed.job;
      try {
        await chrome.tabs.reload(tab.id);
        const reported = await mutateReloadJob(session, {
          action: 'report',
          jobId: job.id,
          clientId,
          claimToken: job.claimToken,
          ok: true,
          result: { reloaded: true, tabId: tab.id || null, reason }
        });
        return {
          ok: true,
          claimed: true,
          reloaded: true,
          tabId: tab.id || null,
          session,
          job: reported.job
        };
      } catch (error) {
        const reported = await mutateReloadJob(session, {
          action: 'report',
          jobId: job.id,
          clientId,
          claimToken: job.claimToken,
          ok: false,
          error: {
            code: error.code || 'BROWSER_RELOAD_FAILED',
            message: error.message || String(error)
          }
        }).catch(() => null);
        return runtimeError(error.message, {
          reason,
          tabId: tab.id || null,
          session,
          job: reported?.job || job,
          code: error.code || null,
          status: error.status || null
        });
      }
    }));

    return {
      ok: results.every((item) => item?.ok !== false),
      reason,
      tabCount: tabs.length,
      reloadCount: results.filter((item) => item?.reloaded === true).length,
      results
    };
  })().finally(() => {
    reloadJobsTickPromise = null;
  });

  return reloadJobsTickPromise;
}

async function waitForWebContainerPreview(identity = {}, initialResult = {}) {
  await claimWebContainerRuntime(identity);
  const deadline = Date.now() + WEBCONTAINER_PREVIEW_WAIT_TIMEOUT_MS;
  let lastRuntime = initialResult?.runtime || null;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WEBCONTAINER_PREVIEW_POLL_INTERVAL_MS));
    const query = new URLSearchParams(identity);
    const status = await api(`/api/v2/runtime?${query.toString()}`);
    const runtime = status?.runtime || null;
    lastRuntime = runtime || lastRuntime;

    if (runtime?.state === 'failed') {
      const failure = typeof runtime.error === 'string'
        ? runtime.error
        : runtime.error?.message;
      throw new Error(failure || 'WebContainer preview failed to start.');
    }

    if (runtime?.preview?.ready === true && String(runtime.preview.url || '').trim()) {
      return {
        ...initialResult,
        ...status,
        runtime,
        preview: {
          ...runtime.preview,
          pending: false
        }
      };
    }
  }

  const error = new Error('WebContainer preview did not become ready within 45 seconds.');
  error.code = 'WEBCONTAINER_PREVIEW_TIMEOUT';
  error.details = {
    state: lastRuntime?.state || null,
    generation: lastRuntime?.generation || null
  };
  throw error;
}

function webContainerPreviewBaseUrl(serverUrl = '') {
  // The wrapper MUST be served from Gate (127.0.0.1), not a chrome-extension
  // page: only a top-level 127.0.0.1 tab shares the (127.0.0.1, webcontainer-api.io)
  // storage partition where the offscreen-booted container registered its
  // preview service worker. A chrome-extension wrapper is a different partition
  // and its iframe can never reach that SW — it just shows "no server".
  return `${String(serverUrl || '').replace(/\/$/, '')}/webcontainer-preview`;
}

function webContainerPreviewPageUrl(previewUrl = '', workspaceId = '', serverUrl = '') {
  const params = new URLSearchParams({ url: String(previewUrl || '') });
  const workspace = String(workspaceId || '').trim();
  if (workspace) params.set('workspaceId', workspace);
  return `${webContainerPreviewBaseUrl(serverUrl)}?${params.toString()}`;
}

async function openWebContainerPreviewTab(previewUrl = '', workspaceId = '', serverUrl = '') {
  const targetUrl = webContainerPreviewPageUrl(previewUrl, workspaceId, serverUrl);
  const workspace = String(workspaceId || '').trim();
  const openTabs = await chrome.tabs.query({ url: `${webContainerPreviewBaseUrl(serverUrl)}*` }).catch(() => []);
  const existing = (openTabs || []).find((tab) => {
    try {
      return String(new URL(String(tab.url || '')).searchParams.get('workspaceId') || '').trim() === workspace;
    } catch {
      return false;
    }
  });
  if (!existing?.id) return chrome.tabs.create({ url: targetUrl, active: true });
  const tab = await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
  if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return tab;
}

async function openRuntimePreview(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Runtime preview requires an active provider session.');
  let result = await api('/api/v2/runtime/preview', {
    method: 'POST',
    body: identity
  });

  if (result?.runtime?.target === 'webcontainer' && result?.preview?.ready !== true) {
    result = await waitForWebContainerPreview(identity, result);
  }

  const config = await settings();
  const directUrl = String(result?.preview?.url || '').trim();
  const shareUrl = String(result?.preview?.shareUrl || '').trim();
  const previewPath = String(result?.preview?.path || '').trim();
  const previewUrl = directUrl || shareUrl || (previewPath ? new URL(previewPath, config.serverUrl).toString() : '');
  if (!previewUrl) throw new Error('Gate did not return a ready runtime preview URL.');
  const tab = result?.runtime?.target === 'webcontainer'
    ? await openWebContainerPreviewTab(previewUrl, result?.workspaceId || '', config.serverUrl)
    : await chrome.tabs.create({ url: previewUrl, active: true });
  return {
    ...result,
    preview: {
      ...result.preview,
      url: previewUrl,
      tabId: tab?.id || null
    }
  };
}

function sameSession(left = {}, right = {}) {
  const leftIdentity = sessionIdentity(left);
  const rightIdentity = sessionIdentity(right);
  return Boolean(
    leftIdentity &&
    rightIdentity &&
    leftIdentity.providerId === rightIdentity.providerId &&
    leftIdentity.sessionKey === rightIdentity.sessionKey
  );
}

async function attachActivityFiles(expectedSession = {}, files = [], options = {}) {
  const identity = sessionIdentity(expectedSession);
  const attachments = (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file === 'object' && !Array.isArray(file))
    .map((file) => {
      const contentBase64 = String(file.contentBase64 || '').trim();
      const hasContent = Object.prototype.hasOwnProperty.call(file, 'content') ||
        Object.prototype.hasOwnProperty.call(file, 'text');
      return {
        fileName: String(file.fileName || file.name || 'attachment.bin').trim() || 'attachment.bin',
        mimeType: String(file.mimeType || file.type || 'application/octet-stream').trim() || 'application/octet-stream',
        ...(contentBase64
          ? { contentBase64, encoding: 'base64' }
          : hasContent
            ? { content: String(file.content ?? file.text ?? '') }
            : {})
      };
    })
    .filter((file) => file.contentBase64 || Object.prototype.hasOwnProperty.call(file, 'content'));
  if (!identity || identity.providerId === 'manual') {
    throw new Error('Activity files require an active provider conversation.');
  }
  if (!attachments.length) throw new Error('Select at least one Activity file.');

  const state = await activeProviderState(options.windowId);
  if (!state?.ok) throw new Error(state?.error || 'No active provider session.');
  if (!sameSession(state.session, identity)) {
    throw new Error('The active chat changed before files were attached.');
  }
  if (state.controller?.active !== true) {
    throw new Error('This provider tab is passive; open the active controller tab.');
  }

  await ensureContentScript(state.tab.id);
  const result = await sendTabMessage(state.tab.id, {
    type: 'ITERA_NEXT_ATTACH_FILES',
    expectedSession: identity,
    files: attachments
  });
  if (!result?.ok) throw new Error(result?.error || 'Activity files were not attached.');
  return { ...result, session: identity };
}

function emptyAutoLoopState(session = {}) {
  return {
    ok: true,
    enabled: false,
    running: false,
    reason: null,
    session: sessionIdentity(session),
    controller: null,
    blockCount: 0,
    ingested: 0,
    duplicateCount: 0,
    processedCount: 0,
    failedCount: 0,
    delivered: false,
    passive: false,
    paused: true,
    error: null,
    updatedAt: null
  };
}

function autoLoopStateForSession(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) return { ...autoSweepState };
  const key = activityStreamKey(identity);
  return { ...(autoLoopStates.get(key) || emptyAutoLoopState(identity)), session: identity };
}

async function sessionAutoState(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) return autoLoopStateForSession({});
  const binding = await resolveSessionBinding(identity);
  const state = autoLoopStateForSession(identity);
  if (!binding?.workspaceId) {
    return {
      ...state,
      ok: true,
      enabled: false,
      running: false,
      paused: true,
      reason: 'session-unbound',
      session: identity,
      binding: null,
      updatedAt: state.updatedAt
    };
  }

  const enabled = binding.auto !== false;
  return {
    ...state,
    ok: true,
    enabled,
    running: enabled && state.running === true,
    paused: !enabled || state.paused === true,
    reason: state.reason || (enabled ? null : 'settings'),
    session: identity,
    binding,
    updatedAt: binding.updatedAt || state.updatedAt
  };
}

async function setSessionAuto(session = {}, enabled = true) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot save Auto without provider session identity.');
  const binding = await resolveSessionBinding(identity);
  if (!binding?.workspaceId) throw new Error('Bind this chat to a project before changing Auto.');
  invalidateSessionBindingCache(identity);
  const result = await api('/api/session-bindings/set-auto', {
    method: 'POST',
    body: {
      ...identity,
      auto: enabled === true
    }
  });
  const bindingAfterSave = setSessionBindingCache(identity, result.binding || null);
  const active = bindingAfterSave?.auto !== false;
  setAutoLoopState({
    ok: true,
    enabled: active,
    running: false,
    reason: 'settings',
    session: identity,
    blockCount: 0,
    ingested: 0,
    duplicateCount: 0,
    processedCount: 0,
    failedCount: 0,
    delivered: false,
    passive: false,
    paused: !active,
    error: null
  });
  if (active) setTimeout(() => autoTick('settings').catch(() => {}), 0);
  return { ok: true, binding: bindingAfterSave, enabled: active };
}

async function ingestRawCommand(rawText, session = {}, source = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot ingest without provider session identity.');
  const text = String(rawText || '').trim();
  const direct = ['manual-import', 'sidepanel-command'].includes(source.type);
  return api('/api/v2/commands/ingest', {
    method: 'POST',
    body: {
      ...identity,
      rawText: text,
      source: {
        type: direct ? source.type : 'assistant-code-block',
        role: String(source.role || 'assistant').trim() || 'assistant',
        messageId: String(source.messageId || `${direct ? 'direct' : 'message'}:${Date.now().toString(36)}`).trim(),
        ...(direct ? {} : {
          messageIndex: Number(source.messageIndex),
          codeIndex: Number(source.codeIndex),
          blockIndex: Number(source.blockIndex),
          offset: Number(source.offset),
          codeTextLength: Number(source.codeTextLength),
          tabId: Number(source.tabId || 0) || null,
          pageInstanceId: String(source.pageInstanceId || '').trim() || null
        }),
        providerId: identity.providerId,
        sessionKey: identity.sessionKey,
        marker: source.marker || null,
        textLength: text.length,
        detectedReason: source.detectedReason || (direct ? source.type : null),
        detectedBy: direct ? 'sidepanel-core' : 'extension-next',
        detectedAt: nowIso()
      }
    }
  });
}

async function importCommandEnvelope(rawText = '', session = {}, sourceType = 'sidepanel-command') {
  const identity = sessionIdentity(session);
  const text = String(rawText || '').trim();
  if (!identity) throw new Error('Command import requires an active project session.');
  if (!text) throw new Error('Paste one complete Itera protocol block first.');
  const result = await ingestRawCommand(text, identity, {
    type: sourceType,
    role: 'assistant',
    messageId: `${sourceType}:${Date.now().toString(36)}:${Math.random().toString(16).slice(2, 8)}`
  });
  if (!activityStreamConnected(identity)) await connectActivityStream(identity).catch(() => null);
  return result;
}

async function importManualResponse(rawText = '', session = {}) {
  return importCommandEnvelope(rawText, session, 'manual-import');
}

async function ingestCommandBlocks(blocks = [], session = {}, sourceForBlock = () => ({})) {
  const results = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    try {
      results.push(await ingestRawCommand(block.rawText, session, sourceForBlock(block)));
    } catch (error) {
      results.push(runtimeError(error.message, {
        code: error.code || null,
        status: error.status || null,
        ingestFailed: true,
        marker: String(block?.marker || '').trim() || null,
        messageId: String(block?.messageId || '').trim() || null,
        codeIndex: Number.isInteger(Number(block?.codeIndex)) ? Number(block.codeIndex) : null
      }));
    }
  }
  return results;
}

async function projectSkills(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Project skills require an active provider session.');

  const query = new URLSearchParams(identity);
  const result = await api(`/api/v2/skills?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    total: Number(result.total || 0),
    items: Array.isArray(result.items) ? result.items : []
  };
}

async function projectGuidance(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Project guidance requires an active provider session.');

  const query = new URLSearchParams(identity);
  const result = await api(`/api/v2/guidance?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    agents: result.agents && typeof result.agents === 'object'
      ? result.agents
      : { path: 'AGENTS.md', exists: false, content: '', hash: null, bytes: 0 },
    skills: Array.isArray(result.skills) ? result.skills : []
  };
}

async function mutateProjectGuidance(session = {}, mutation = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Project guidance mutations require an active provider session.');
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
    throw new Error('Project guidance mutation payload is invalid.');
  }

  return api('/api/v2/guidance', {
    method: 'POST',
    body: {
      ...identity,
      ...mutation
    }
  });
}

async function taskRecords(session = {}) {
  const providerId = String(session.providerId || session.provider || '').trim();
  const sessionKey = String(session.sessionKey || session.key || '').trim();
  if (!providerId || !sessionKey) {
    throw new Error('Task records require an active provider session.');
  }

  const query = new URLSearchParams({
    kind: 'task',
    providerId,
    sessionKey
  });
  const result = await api(`/api/records?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    taskQueueId: String(result.taskQueueId || 'main').trim() || 'main',
    queues: Array.isArray(result.queues) ? result.queues : [],
    total: Number(result.total || 0),
    items: Array.isArray(result.items) ? result.items : [],
    allItems: Array.isArray(result.allItems) ? result.allItems : []
  };
}

async function createTaskQueue(session = {}, name = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task queue creation requires an active provider session.');
  const queueName = String(name || '').trim();
  if (!queueName) throw new Error('Task queue name is required.');

  return api('/api/v2/task-queues', {
    method: 'POST',
    body: { ...identity, name: queueName }
  });
}

async function renameTaskQueue(session = {}, taskQueueId = '', name = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task queue rename requires an active provider session.');
  const queueId = String(taskQueueId || '').trim();
  if (!queueId) throw new Error('Task queue id is required.');
  const queueName = String(name || '').trim();
  if (!queueName) throw new Error('Task queue name is required.');

  return api('/api/v2/task-queues', {
    method: 'PATCH',
    body: { ...identity, taskQueueId: queueId, name: queueName }
  });
}

async function deleteTaskQueue(session = {}, taskQueueId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task queue deletion requires an active provider session.');
  const queueId = String(taskQueueId || '').trim();
  if (!queueId) throw new Error('Task queue id is required.');

  return api('/api/v2/task-queues', {
    method: 'DELETE',
    body: { ...identity, taskQueueId: queueId }
  });
}

async function setSessionTaskQueue(session = {}, taskQueueId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task queue assignment requires an active provider session.');
  const queueId = String(taskQueueId || '').trim();
  if (!queueId) throw new Error('Task queue id is required.');

  invalidateSessionBindingCache(identity);
  const assigned = await api('/api/session-bindings/set-task-queue', {
    method: 'POST',
    body: { ...identity, taskQueueId: queueId }
  });
  const binding = setSessionBindingCache(identity, assigned.binding || null);
  return {
    ...(await taskRecords(identity)),
    binding
  };
}

async function moveTaskToQueue(session = {}, taskId = '', taskQueueId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task queue moves require an active provider session.');
  const id = String(taskId || '').trim();
  const queueId = String(taskQueueId || '').trim();
  if (!id || !queueId) throw new Error('Task and target queue are required.');

  return api('/api/v2/task-queues/move-task', {
    method: 'POST',
    body: { ...identity, taskId: id, taskQueueId: queueId }
  });
}

async function mutateTasks(session = {}, ops = [], taskQueueId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task mutations require an active provider session.');

  const operations = (Array.isArray(ops) ? ops : [])
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  if (!operations.length) throw new Error('Task mutation requires at least one operation.');

  const queueId = String(taskQueueId || '').trim();
  return api('/api/v2/tasks', {
    method: 'POST',
    body: {
      ...identity,
      ...(queueId ? { taskQueueId: queueId } : {}),
      ops: operations
    }
  });
}

async function taskAttachment(session = {}, taskId = '', serverFile = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Task attachment reads require an active provider session.');

  const id = String(taskId || '').trim();
  const file = String(serverFile || '').trim();
  if (!id || !file) throw new Error('Task attachment identity is missing.');

  return api('/api/v2/tasks/attachment', {
    method: 'POST',
    body: {
      ...identity,
      taskId: id,
      serverFile: file
    }
  });
}

async function artifactRecords(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Artifacts require an active provider session.');

  const query = new URLSearchParams(identity);
  const result = await api(`/api/v2/artifacts?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    total: Number(result.total || 0),
    items: Array.isArray(result.items) ? result.items : []
  };
}

async function mutateArtifacts(session = {}, mutation = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Artifact mutations require an active provider session.');
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
    throw new Error('Artifact mutation payload is invalid.');
  }

  return api('/api/v2/artifacts', {
    method: 'POST',
    body: {
      ...identity,
      ...mutation
    }
  });
}

async function artifactFile(session = {}, artifactId = '', serverFile = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Artifact reads require an active provider session.');

  const id = String(artifactId || '').trim();
  const file = String(serverFile || '').trim();
  if (!id || !file) throw new Error('Artifact file identity is missing.');

  return api('/api/v2/artifacts/file', {
    method: 'POST',
    body: {
      ...identity,
      artifactId: id,
      serverFile: file
    }
  });
}

async function ideaRecords(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Ideas require an active provider session.');

  const query = new URLSearchParams({
    kind: 'idea',
    ...identity
  });
  const result = await api(`/api/records?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    total: Number(result.total || 0),
    items: Array.isArray(result.items) ? result.items : []
  };
}

async function mutateIdeas(session = {}, ops = []) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Idea mutations require an active provider session.');

  const operations = (Array.isArray(ops) ? ops : [])
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  if (!operations.length) throw new Error('Idea mutation requires at least one operation.');

  return api('/api/v2/ideas', {
    method: 'POST',
    body: {
      ...identity,
      ops: operations
    }
  });
}

async function threadRecords(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Threads require an active provider session.');

  const query = new URLSearchParams(identity);
  const result = await api(`/api/v2/threads?${query.toString()}`);
  return {
    ok: true,
    workspaceId: result.workspaceId || null,
    total: Number(result.total || 0),
    unreadCount: Number(result.unreadCount || 0),
    items: Array.isArray(result.items) ? result.items : []
  };
}

async function threadRecord(session = {}, threadId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Thread reads require an active provider session.');
  const id = String(threadId || '').trim();
  if (!id) throw new Error('threadId is required.');

  const query = new URLSearchParams(identity);
  return api(`/api/v2/threads/${encodeURIComponent(id)}?${query.toString()}`);
}

async function mutateThread(session = {}, mutation = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Thread mutations require an active provider session.');
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
    throw new Error('Thread mutation payload is invalid.');
  }

  const result = await api('/api/v2/threads', {
    method: 'POST',
    body: {
      ...identity,
      ...mutation
    }
  });

  if (result?.activity) {
    rememberActivityRecord(result.activity, {
      workspaceId: result.workspaceId || null,
      session: identity
    });
  }
  setTimeout(() => autoTick('thread-message-enqueued').catch(() => {}), 0);
  return result;
}

async function cancelThreadMessage(session = {}, messageId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Thread cancellation requires an active provider session.');
  const id = String(messageId || '').trim();
  if (!id) throw new Error('messageId is required.');

  return api(`/api/v2/threads/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: identity
  });
}

async function markThreadReplyRead(session = {}, replyMessageId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Thread read state requires an active provider session.');
  const id = String(replyMessageId || '').trim();
  if (!id) throw new Error('replyMessageId is required.');

  return api(`/api/v2/threads/${encodeURIComponent(id)}/read`, {
    method: 'POST',
    body: identity
  });
}

async function threadAttachment(session = {}, messageId = '', serverFile = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Thread attachment reads require an active provider session.');
  const id = String(messageId || '').trim();
  const file = String(serverFile || '').trim();
  if (!id || !file) throw new Error('Thread attachment identity is missing.');

  return api('/api/v2/threads/attachment', {
    method: 'POST',
    body: {
      ...identity,
      messageId: id,
      serverFile: file
    }
  });
}

async function pendingDeliveries(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot fetch pending deliveries without provider session identity.');
  return api('/api/v2/deliveries/pending', {
    method: 'POST',
    body: identity
  });
}

async function claimDelivery(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot claim a delivery without provider session identity.');
  return api('/api/v2/deliveries/claim', {
    method: 'POST',
    body: {
      ...identity,
      claimedBy: await getControllerId(),
      leaseMs: DELIVERY_LEASE_MS
    }
  });
}

async function updateDelivery(deliveryId, session = {}, patch = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot update delivery without provider session identity.');
  const id = encodeURIComponent(String(deliveryId || '').trim());
  if (!id) throw new Error('deliveryId is required.');
  return api(`/api/v2/deliveries/${id}`, {
    method: 'POST',
    body: {
      ...identity,
      ...patch
    }
  });
}

async function inspectActivity(session = {}, target = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot inspect Activity without provider session identity.');

  const query = new URLSearchParams(identity);
  const activityId = String(target.activityId || '').trim();
  const deliveryId = String(target.deliveryId || '').trim();
  const commandId = String(target.commandId || '').trim();

  if (activityId) query.set('activityId', activityId);
  else if (deliveryId) query.set('deliveryId', deliveryId);
  else if (commandId) query.set('commandId', commandId);
  else throw new Error('Activity inspect requires activityId, deliveryId, or commandId.');

  if (target.hydrateFiles === true) query.set('hydrateFiles', '1');
  return api(`/api/v2/inspect?${query.toString()}`);
}

async function sendActivityAgain(session = {}, deliveryId = '') {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot send Activity again without provider session identity.');

  const id = String(deliveryId || '').trim();
  if (!id) throw new Error('Send again requires a deliveryId.');

  const result = await api(`/api/v2/deliveries/${encodeURIComponent(id)}/resend`, {
    method: 'POST',
    body: {
      ...identity,
      reason: 'manual-send-again'
    }
  });

  setTimeout(() => autoTick('manual-send-again').catch(() => {}), 0);
  return result;
}


function activityStreamUrl(config = {}, identity = {}) {
  const httpUrl = new URL(`${config.serverUrl}/api/v2/activity/stream`);
  httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  httpUrl.searchParams.set('providerId', identity.providerId);
  httpUrl.searchParams.set('sessionKey', identity.sessionKey);
  if (config.apiToken) httpUrl.searchParams.set('token', config.apiToken);
  return httpUrl.href;
}

function activityRecordKey(activity = {}) {
  return String(activity.id || activity.activityId || '').trim();
}

function activityRecordTime(activity = {}) {
  const numeric = Number(activity.updatedAtMs || activity.createdAtMs || 0) || 0;
  if (numeric) return numeric;
  return Date.parse(String(
    activity.updatedAt ||
    activity.completedAt ||
    activity.finishedAt ||
    activity.createdAt ||
    activity.ingestedAt ||
    ''
  )) || 0;
}

function mergeActivityRecords(existing = [], incoming = [], options = {}) {
  const records = new Map();

  if (options.replace !== true) {
    for (const record of Array.isArray(existing) ? existing : []) {
      const key = activityRecordKey(record);
      if (key) records.set(key, record);
    }
  }

  for (const record of Array.isArray(incoming) ? incoming : []) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const key = activityRecordKey(record);
    if (!key) continue;
    const current = records.get(key);
    if (!current || activityRecordTime(record) >= activityRecordTime(current)) {
      records.set(key, record);
    }
  }

  return [...records.values()].sort((left, right) => {
    const timeDifference = activityRecordTime(right) - activityRecordTime(left);
    if (timeDifference) return timeDifference;
    return activityRecordKey(right).localeCompare(activityRecordKey(left));
  });
}

async function loadActivityPage(session = {}, cursor = null, limit = 40) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot load Activity without provider session identity.');

  const query = new URLSearchParams({
    ...identity,
    limit: String(Math.max(1, Math.min(Number(limit || 40) || 40, 100)))
  });
  if (cursor) query.set('cursor', String(cursor));

  return api(`/api/v2/activity?${query.toString()}`);
}

function emptyActivityStreamState(identity = null) {
  return {
    ok: true,
    status: 'idle',
    connected: false,
    workspaceId: null,
    session: identity ? { ...identity } : null,
    activityRecords: [],
    activityRecordCount: 0,
    pageLimit: 40,
    hasMore: false,
    nextCursor: null,
    loadingMore: false,
    lastEventId: 0,
    lastMessage: null,
    error: null,
    updatedAt: null
  };
}

function activityStreamKey(session = {}) {
  const identity = sessionIdentity(session);
  return identity ? `${identity.providerId}:${identity.sessionKey}` : '';
}

function activityStreamForSession(session = {}, options = {}) {
  const identity = sessionIdentity(session);
  if (!identity) return null;
  const key = activityStreamKey(identity);
  let stream = activityStreams.get(key) || null;
  if (!stream && options.create !== false) {
    stream = {
      key,
      identity,
      socket: null,
      url: null,
      reconnectTimer: null,
      handshakeTimer: null,
      reconnectAttempt: 0,
      state: emptyActivityStreamState(identity)
    };
    activityStreams.set(key, stream);
  }
  return stream;
}

function activityStreamSnapshot(session = {}) {
  const stream = activityStreamForSession(session, { create: false });
  return stream ? { ...stream.state } : emptyActivityStreamState(sessionIdentity(session));
}

function activityStreamConnected(session = {}) {
  const stream = activityStreamForSession(session, { create: false });
  return Boolean(
    stream?.socket &&
    stream.state.connected === true &&
    (stream.socket.readyState === WebSocket.CONNECTING || stream.socket.readyState === WebSocket.OPEN)
  );
}

async function loadMoreActivity(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot load more Activity without provider session identity.');
  const stream = activityStreamForSession(identity);
  if (stream.state.loadingMore) return activityStreamSnapshot(identity);
  if (stream.state.hasMore !== true || !stream.state.nextCursor) {
    return activityStreamSnapshot(identity);
  }

  const cursor = stream.state.nextCursor;
  stream.state = {
    ...stream.state,
    loadingMore: true,
    error: null,
    updatedAt: nowIso()
  };

  try {
    const page = await loadActivityPage(identity, cursor, stream.state.pageLimit || 40);
    stream.state = {
      ...stream.state,
      ok: true,
      workspaceId: page.workspaceId || stream.state.workspaceId || null,
      session: identity,
      activityRecords: mergeActivityRecords(
        stream.state.activityRecords,
        page.activityRecords
      ),
      activityRecordCount: Number(page.activityRecordCount || stream.state.activityRecordCount || 0),
      pageLimit: Number(page.limit || stream.state.pageLimit || 40),
      hasMore: page.hasMore === true,
      nextCursor: page.nextCursor || null,
      loadingMore: false,
      error: null,
      updatedAt: nowIso()
    };
    return activityStreamSnapshot(identity);
  } catch (error) {
    stream.state = {
      ...stream.state,
      ok: false,
      loadingMore: false,
      error: error.message,
      updatedAt: nowIso()
    };
    throw error;
  }
}

function rememberActivityRecord(activity = {}, options = {}) {
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return null;

  const activityId = String(activity.id || activity.activityId || '').trim();
  if (!activityId) return null;
  const stream = activityStreamForSession(options.session || activity);
  if (!stream) return null;

  const records = Array.isArray(stream.state.activityRecords)
    ? stream.state.activityRecords
    : [];
  const inserted = !records.some((record) => activityRecordKey(record) === activityId);
  const mergedRecords = mergeActivityRecords(records, [activity]);
  const previousCount = Number(stream.state.activityRecordCount || 0) || 0;
  stream.state = {
    ...stream.state,
    ok: true,
    workspaceId: options.workspaceId || activity.workspaceId || stream.state.workspaceId || null,
    activityRecords: mergedRecords,
    activityRecordCount: inserted
      ? Math.max(mergedRecords.length, previousCount + 1)
      : Math.max(mergedRecords.length, previousCount),
    updatedAt: nowIso()
  };

  return activity;
}

function rememberActivityStreamMessage(stream, message = {}) {
  if (!stream) return null;
  const type = String(message.type || 'unknown');
  const next = {
    ...stream.state,
    ok: true,
    status: 'connected',
    connected: true,
    workspaceId: message.workspaceId || stream.state.workspaceId || null,
    lastMessage: message,
    updatedAt: nowIso(),
    error: null
  };
  if (type === 'activity.snapshot') {
    next.activityRecords = mergeActivityRecords([], message.activityRecords, { replace: true });
    next.activityRecordCount = Number(message.activityRecordCount || next.activityRecords.length || 0);
    next.pageLimit = Number(message.limit || next.pageLimit || 40);
    next.hasMore = message.hasMore === true;
    next.nextCursor = message.nextCursor || null;
    next.loadingMore = false;
    next.lastEventId = Number(message.lastEventId || next.lastEventId || 0) || 0;
  } else if (type === 'activity.updated' && message.item) {
    const itemKey = activityRecordKey(message.item);
    const inserted = itemKey && !next.activityRecords.some((record) => activityRecordKey(record) === itemKey);
    next.activityRecords = mergeActivityRecords(next.activityRecords, [message.item]);
    next.activityRecordCount = inserted
      ? Math.max(next.activityRecords.length, Number(next.activityRecordCount || 0) + 1)
      : Math.max(next.activityRecords.length, Number(next.activityRecordCount || 0));
    next.lastEventId = Number(message.event?.id || next.lastEventId || 0) || 0;
  } else if (type === 'activity.removed' && message.activityId) {
    const activityId = String(message.activityId || '').trim();
    const previousLength = next.activityRecords.length;
    next.activityRecords = next.activityRecords
      .filter((record) => activityRecordKey(record) !== activityId);
    if (next.activityRecords.length !== previousLength) {
      next.activityRecordCount = Math.max(
        next.activityRecords.length,
        Number(next.activityRecordCount || 0) - 1
      );
    }
    next.lastEventId = Number(message.event?.id || next.lastEventId || 0) || 0;
  }
  stream.state = next;
  return next;
}

function clearActivityReconnect(stream) {
  if (stream?.reconnectTimer) clearTimeout(stream.reconnectTimer);
  if (stream) stream.reconnectTimer = null;
}

// A socket that never opens and never fails fires neither 'close' nor 'error',
// so the reconnect ladder below never starts. Both the reuse check in
// connectActivityStream and activityStreamConnected() treat CONNECTING as
// healthy, so nothing else retries either: the stream wedges and the panel sits
// on "Waiting for the server snapshot" indefinitely. A suspended service
// worker, a sleeping machine or a dropped network mid-handshake all land here.
// Give every connect a bounded window to produce its first message — Gate sends
// the snapshot about a second after open, so this only fires on a real wedge.
const ACTIVITY_STREAM_HANDSHAKE_TIMEOUT_MS = 15_000;

function clearActivityHandshakeWatchdog(stream) {
  if (stream?.handshakeTimer) clearTimeout(stream.handshakeTimer);
  if (stream) stream.handshakeTimer = null;
}

function armActivityHandshakeWatchdog(stream, socket) {
  clearActivityHandshakeWatchdog(stream);
  stream.handshakeTimer = setTimeout(() => {
    stream.handshakeTimer = null;
    if (stream.socket !== socket || stream.state?.status === 'connected') return;
    // Detach before closing: a wedged socket may never deliver 'close', and if
    // it does, its handler must not race this recovery.
    stream.socket = null;
    stream.url = null;
    try { socket.close(); } catch {}
    stream.state = {
      ...stream.state,
      status: 'closed',
      connected: false,
      error: 'Activity stream did not deliver a snapshot in time.',
      updatedAt: nowIso()
    };
    scheduleActivityReconnect(stream);
  }, ACTIVITY_STREAM_HANDSHAKE_TIMEOUT_MS);
}

function scheduleActivityReconnect(stream) {
  if (!stream?.identity) return;
  clearActivityReconnect(stream);
  clearActivityHandshakeWatchdog(stream);
  stream.reconnectAttempt += 1;
  const delayMs = Math.min(30_000, 1_000 * (2 ** Math.min(stream.reconnectAttempt - 1, 5)));
  stream.state = {
    ...stream.state,
    status: 'reconnecting',
    connected: false,
    reconnectAttempt: stream.reconnectAttempt,
    reconnectAt: new Date(Date.now() + delayMs).toISOString(),
    updatedAt: nowIso()
  };
  stream.reconnectTimer = setTimeout(() => {
    stream.reconnectTimer = null;
    connectActivityStream(stream.identity, { force: true }).catch((error) => {
      stream.state = {
        ...stream.state,
        ok: false,
        status: 'error',
        connected: false,
        error: error.message,
        updatedAt: nowIso()
      };
      scheduleActivityReconnect(stream);
    });
  }, delayMs);
}

// Gate already pushes every activity record change down the session stream, so
// a report becoming claimable is knowable the instant it happens. Until this
// hook existed the extension only found out on its next alarm tick, and
// chrome.alarms cannot be scheduled below 30s — a finished command sat idle for
// up to half a minute before anything tried to deliver it.
const ACTIVITY_STREAM_TICK_DEBOUNCE_MS = 400;
// A sweep already in flight makes autoTick a no-op. Re-arm at a calmer cadence
// so the push is not silently downgraded back to the alarm.
const ACTIVITY_STREAM_TICK_RETRY_MS = 2_000;
let activityStreamTickTimer = null;

function activityStreamMessageIsClaimable(message = {}) {
  if (String(message.type || '') !== 'activity.updated') return false;
  const item = message.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  return String(item.deliveryStatus || '').trim() === 'pending';
}

function scheduleActivityStreamTick(reason = 'activity-stream', delayMs = ACTIVITY_STREAM_TICK_DEBOUNCE_MS) {
  // One command flips several records within milliseconds (execution, then
  // delivery). Collapse the burst into a single sweep.
  if (activityStreamTickTimer) return;
  activityStreamTickTimer = setTimeout(() => {
    activityStreamTickTimer = null;
    autoTick(reason)
      .then((result) => {
        if (result?.skipped === true) scheduleActivityStreamTick(reason, ACTIVITY_STREAM_TICK_RETRY_MS);
      })
      .catch(() => {});
  }, delayMs);
}

// Auto runs headless most of the time. A stream that only opens when the side
// panel asks for it leaves the alarm as the sole delivery trigger, so every
// sweep re-establishes the channel for the sessions it is already driving.
// Fire-and-forget: a failed connect degrades to the alarm and must not hold up
// the sweep.
function ensureActivityStreamsForTabs(tabs = []) {
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    const session = providerSessionFromTab(tab);
    if (!session || activityStreamConnected(session)) continue;
    connectActivityStream(session).catch(() => null);
  }
}

async function connectActivityStream(session = {}, options = {}) {
  const identity = sessionIdentity(session);
  if (!identity) throw new Error('Cannot connect activity stream without provider session identity.');
  const config = await settings();
  if (!config.apiToken) throw new Error('Gate API token is missing. Pair extension-next first.');

  const stream = activityStreamForSession(identity);
  const url = activityStreamUrl(config, identity);
  const reusable = stream.socket
    && stream.url === url
    && (stream.socket.readyState === WebSocket.CONNECTING || stream.socket.readyState === WebSocket.OPEN);
  if (reusable && options.force !== true) {
    return { ok: true, status: stream.state.status, session: identity, reused: true };
  }

  clearActivityReconnect(stream);
  clearActivityHandshakeWatchdog(stream);
  if (stream.socket) {
    const previous = stream.socket;
    stream.socket = null;
    stream.url = null;
    try { previous.close(); } catch {}
  }

  stream.state = {
    ...stream.state,
    ok: true,
    status: 'connecting',
    connected: false,
    session: identity,
    error: null,
    updatedAt: nowIso()
  };

  const socket = transport.websocket(url);
  stream.socket = socket;
  stream.url = url;
  armActivityHandshakeWatchdog(stream, socket);
  socket.addEventListener('open', () => {
    if (stream.socket !== socket) return;
    stream.reconnectAttempt = 0;
    stream.state = {
      ...stream.state,
      status: 'connected',
      connected: true,
      reconnectAttempt: 0,
      reconnectAt: null,
      error: null,
      updatedAt: nowIso()
    };
  });
  socket.addEventListener('message', (event) => {
    if (stream.socket !== socket) return;
    try {
      // Any frame proves the stream is alive, snapshot or not.
      clearActivityHandshakeWatchdog(stream);
      const message = JSON.parse(String(event.data || '{}'));
      rememberActivityStreamMessage(stream, message);
      if (activityStreamMessageIsClaimable(message)) scheduleActivityStreamTick('activity-stream-delivery');
    } catch (error) {
      stream.state = { ...stream.state, ok: false, error: error.message, updatedAt: nowIso() };
    }
  });
  socket.addEventListener('close', () => {
    if (stream.socket !== socket) return;
    stream.socket = null;
    stream.url = null;
    stream.state = { ...stream.state, status: 'closed', connected: false, updatedAt: nowIso() };
    scheduleActivityReconnect(stream);
  });
  socket.addEventListener('error', () => {
    if (stream.socket !== socket) return;
    stream.state = { ...stream.state, ok: false, status: 'error', connected: false, error: 'Activity WebSocket error.', updatedAt: nowIso() };
    scheduleActivityReconnect(stream);
  });

  return { ok: true, status: 'connecting', session: identity };
}

async function activityStateForSession(session = {}) {
  const identity = sessionIdentity(session);
  if (!identity) return { ...emptyActivityStreamState(null), updatedAt: nowIso() };
  await connectActivityStream(identity);
  return activityStreamSnapshot(identity);
}

function markdownFenceForText(value = '') {
  const text = String(value || '');
  const tick = String.fromCharCode(96);
  let longestRun = 0;
  let currentRun = 0;

  for (const character of text) {
    if (character === tick) {
      currentRun += 1;
      longestRun = Math.max(longestRun, currentRun);
    } else {
      currentRun = 0;
    }
  }

  return tick.repeat(Math.max(3, longestRun + 1));
}

function fencedDeliveryText(value = '') {
  const text = String(value || '').trim();
  if (!text) return '';
  const fence = markdownFenceForText(text);
  return [fence, text, fence].join('\n');
}

function deliveryClaimIsDirectMessage(claim = {}) {
  const text = String(claim.delivery?.text || '').trim();
  const sourceType = String(claim.activity?.source?.type || '').trim().toLowerCase();
  const userNoteMarker = ['ITERA', 'USER', 'NOTE', 'V1'].join('_');
  const threadMarker = ['ITERA', 'THREAD', 'MESSAGE', 'V1'].join('_');
  return [
    'sidepanel-user-message',
    'project-system-prompt',
    'thread-message'
  ].includes(sourceType) || text.startsWith(userNoteMarker) || text.startsWith(threadMarker);
}

function deliveryClaimsForNextBatch(claims = []) {
  const items = Array.isArray(claims) ? claims : [];
  const directMessageIndex = items.findIndex(deliveryClaimIsDirectMessage);
  if (directMessageIndex < 0) return { claims: items, deferred: [] };

  return {
    claims: [items[directMessageIndex]],
    deferred: items.filter((_claim, index) => index !== directMessageIndex)
  };
}

function deliveryClaimText(claim = {}) {
  const text = String(claim.delivery?.text || '').trim();
  if (!text) return '';
  return deliveryClaimIsDirectMessage(claim) ? text : fencedDeliveryText(text);
}

function deliveryBatchText(claims = []) {
  const items = Array.isArray(claims) ? claims : [];
  const body = items.map(deliveryClaimText).filter(Boolean).join('\n\n');
  const reminder = items
    .map((claim) => String(claim?.projectReminder || '').trim())
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)[0] || '';
  return [body, reminder].filter(Boolean).join('\n\n');
}

async function waitForGateReadyForDelivery(timeoutMs = 15_000) {
  const deadline = Date.now() + Math.max(1_000, Number(timeoutMs) || 15_000);
  let reason = 'gate-unavailable';

  while (Date.now() < deadline) {
    try {
      const health = await api('/api/health');
      const runtime = health?.gateRuntime;
      if (health?.ok === true && (!runtime || runtime.restartRequired !== true)) {
        return { ok: true, health };
      }
      reason = runtime?.restartRequired === true ? 'gate-restart-required' : 'gate-unavailable';
    } catch (error) {
      reason = error.message || 'gate-unavailable';
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return { ok: false, reason };
}

async function deliverPendingBatch(session = {}, options = {}) {
  const state = options.state || await activeProviderState();
  if (!state.ok) return state;
  const identity = sessionIdentity(session) || sessionIdentity(state.session);
  if (!identity) return runtimeError('Cannot deliver without provider session identity.');
  if (!sameSession(state.session, identity)) {
    return runtimeError('Delivery target session changed; leaving the report queued for its original chat.', {
      code: 'DELIVERY_TARGET_SESSION_MISMATCH',
      deferred: true,
      expectedSession: identity,
      actualSession: sessionIdentity(state.session)
    });
  }
  if (!state.tab?.id) return runtimeError('Delivery target tab is missing.', { code: 'DELIVERY_TARGET_TAB_MISSING', deferred: true });
  // No generating gate here on purpose: while a reply streams the send button
  // is physically the stop button, so deliverText's waitForSendButton is the
  // honest readiness check. A mis-detected `generating` must never freeze
  // delivery — it is pacing telemetry, not a lock.
  const deliveryKey = activityStreamKey(identity);

  // Both gates return before claiming on purpose: a claim taken here would sit
  // in `sending` until it expired, which reads downstream as a stuck delivery
  // rather than a paused one.
  const cooldown = await deliveryGateEntry('cooldown', deliveryKey);
  if (cooldown) {
    return {
      ok: true,
      delivered: false,
      deferred: true,
      cooldown: true,
      reason: 'provider-cooldown',
      retryAfterMs: cooldown.remainingMs,
      resumeAt: new Date(cooldown.untilMs).toISOString(),
      detail: cooldown.reason || null
    };
  }

  const pacing = await deliveryGateEntry('pacing', deliveryKey);
  if (pacing) {
    return {
      ok: true,
      delivered: false,
      deferred: true,
      reason: 'delivery-pacing',
      retryAfterMs: pacing.remainingMs
    };
  }

  const activeDelivery = activeDeliveries.get(deliveryKey) || null;
  if (activeDelivery) {
    return {
      ok: true,
      delivered: false,
      deferred: true,
      reason: 'delivery-in-flight',
      deliveryIds: activeDelivery.deliveryIds || [],
      startedAt: activeDelivery.startedAt
    };
  }

  const gate = await waitForGateReadyForDelivery();
  if (!gate.ok) {
    return {
      ok: true,
      delivered: false,
      deferred: true,
      reason: gate.reason || 'gate-unavailable'
    };
  }

  const claims = [];
  let claimStop = null;
  for (let index = 0; index < 50; index += 1) {
    const claim = await claimDelivery(identity);
    if (claim?.claimed !== true) {
      claimStop = claim || null;
      break;
    }
    if (!String(claim.delivery?.text || '').trim()) {
      await updateDelivery(
        claim.delivery?.deliveryId,
        identity,
        { status: 'pending', reason: 'empty-delivery-text' }
      ).catch(() => null);
      break;
    }
    claims.push(claim);
  }
  const nextBatch = deliveryClaimsForNextBatch(claims);
  const orderedClaims = nextBatch.claims;
  const deferredClaims = nextBatch.deferred;
  if (deferredClaims.length) {
    await Promise.all(deferredClaims.map((claim) => updateDelivery(
      claim.delivery?.deliveryId,
      identity,
      { status: 'pending', reason: 'separate-direct-message-batch' }
    ).catch(() => null)));
  }

  const items = orderedClaims.map((claim) => claim.delivery).filter((item) => item?.deliveryId && item?.text);
  if (!items.length) {
    if (claimStop?.reason === 'delivery-blocked') {
      return runtimeError(claimStop.error || 'Delivery is blocked.', {
        code: claimStop.code || 'DELIVERY_BLOCKED',
        blocked: true,
        deferred: false,
        reason: 'delivery-blocked',
        activityId: claimStop.activityId || null,
        deliveryId: claimStop.deliveryId || null
      });
    }
    return { ok: true, delivered: false, reason: claimStop?.reason || 'no-pending-deliveries' };
  }

  const deliveryIds = items.map((item) => String(item.deliveryId));
  const retryingBlockedClaims = new Map(orderedClaims
    .filter((claim) => claim.delivery?.retryingBlocked === true)
    .map((claim) => [String(claim.delivery?.deliveryId || ''), claim])
    .filter(([deliveryId]) => deliveryIds.includes(deliveryId)));
  const retryingBlockedIds = [...retryingBlockedClaims.keys()];
  const text = deliveryBatchText(orderedClaims);
  const files = items.flatMap((item) => Array.isArray(item.files) ? item.files : []);
  const confirmNeedles = [...new Set(items
    .flatMap((item) => Array.isArray(item.confirmNeedles) ? item.confirmNeedles : [])
    .map((needle) => String(needle || '').trim())
    .filter(Boolean))].slice(0, 12);
  const inFlight = { deliveryIds, startedAt: nowIso() };
  activeDeliveries.set(deliveryKey, inFlight);

  async function setDeliveriesStatus(ids = [], status, patch = {}) {
    return Promise.all(ids.map((deliveryId) => updateDelivery(deliveryId, identity, {
      status,
      ...patch
    }).catch(() => null)));
  }

  async function restoreRetryingBlocked(ids = retryingBlockedIds) {
    return Promise.all(ids.map((deliveryId) => {
      const claim = retryingBlockedClaims.get(deliveryId);
      return updateDelivery(deliveryId, identity, {
        status: 'blocked',
        error: String(claim?.delivery?.error || 'ChatGPT upload limit is still blocking this delivery.'),
        code: String(claim?.delivery?.code || 'DELIVERY_UPLOAD_LIMIT_BLOCKED')
      }).catch(() => null);
    }));
  }

  async function settleDeliveryFailure(delivery = {}, fallbackReason = 'composer-delivery-failed') {
    const reason = String(delivery?.error || fallbackReason || 'composer-delivery-failed');
    // Checked first: a cooldown says nothing about this batch, so nothing here
    // may be marked failed or have an attempt burned. Everything goes back to
    // pending exactly as it was, and the session stops sending.
    if (delivery?.cooldown === true) {
      const entry = await startDeliveryCooldown(deliveryKey, delivery.retryAfterMs, reason);
      const blockedIds = retryingBlockedIds.filter((deliveryId) => deliveryIds.includes(deliveryId));
      const blockedSet = new Set(blockedIds);
      const pendingIds = deliveryIds.filter((deliveryId) => !blockedSet.has(deliveryId));
      await Promise.all([
        restoreRetryingBlocked(blockedIds),
        setDeliveriesStatus(pendingIds, 'pending', { reason: 'provider-cooldown' })
      ]);
      return {
        blocked: blockedIds.length > 0,
        fatal: false,
        cooldown: true,
        retryAfterMs: Math.max(0, entry.untilMs - Date.now()),
        resumeAt: new Date(entry.untilMs).toISOString(),
        blockedIds,
        failedIds: [],
        pendingIds
      };
    }

    if (delivery?.blocked === true) {
      let blockedIds = orderedClaims
        .filter((claim) => Array.isArray(claim.delivery?.files) && claim.delivery.files.length > 0)
        .map((claim) => String(claim.delivery.deliveryId || ''))
        .filter((deliveryId) => deliveryIds.includes(deliveryId));
      if (!blockedIds.length) blockedIds = [...deliveryIds];
      const blockedSet = new Set(blockedIds);
      const pendingIds = deliveryIds.filter((deliveryId) => !blockedSet.has(deliveryId));
      const code = delivery?.code || 'DELIVERY_UPLOAD_LIMIT_BLOCKED';
      await Promise.all([
        setDeliveriesStatus(blockedIds, 'blocked', {
          error: reason,
          code
        }),
        setDeliveriesStatus(pendingIds, 'pending', {
          reason: 'batch-peer-blocked-before-submit'
        })
      ]);
      return { blocked: true, fatal: false, blockedIds, failedIds: [], pendingIds };
    }

    if (delivery?.retryable === true) {
      let affectedIds = orderedClaims
        .filter((claim) => Array.isArray(claim.delivery?.files) && claim.delivery.files.length > 0)
        .map((claim) => String(claim.delivery?.deliveryId || ''))
        .filter((deliveryId) => deliveryIds.includes(deliveryId));
      if (!affectedIds.length) affectedIds = [...deliveryIds];
      affectedIds = [...new Set(affectedIds)];

      const retryResults = await Promise.all(affectedIds.map((deliveryId) => updateDelivery(
        deliveryId,
        identity,
        {
          status: 'retry',
          error: reason,
          code: delivery.code || 'DELIVERY_RETRYABLE'
        }
      ).catch(() => null)));
      // Статус доставки принадлежит самой Delivery, а не Activity.
      const failedIds = retryResults
        .filter((result) => result?.delivery?.status === 'failed')
        .map((result) => String(result.delivery?.deliveryId || ''))
        .filter(Boolean);
      const retryingIds = retryResults
        .filter((result) => result?.delivery?.status === 'pending')
        .map((result) => String(result.delivery?.deliveryId || ''))
        .filter(Boolean);
      const affectedSet = new Set(affectedIds);
      const peerIds = deliveryIds.filter((deliveryId) => !affectedSet.has(deliveryId));
      await setDeliveriesStatus(peerIds, 'pending', {
        reason: 'batch-peer-retrying-before-submit'
      });

      return {
        blocked: false,
        fatal: failedIds.length > 0,
        retryable: true,
        blockedIds: [],
        failedIds,
        pendingIds: [...retryingIds, ...peerIds],
        retryingIds
      };
    }

    if (delivery?.fatal !== true) {
      const blockedIds = retryingBlockedIds.filter((deliveryId) => deliveryIds.includes(deliveryId));
      const blockedSet = new Set(blockedIds);
      const pendingIds = deliveryIds.filter((deliveryId) => !blockedSet.has(deliveryId));
      await Promise.all([
        restoreRetryingBlocked(blockedIds),
        setDeliveriesStatus(pendingIds, 'pending', { reason })
      ]);
      return { blocked: blockedIds.length > 0, fatal: false, blockedIds, failedIds: [], pendingIds };
    }

    let failedIds = orderedClaims
      .filter((claim) => Array.isArray(claim.delivery?.files) && claim.delivery.files.length > 0)
      .map((claim) => String(claim.delivery.deliveryId || ''))
      .filter((deliveryId) => deliveryIds.includes(deliveryId));

    if (!failedIds.length) failedIds = [...deliveryIds];
    const failedSet = new Set(failedIds);
    const pendingIds = deliveryIds.filter((deliveryId) => !failedSet.has(deliveryId));

    await Promise.all([
      setDeliveriesStatus(failedIds, 'failed', {
        error: reason,
        code: delivery?.code || 'DELIVERY_FATAL'
      }),
      setDeliveriesStatus(pendingIds, 'pending', {
        reason: 'batch-peer-failed-before-submit'
      })
    ]);

    return { blocked: false, fatal: true, blockedIds: [], failedIds, pendingIds };
  }

  try {
    const delivery = await sendTabMessage(state.tab.id, {
      type: 'ITERA_NEXT_DELIVER_TEXT',
      expectedSession: identity,
      text,
      files,
      autoSubmit: true,
      confirmNeedles,
      sendTimeoutMs: DELIVERY_SEND_TIMEOUT_MS,
      confirmTimeoutMs: 10_000
    }, {
      timeoutMs: DELIVERY_SEND_TIMEOUT_MS + 15_000
    });
    if (!delivery?.ok || delivery.submitted !== true) {
      const settlement = await settleDeliveryFailure(delivery, 'composer-delivery-deferred');
      return runtimeError(delivery?.error || 'Batch was not submitted.', {
        code: delivery?.code || null,
        fatal: settlement.fatal,
        blocked: settlement.blocked === true,
        cooldown: settlement.cooldown === true,
        retryAfterMs: settlement.retryAfterMs || 0,
        resumeAt: settlement.resumeAt || null,
        deferred: settlement.fatal !== true && settlement.blocked !== true,
        blockedCount: settlement.blockedIds.length,
        retryable: settlement.retryable === true,
        retrying: settlement.retryingIds?.length || 0,
        failed: settlement.failedIds.length,
        requeued: settlement.pendingIds.length
      });
    }

    await startDeliveryPacing(deliveryKey);

    const deliveryStatus = delivery.confirmed === true ? 'confirmed' : 'sent';
    const updates = await setDeliveriesStatus(deliveryIds, deliveryStatus, {
      submitted: true,
      sent: true,
      confirmed: delivery.confirmed === true,
      confirmNeedles,
      detail: `batch of ${deliveryIds.length}`
    });
    const extensionReloadScheduled = scheduleExtensionReloadAfterDelivery(orderedClaims);
    const evalSnapshot = await captureEvalDomSnapshot(identity, state.tab.id, {
      confirmed: delivery.confirmed === true,
      deliveryIds,
      commandIds: orderedClaims.map((claim) => claim.activity?.commandId).filter(Boolean)
    }).catch((error) => ({ ok: false, captured: false, reason: error.message || 'eval-snapshot-failed' }));

    setTimeout(() => autoTick('delivery-batch-continued').catch(() => {}), 250);

    return {
      ok: true,
      delivered: true,
      deliveredCount: deliveryIds.length,
      deliveryIds,
      deferredCount: deferredClaims.length,
      submitted: true,
      confirmed: delivery.confirmed === true,
      delivery,
      updates,
      extensionReloadScheduled,
      evalSnapshot,
      textPreview: compactText(text, 1000)
    };
  } catch (error) {
    const blockedIds = retryingBlockedIds.filter((deliveryId) => deliveryIds.includes(deliveryId));
    const blockedSet = new Set(blockedIds);
    const pendingIds = deliveryIds.filter((deliveryId) => !blockedSet.has(deliveryId));
    await Promise.all([
      restoreRetryingBlocked(blockedIds),
      setDeliveriesStatus(pendingIds, 'pending', {
        reason: error.message || 'composer-delivery-failed'
      })
    ]);
    throw error;
  } finally {
    if (activeDeliveries.get(deliveryKey) === inFlight) activeDeliveries.delete(deliveryKey);
  }
}

async function sendUserMessage(text = '', expectedSession = {}, files = [], options = {}) {
  const value = String(text || '').trim();
  const attachments = (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file === 'object' && !Array.isArray(file))
    .map((file) => ({
      fileName: String(file.fileName || file.name || 'attachment.bin').trim() || 'attachment.bin',
      mimeType: String(file.mimeType || file.type || 'application/octet-stream').trim() || 'application/octet-stream',
      contentBase64: String(file.contentBase64 || '').trim()
    }))
    .filter((file) => file.contentBase64);
  if (!value && !attachments.length) throw new Error('Message or attachment is required.');

  const expectedIdentity = sessionIdentity(expectedSession);
  const manual = expectedSession?.manual === true || expectedIdentity?.providerId === 'manual';
  const state = manual
    ? {
        ok: true,
        session: { ...expectedSession, ...expectedIdentity, manual: true },
        controller: { active: true }
      }
    : await activeProviderState(options.windowId);
  if (!state?.ok) throw new Error(state?.error || 'No active automation session.');
  if (expectedIdentity && !sameSession(state.session, expectedIdentity)) {
    throw new Error('The active session changed before submit. Review it and send again.');
  }
  if (!manual && state.controller?.active !== true) {
    throw new Error('This provider tab is passive; open the active controller tab.');
  }

  const messageType = String(options.messageType || '').trim();
  const expectedWorkspaceId = String(options.workspaceId || '').trim();
  const binding = await resolveSessionBinding(state.session);
  if (!binding?.workspaceId) throw new Error('Bind this session to a project before sending a message.');
  if (expectedWorkspaceId && binding.workspaceId !== expectedWorkspaceId) {
    throw new Error(`This session is bound to ${binding.workspaceId}, not ${expectedWorkspaceId}.`);
  }

  const id = `${messageType === 'project-system-prompt' ? 'project-prompt' : 'user-note'}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  const queued = await api('/api/v2/user-messages', {
    method: 'POST',
    body: {
      ...sessionIdentity(state.session),
      id,
      text: value,
      files: attachments,
      ...(messageType ? { messageType } : {})
    }
  });
  const pending = queued?.delivery || null;
  if (!pending?.deliveryId) {
    throw new Error('Gate did not create a delivery for the message.');
  }

  if (!activityStreamConnected(state.session)) {
    await connectActivityStream(state.session).catch(() => null);
  }

  rememberActivityRecord(queued.activity, {
    workspaceId: queued.workspaceId || null,
    session: state.session
  });

  if (!manual) setTimeout(() => autoTick('user-message-enqueued').catch(() => {}), 0);

  return {
    ok: true,
    queued: true,
    id,
    activityId: queued.activityId || queued.activity?.id || null,
    deliveryId: pending.deliveryId,
    activity: queued.activity || null,
    fileCount: attachments.length
  };
}

async function projectSystemPrompt(workspaceId = '', expectedSession = {}) {
  const targetWorkspaceId = String(workspaceId || '').trim();
  if (!targetWorkspaceId) throw new Error('Project workspace id is required.');
  const identity = sessionIdentity(expectedSession);
  const query = new URLSearchParams({
    pack: 'boot',
    workspace: targetWorkspaceId,
    ...(expectedSession?.manual === true ? {} : identity || {})
  });
  const prompt = await api(`/api/agent-contract?${query.toString()}`);
  const text = String(prompt?.text || '').trim();
  if (!text) throw new Error('Gate returned an empty project system prompt.');
  return { ok: true, workspaceId: targetWorkspaceId, text };
}

async function sendProjectSystemPrompt(workspaceId = '', expectedSession = {}, windowId = null) {
  const prompt = await projectSystemPrompt(workspaceId, expectedSession);
  return sendUserMessage(prompt.text, expectedSession, [], {
    messageType: 'project-system-prompt',
    workspaceId: prompt.workspaceId,
    windowId
  });
}

function setAutoLoopState(patch = {}) {
  const identity = sessionIdentity(patch.session);
  if (!identity) {
    autoSweepState = {
      ...autoSweepState,
      ...patch,
      updatedAt: nowIso()
    };
    return { ...autoSweepState };
  }

  const key = activityStreamKey(identity);
  const next = {
    ...(autoLoopStates.get(key) || emptyAutoLoopState(identity)),
    ...patch,
    session: identity,
    updatedAt: nowIso()
  };
  autoLoopStates.set(key, next);
  return { ...next };
}

async function handleDetectedCommandBlocks(message = {}, sender = {}) {
  const session = message.session || {};
  const blocks = (Array.isArray(message.blocks) ? message.blocks : []).filter((block) => block?.rawText);
  const startedAt = nowIso();
  const identity = sessionIdentity(session);
  const loopKey = activityStreamKey(identity);

  if (!blocks.length) return { ok: true, ignored: true, reason: 'no-command-blocks' };
  if (!identity) throw new Error('Cannot ingest detected command blocks without provider session identity.');
  if (!await automationPluginEnabled('browser-page-driver')) {
    return { ok: true, ignored: true, reason: 'browser-automation-disabled' };
  }

  const lockRetryCount = Math.max(0, Number(message.lockRetryCount || 0) || 0);
  if (autoLoopSessionLocked(loopKey)) {
    const retryDelayMs = Math.min(5_000, 750 * (2 ** Math.min(lockRetryCount, 4)));
    setTimeout(() => handleDetectedCommandBlocks({
      ...message,
      lockRetryCount: lockRetryCount + 1
    }, sender).catch(() => {}), retryDelayMs);
    return { ok: true, delayed: true, reason: 'auto-loop-running', retryDelayMs };
  }

  const binding = await resolveSessionBinding(session);
  if (!binding?.workspaceId) {
    return setAutoLoopState({
      ok: true,
      enabled: false,
      running: false,
      reason: 'session-unbound',
      session,
      blockCount: blocks.length,
      ingested: 0,
      duplicateCount: 0,
      processedCount: 0,
      failedCount: 0,
      delivered: false,
      passive: false,
      paused: true,
      error: null,
      startedAt
    });
  }
  if (binding.auto === false) {
    return setAutoLoopState({
      ok: true,
      enabled: false,
      running: false,
      reason: 'settings',
      session,
      binding,
      blockCount: blocks.length,
      ingested: 0,
      duplicateCount: 0,
      processedCount: 0,
      failedCount: 0,
      delivered: false,
      passive: false,
      paused: true,
      error: null,
      startedAt
    });
  }
  autoLoopRunningSessions.set(loopKey, Date.now());
  try {
    setAutoLoopState({ ok: true, enabled: true, running: true, reason: 'content-detected', session: identity, blockCount: blocks.length, error: null, startedAt });
    const controller = await heartbeatController(session, sender?.tab?.id || null);
    if (controller?.active !== true) {
      return setAutoLoopState({
        ok: true,
        enabled: true,
        running: false,
        reason: 'content-detected',
        session,
        controller,
        blockCount: blocks.length,
        ingested: 0,
        duplicateCount: 0,
        processedCount: 0,
        failedCount: 0,
        delivered: false,
        passive: true,
        paused: false,
        error: null,
        startedAt
      });
    }

    const ingestResults = await ingestCommandBlocks(blocks, session, (block) => ({
      role: block.role,
      messageId: block.messageId,
      messageIndex: block.messageIndex,
      codeIndex: block.codeIndex,
      blockIndex: block.blockIndex,
      tabId: sender?.tab?.id,
      offset: block.offset,
      codeTextLength: block.codeTextLength,
      marker: block.marker,
      textLength: block.textLength,
      pageInstanceId: String(message.pageInstanceId || '').trim() || null,
      detectedReason: block.reason || 'content-detected'
    }));

    if (!activityStreamConnected(session)) {
      await connectActivityStream(session).catch(() => null);
    }

    const processedCount = ingestResults.reduce((sum, item) => sum + Number(item?.processing?.processedCount || 0), 0);
    const failedCount = ingestResults.reduce((sum, item) => sum + Number(item?.processing?.failedCount || 0), 0);
    const processing = ingestResults.map((item) => item?.processing).filter(Boolean);
    const deliveryState = sender?.tab?.id
      ? await providerStateForTab(sender.tab.id)
      : runtimeError('Detected command has no source tab.', { code: 'DELIVERY_TARGET_TAB_MISSING', deferred: true });
    const delivery = deliveryState?.ok
      ? await deliverPendingBatch(session, { state: deliveryState }).catch((error) => runtimeError(error.message, { code: error.code || null, status: error.status || null }))
      : deliveryState;
    return setAutoLoopState({
      ok: ingestResults.every((item) => item?.ok !== false) && delivery?.ok !== false,
      running: false,
      session,
      controller,
      blockCount: blocks.length,
      ingested: ingestResults.length,
      duplicateCount: ingestResults.filter((item) => item?.duplicate === true).length,
      processedCount,
      failedCount,
      processing,
      delivered: delivery?.delivered === true,
      delivery,
      extensionReloadScheduled: delivery?.extensionReloadScheduled === true,
      passive: false,
      enabled: true,
      paused: false,
      reason: 'content-detected',
      binding: delivery?.binding || binding,
      error: delivery?.ok === false ? delivery.error : null,
      startedAt
    });
  } catch (error) {
    return setAutoLoopState({
      ok: false,
      enabled: true,
      running: false,
      reason: 'content-detected',
      session,
      blockCount: blocks.length,
      error: error.message,
      code: error.code || null,
      status: error.status || null,
      startedAt
    });
  } finally {
    autoLoopRunningSessions.delete(loopKey);
  }
}

async function autoState(session = {}) {
  return sessionAutoState(session);
}

function automationPluginState() {
  return {
    ok: true,
    plugins: automationPlugins.list()
  };
}

async function automationPluginEnabled(id = '') {
  const pluginId = String(id || '').trim();
  if (!pluginId) return false;
  const config = await settings();
  return !(config.disabledAutomationPluginIds || []).includes(pluginId);
}

async function syncAutomationPluginsFromSettings() {
  const config = await settings();
  const disabled = new Set(config.disabledAutomationPluginIds || []);
  const context = { chrome: globalThis.chrome, transport };
  for (const plugin of automationPlugins.list()) {
    if (disabled.has(plugin.id)) await automationPlugins.stop(plugin.id, context);
    else await automationPlugins.start(plugin.id, context);
  }
  return automationPluginState();
}

async function setAutomationPluginEnabled(id = '', enabled = true) {
  const pluginId = String(id || '').trim();
  if (!pluginId) throw new Error('Automation plugin id is required.');
  const plugin = automationPlugins.list().find((item) => item.id === pluginId) || null;
  if (!plugin) throw new Error(`Unknown automation plugin: ${pluginId}`);
  const context = { chrome: globalThis.chrome, transport };

  const config = await settings();
  const disabled = new Set(config.disabledAutomationPluginIds || []);
  if (enabled === true) disabled.delete(pluginId);
  else disabled.add(pluginId);
  await saveSettings({ disabledAutomationPluginIds: [...disabled] });
  if (enabled === true) await automationPlugins.start(pluginId, context);
  else await automationPlugins.stop(pluginId, context);

  notifyActiveTabChanged('automation-plugin-changed');
  return automationPluginState();
}

async function autoTickProviderTab(tab = {}, reason = 'manual') {
  const startedAt = nowIso();
  try {
    const state = await providerStateForTab(tab.id);
    if (!state?.ok) throw new Error(state?.error || 'Provider tab state failed.');

    const controllerActive = state.controller?.active === true;
    const pageAutomationEnabled = controllerActive &&
      await automationPluginEnabled('browser-page-driver');
    let scan = null;
    let scanError = null;
    if (pageAutomationEnabled) {
      try {
        scan = await sendTabMessage(state.tab.id, { type: 'ITERA_NEXT_SCAN' });
        if (scan?.ok !== true) scanError = scan?.error || 'Provider tab scan failed.';
      } catch (error) {
        scanError = error.message || 'Provider tab scan failed.';
      }
    }

    const scannedBlocks = !scanError && Array.isArray(scan?.blocks) ? scan.blocks : [];
    const browserBlocks = scannedBlocks.filter((block) => block?.marker === 'ITERA_BROWSER_COMMAND');
    const gateBlocks = scannedBlocks.filter((block) => block?.marker !== 'ITERA_BROWSER_COMMAND');
    const browser = browserBlocks.length
      ? await browserToolRuntime.handleDetectedCommandBlocks({
          session: state.session,
          pageInstanceId: scan?.pageInstanceId,
          blocks: browserBlocks,
          detectedAt: nowIso()
        }, { tab: state.tab }).catch((error) => runtimeError(error.message, {
          code: error.code || null,
          status: error.status || null
        }))
      : { ok: true, ignored: true, reason: 'no-browser-command-blocks' };

    const binding = await resolveSessionBinding(state.session);
    if (!binding?.workspaceId || binding.auto === false) {
      return setAutoLoopState({
        ok: true,
        enabled: false,
        running: false,
        reason: binding?.workspaceId ? reason : 'session-unbound',
        tabId: tab.id || null,
        session: state.session || null,
        controller: state.controller || null,
        blockCount: 0,
        ingested: 0,
        duplicateCount: 0,
        processedCount: 0,
        failedCount: 0,
        delivered: false,
        passive: false,
        paused: true,
        error: null,
        startedAt
      });
    }

    const loopKey = activityStreamKey(state.session);
    if (autoLoopSessionLocked(loopKey)) {
      return {
        ...autoLoopStateForSession(state.session),
        reason,
        tabId: tab.id || null,
        session: sessionIdentity(state.session),
        skipped: true
      };
    }

    autoLoopRunningSessions.set(loopKey, Date.now());
    try {
      const blocks = gateBlocks;
      const ingestResults = await ingestCommandBlocks(blocks, state.session, (block) => ({
      role: block.role,
      messageId: block.messageId,
      messageIndex: block.messageIndex,
      codeIndex: block.codeIndex,
      blockIndex: block.blockIndex,
      tabId: state.tab.id,
      offset: block.offset,
      codeTextLength: block.codeTextLength,
      marker: block.marker,
      textLength: block.textLength,
      pageInstanceId: String(scan?.pageInstanceId || '').trim() || null,
      detectedReason: reason
    }));

    if (!activityStreamConnected(state.session)) {
      await connectActivityStream(state.session).catch(() => null);
    }

    const processedCount = ingestResults.reduce((sum, item) => sum + Number(item?.processing?.processedCount || 0), 0);
    const failedCount = ingestResults.reduce((sum, item) => sum + Number(item?.processing?.failedCount || 0), 0);
    const processing = ingestResults.map((item) => item?.processing).filter(Boolean);
    const delivery = await deliverPendingBatch(state.session, { state })
      .catch((error) => runtimeError(error.message, { code: error.code || null, status: error.status || null }));

      return setAutoLoopState({
        ok: ingestResults.every((item) => item?.ok !== false) && delivery?.ok !== false,
        running: false,
        tabId: tab.id || null,
        session: state.session || null,
        controller: state.controller || null,
        blockCount: blocks.length,
        ingested: ingestResults.length,
        duplicateCount: ingestResults.filter((item) => item?.duplicate === true).length,
        processedCount,
        failedCount,
        processing,
        delivered: delivery?.delivered === true,
        delivery,
        extensionReloadScheduled: delivery?.extensionReloadScheduled === true,
        passive: false,
        enabled: true,
        paused: false,
        reason,
        binding: delivery?.binding || binding,
        scanError,
        browser,
        error: delivery?.ok === false ? delivery.error : browser?.ok === false ? browser.error : null,
        startedAt
      });
    } finally {
      autoLoopRunningSessions.delete(loopKey);
    }
  } catch (error) {
    return {
      ok: false,
      enabled: true,
      running: false,
      reason,
      tabId: tab.id || null,
      session: providerSessionFromTab(tab),
      error: error.message,
      code: error.code || null,
      status: error.status || null,
      startedAt,
      updatedAt: nowIso()
    };
  }
}

async function autoTick(reason = 'manual') {
  if (autoSweepRunning && (Date.now() - autoSweepStartedMs) < AUTO_SWEEP_MAX_MS) {
    return { ...autoSweepState, skipped: true, reason };
  }

  autoSweepRunning = true;
  autoSweepStartedMs = Date.now();
  const startedAt = nowIso();
  try {
    setAutoLoopState({ ok: true, enabled: true, running: true, reason, error: null, startedAt });
    const tabs = await openDriverTabs();
    if (!tabs.length) throw new Error('No open supported provider conversations.');
    ensureActivityStreamsForTabs(tabs);

    const results = await Promise.all(tabs.map((tab) => autoTickProviderTab(tab, reason)));
    const active = await activeDriverTab().catch(() => null);
    const visible = results.find((result) => result.tabId === active?.id) || results[0];
    autoSweepState = {
      ...autoSweepState,
      ...visible,
      running: false,
      sessionCount: results.length,
      sessions: results.map((result) => ({
        tabId: result.tabId || null,
        session: result.session || null,
        ok: result.ok !== false,
        delivered: result.delivered === true,
        error: result.error || null
      })),
      updatedAt: nowIso()
    };
    return { ...autoSweepState };
  } catch (error) {
    return setAutoLoopState({
      ok: false,
      enabled: true,
      running: false,
      reason,
      error: error.message,
      code: error.code || null,
      status: error.status || null,
      startedAt
    });
  } finally {
    autoSweepRunning = false;
  }
}

chrome.tabs?.onActivated?.addListener?.(({ tabId, windowId } = {}) => {
  notifyActiveTabChanged('tab-activated', tabId, windowId);
});

chrome.tabs?.onUpdated?.addListener?.((tabId, changeInfo = {}, tab = {}) => {
  if (tab?.active !== true || !changeInfo.url) return;
  notifyActiveTabChanged('active-tab-url-changed', tabId, tab.windowId);
});

chrome.tabs?.onReplaced?.addListener?.((addedTabId) => {
  chrome.tabs.get(addedTabId)
    .then((tab) => notifyActiveTabChanged('active-tab-replaced', addedTabId, tab?.windowId))
    .catch(() => {});
});

chrome.windows?.onFocusChanged?.addListener?.((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  notifyActiveTabChanged('window-focused', null, windowId);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  scheduleAutoLoop();
  scheduleWebContainerBridge();
  syncAutomationPluginsFromSettings()
    .then(() => reloadJobsTick('installed').catch(() => null))
    .then(() => autoTick('installed'))
    .catch(() => {});
  webContainerBridgeTick('installed').catch(() => {});
});

chrome.runtime.onStartup?.addListener?.(() => {
  scheduleAutoLoop();
  scheduleWebContainerBridge();
  syncAutomationPluginsFromSettings()
    .then(() => reloadJobsTick('startup').catch(() => null))
    .then(() => autoTick('startup'))
    .catch(() => {});
  webContainerBridgeTick('startup').catch(() => {});
});

chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name === AUTO_LOOP_ALARM) {
    reloadJobsTick('alarm')
      .catch(() => null)
      .then(() => autoTick('alarm'))
      .catch(() => {});
  }
  if (alarm?.name === WEBCONTAINER_BRIDGE_ALARM) webContainerBridgeTick('alarm').catch(() => {});
});

scheduleAutoLoop();
scheduleWebContainerBridge();
syncAutomationPluginsFromSettings()
  .then(() => reloadJobsTick('worker-start').catch(() => null))
  .then(() => autoTick('worker-start'))
  .catch(() => {});
webContainerBridgeTick('worker-start').catch(() => {});

chrome.runtime.onMessage.addListener((message = {}, sender, sendResponse) => {
  (async () => {
    const type = String(message.type || '');
    if (type === WEBCONTAINER_FRAME_STATE) {
      const event = message.event || {};
      const reported = await reportWebContainerRuntime(message.session, event);
      if (event.state === 'ready' || event.state === 'stopped') {
        const key = webContainerRecoveryKey(message.session);
        if (key) webContainerInstanceRecoveryAt.delete(key);
      }
      await refreshPreviewTabsOnReady(event).catch(() => {});
      const recovered = await recoverWebContainerRuntime(message.session, event);
      return recovered ? { ...reported, recovered: true, recoveryRuntime: recovered } : reported;
    }
    if (type === 'ITERA_NEXT_GET_SETTINGS') return { ok: true, settings: await settings(), controllerId: await getControllerId() };
    if (type === 'ITERA_NEXT_GATE_HEALTH') return api('/api/health');
    if (type === 'ITERA_NEXT_RESTART_GATE') return api('/api/runtime/restart', {
      method: 'POST',
      body: { source: 'extension-next', reason: message.reason || 'restart-required-banner' }
    });
    if (type === 'ITERA_NEXT_SAVE_SETTINGS') {
      return { ok: true, settings: await saveSettings(message.settings || {}) };
    }
    if (type === 'ITERA_NEXT_PAIR_CODE') return pairWithCode(message.code);
    if (type === 'ITERA_NEXT_PAIR_AUTO') return pairAuto();
    if (type === 'ITERA_NEXT_ACTIVE_STATE') return activeSessionState(message.windowId);
    if (type === 'ITERA_NEXT_BIND_SESSION') return bindSessionToWorkspaceExplicitly(message.session, message.workspaceId);
    if (type === 'ITERA_NEXT_PROVIDER_STATE_CHANGED') {
      const generating = message.generating === true;
      const controller = await heartbeatController(message.session, sender?.tab?.id || null, { generating });
      return {
        ok: true,
        accepted: true,
        generating,
        previousGenerating: message.previousGenerating ?? null,
        controller
      };
    }
    if (type === 'ITERA_NEXT_COMMAND_BLOCKS_DETECTED') return handleDetectedCommandBlocks(message, sender);
    if (type === 'ITERA_NEXT_BROWSER_COMMAND_BLOCKS_DETECTED') return browserToolRuntime.handleDetectedCommandBlocks(message, sender);
    if (type === 'ITERA_NEXT_ATTACH_ACTIVITY_FILES') return attachActivityFiles(
      message.session,
      message.files,
      { windowId: message.windowId }
    );
    if (type === 'ITERA_NEXT_SEND_PROJECT_PROMPT') return sendProjectSystemPrompt(
      message.workspaceId,
      message.session,
      message.windowId
    );
    if (type === 'ITERA_NEXT_IMPORT_COMMAND') return importManualResponse(message.rawText, message.session);
    if (type === 'ITERA_NEXT_SKILLS') return projectSkills(message.session);
    if (type === 'ITERA_NEXT_GUIDANCE') return projectGuidance(message.session);
    if (type === 'ITERA_NEXT_MUTATE_GUIDANCE') return mutateProjectGuidance(message.session, message.mutation);
    if (type === 'ITERA_NEXT_TASKS') return taskRecords(message.session);
    if (type === 'ITERA_NEXT_CREATE_TASK_QUEUE') return createTaskQueue(message.session, message.name);
    if (type === 'ITERA_NEXT_RENAME_TASK_QUEUE') return renameTaskQueue(message.session, message.taskQueueId, message.name);
    if (type === 'ITERA_NEXT_DELETE_TASK_QUEUE') return deleteTaskQueue(message.session, message.taskQueueId);
    if (type === 'ITERA_NEXT_SET_TASK_QUEUE') return setSessionTaskQueue(message.session, message.taskQueueId);
    if (type === 'ITERA_NEXT_MOVE_TASK_TO_QUEUE') return moveTaskToQueue(message.session, message.taskId, message.taskQueueId);
    if (type === 'ITERA_NEXT_MUTATE_TASKS') return mutateTasks(message.session, message.ops, message.taskQueueId);
    if (type === 'ITERA_NEXT_TASK_ATTACHMENT') return taskAttachment(message.session, message.taskId, message.serverFile);
    if (type === 'ITERA_NEXT_ARTIFACTS') return artifactRecords(message.session);
    if (type === 'ITERA_NEXT_MUTATE_ARTIFACTS') return mutateArtifacts(message.session, message.mutation);
    if (type === 'ITERA_NEXT_ARTIFACT_FILE') return artifactFile(message.session, message.artifactId, message.serverFile);
    if (type === 'ITERA_NEXT_IDEAS') return ideaRecords(message.session);
    if (type === 'ITERA_NEXT_MUTATE_IDEAS') return mutateIdeas(message.session, message.ops);
    if (type === 'ITERA_NEXT_THREADS') return threadRecords(message.session);
    if (type === 'ITERA_NEXT_THREAD') return threadRecord(message.session, message.threadId);
    if (type === 'ITERA_NEXT_MUTATE_THREAD') return mutateThread(message.session, message.mutation);
    if (type === 'ITERA_NEXT_CANCEL_THREAD_MESSAGE') return cancelThreadMessage(message.session, message.messageId);
    if (type === 'ITERA_NEXT_MARK_THREAD_REPLY_READ') return markThreadReplyRead(message.session, message.replyMessageId);
    if (type === 'ITERA_NEXT_THREAD_ATTACHMENT') return threadAttachment(message.session, message.messageId, message.serverFile);
    if (type === 'ITERA_NEXT_PROJECTS') return projectState();
    if (type === 'ITERA_NEXT_CREATE_PROJECT') return createWorkspace(message.name, message.runnerMode);
    if (type === 'ITERA_NEXT_OPEN_PROJECT_SESSION') return openProjectSession(message.url);
    if (type === 'ITERA_NEXT_RELOAD_JOBS') return reloadJobsState(message.session);
    if (type === 'ITERA_NEXT_MUTATE_RELOAD_JOB') return mutateReloadJob(message.session, message.mutation);
    if (type === 'ITERA_NEXT_RUNTIME') return runtimeState(message.session);
    if (type === 'ITERA_NEXT_RUNTIME_ACTION') return runtimeAction(message.session, message.action);
    if (type === 'ITERA_NEXT_OPEN_RUNTIME_PREVIEW') return openRuntimePreview(message.session);
    if (type === 'ITERA_NEXT_PENDING_DELIVERIES') return pendingDeliveries(message.session);
    if (type === 'ITERA_NEXT_ACTIVITY_INSPECT') return inspectActivity(message.session, message);
    if (type === 'ITERA_NEXT_ACTIVITY_SEND_AGAIN') return sendActivityAgain(message.session, message.deliveryId);
    if (type === 'ITERA_NEXT_ACTIVITY_STATE') return activityStateForSession(message.session);
    if (type === 'ITERA_NEXT_ACTIVITY_LOAD_MORE') return loadMoreActivity(message.session);
    if (type === 'ITERA_NEXT_SET_SESSION_AUTO') return setSessionAuto(message.session, message.enabled);
    if (type === 'ITERA_NEXT_AUTO_STATE') return sessionAutoState(message.session);
    if (type === 'ITERA_NEXT_BROWSER_TABS') return browserToolRuntime.browserTabs();
    if (type === 'ITERA_NEXT_CLOSE_BROWSER_TABS') return browserToolRuntime.closeBrowserTabs(message.tabIds);
    if (type === 'ITERA_NEXT_AUTOMATION_PLUGINS') return automationPluginState();
    if (type === 'ITERA_NEXT_SET_AUTOMATION_PLUGIN') return setAutomationPluginEnabled(
      message.pluginId,
      message.enabled
    );
    return runtimeError(`Unknown extension-next message: ${type || '(missing)'}`);
  })()
    .then(sendResponse)
    .catch((error) => sendResponse(runtimeError(error.message, { code: error.code || null, status: error.status || null })));
  return true;
});