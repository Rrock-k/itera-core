(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IteraBrowserToolRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CALLS_SESSION_KEY = 'iteraNextBrowserCalls';
  const TARGETS_SESSION_KEY = 'iteraNextBrowserTargets';
  const TARGET_GROUP_TITLE = 'Itera Browser';

  function create(dependencies = {}) {
    const chromeApi = dependencies.chrome;
    const transport = dependencies.transport;
    const automationPlugins = dependencies.automationPlugins;
    const automationPluginEnabled = dependencies.automationPluginEnabled;
    const callApi = dependencies.api;
    const sendTabMessage = dependencies.sendTabMessage;
    const sessionIdentity = dependencies.sessionIdentity;
    const activityStreamKey = dependencies.activityStreamKey;
    const nowIso = dependencies.nowIso;
    const deliverySendTimeoutMs = Number(dependencies.deliverySendTimeoutMs || 90_000);
    const commandQueues = new Map();

    function browserError(message, code) {
      const error = new Error(message);
      error.code = code;
      return error;
    }

    function plugin() {
      return automationPlugins.list().find((item) => item.id === 'browser-tool-driver') || null;
    }

    function permissionOrigins(candidate = plugin()) {
      return [...new Set((Array.isArray(candidate?.permissionOrigins) ? candidate.permissionOrigins : [])
        .map((origin) => String(origin || '').trim())
        .filter(Boolean))].sort();
    }

    async function permissionGranted(candidate = plugin()) {
      const origins = permissionOrigins(candidate);
      if (!origins.length) return true;
      return Boolean(
        chromeApi.permissions?.contains &&
        await chromeApi.permissions.contains({ origins })
      );
    }

    function parseCommand(rawText = '') {
      const source = String(rawText || '').trim();
      const lines = source.split(/\r?\n/);
      if (lines[0]?.trim() !== 'ITERA_BROWSER_COMMAND' || lines.at(-1)?.trim() !== 'END_ITERA_BROWSER_COMMAND') {
        throw browserError('Browser command envelope is invalid.', 'BROWSER_COMMAND_INVALID_ENVELOPE');
      }

      const firstBrace = source.indexOf('{');
      const lastBrace = source.lastIndexOf('}');
      let value;
      try {
        value = JSON.parse(source.slice(firstBrace, lastBrace + 1));
      } catch {
        throw browserError('Browser command JSON is invalid.', 'BROWSER_COMMAND_INVALID_JSON');
      }

      const id = String(value?.id || '').trim();
      const action = String(value?.action || '').trim().toLowerCase();
      if (!id || id.startsWith('NNN-') || id.startsWith('NNN_')) {
        throw browserError('Browser command id is required.', 'BROWSER_COMMAND_ID_REQUIRED');
      }
      if (!['open', 'observe', 'click', 'type', 'screenshot'].includes(action)) {
        throw browserError(`Unsupported browser action: ${action || '(missing)'}.`, 'BROWSER_ACTION_UNSUPPORTED');
      }

      const command = { id, action };
      if (action === 'open') {
        let url;
        try {
          url = new URL(String(value.url || '').trim());
        } catch {
          throw browserError('browser.open requires a valid URL.', 'BROWSER_URL_INVALID');
        }
        if (!['http:', 'https:'].includes(url.protocol)) {
          throw browserError('browser.open supports only HTTP and HTTPS.', 'BROWSER_URL_UNSUPPORTED');
        }
        command.url = url.href;
      }

      if (action === 'click' || action === 'type') {
        command.handle = String(value.handle || '').trim();
        command.revision = Number(value.revision || 0);
        if (!command.handle || !Number.isInteger(command.revision) || command.revision < 1) {
          throw browserError(`browser.${action} requires handle and revision.`, 'BROWSER_TARGET_INVALID');
        }
      }

      if (action === 'type') {
        if (!Object.prototype.hasOwnProperty.call(value, 'text')) {
          throw browserError('browser.type requires text.', 'BROWSER_TEXT_REQUIRED');
        }
        command.text = String(value.text ?? '');
      }

      return command;
    }

    async function callRecords() {
      if (!chromeApi.storage?.session) {
        throw browserError('Chrome session storage is unavailable.', 'BROWSER_SESSION_STORAGE_UNAVAILABLE');
      }
      const stored = await chromeApi.storage.session.get([CALLS_SESSION_KEY]);
      return stored[CALLS_SESSION_KEY] || {};
    }

    async function saveCallRecord(key, record) {
      const records = await callRecords();
      records[key] = { ...record, updatedAt: nowIso() };
      const limited = Object.fromEntries(Object.entries(records)
        .sort((left, right) => Date.parse(right[1].updatedAt) - Date.parse(left[1].updatedAt))
        .slice(0, 100));
      await chromeApi.storage.session.set({ [CALLS_SESSION_KEY]: limited });
    }

    function enqueue(session, operation) {
      const key = activityStreamKey(session);
      const previous = commandQueues.get(key) || Promise.resolve();
      const current = previous.catch(() => {}).then(operation);
      commandQueues.set(key, current);
      current.finally(() => {
        if (commandQueues.get(key) === current) commandQueues.delete(key);
      }).catch(() => {});
      return current;
    }

    function isHttpTab(tab = {}) {
      try {
        return ['http:', 'https:'].includes(new URL(tab.url).protocol);
      } catch {
        return false;
      }
    }

    async function browserTargets() {
      if (!chromeApi.storage?.session) {
        throw browserError('Chrome session storage is unavailable.', 'BROWSER_SESSION_STORAGE_UNAVAILABLE');
      }
      const stored = await chromeApi.storage.session.get([TARGETS_SESSION_KEY]);
      return stored[TARGETS_SESSION_KEY] || {};
    }

    async function saveBrowserTarget(session, tabId) {
      const key = activityStreamKey(session);
      const targets = await browserTargets();
      targets[key] = Number(tabId);
      await chromeApi.storage.session.set({ [TARGETS_SESSION_KEY]: targets });
    }

    async function targetForSession(session) {
      const key = activityStreamKey(session);
      const targets = await browserTargets();
      const tabId = Number(targets[key]);
      if (!Number.isInteger(tabId) || tabId < 1) return null;

      try {
        const tab = await chromeApi.tabs.get(tabId);
        if (isHttpTab(tab)) return tab;
      } catch {}

      delete targets[key];
      await chromeApi.storage.session.set({ [TARGETS_SESSION_KEY]: targets });
      return null;
    }

    async function managedBrowserTabs() {
      const groups = chromeApi.tabGroups?.query
        ? await chromeApi.tabGroups.query({})
        : [];
      const groupIds = new Set(groups
        .filter((group) => group.title === TARGET_GROUP_TITLE)
        .map((group) => Number(group.id))
        .filter((groupId) => Number.isInteger(groupId) && groupId >= 0));
      if (!groupIds.size) return [];

      const tabs = await chromeApi.tabs.query({});
      return tabs
        .filter((tab) => groupIds.has(Number(tab.groupId)) && isHttpTab(tab))
        .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))
        .map((tab) => ({
          id: Number(tab.id),
          title: String(tab.title || ''),
          url: String(tab.url || ''),
          active: tab.active === true,
          windowId: Number(tab.windowId)
        }));
    }

    async function clearBrowserTargetIds(tabIds = []) {
      const closedIds = new Set((Array.isArray(tabIds) ? tabIds : [])
        .map((tabId) => Number(tabId))
        .filter((tabId) => Number.isInteger(tabId) && tabId > 0));
      if (!closedIds.size) return;

      const targets = await browserTargets();
      let changed = false;
      for (const [key, tabId] of Object.entries(targets)) {
        if (!closedIds.has(Number(tabId))) continue;
        delete targets[key];
        changed = true;
      }
      if (changed) await chromeApi.storage.session.set({ [TARGETS_SESSION_KEY]: targets });
    }

    async function browserTabs() {
      return { ok: true, tabs: await managedBrowserTabs() };
    }

    async function closeBrowserTabs(tabIds = []) {
      const managed = await managedBrowserTabs();
      const managedIds = new Set(managed.map((tab) => tab.id));
      const requested = [...new Set((Array.isArray(tabIds) ? tabIds : [])
        .map((tabId) => Number(tabId))
        .filter((tabId) => Number.isInteger(tabId) && tabId > 0))];
      const closing = requested.length
        ? requested.filter((tabId) => managedIds.has(tabId))
        : [...managedIds];

      if (closing.length) {
        await chromeApi.tabs.remove(closing);
        await clearBrowserTargetIds(closing);
      }

      return {
        ok: true,
        closedCount: closing.length,
        tabs: await managedBrowserTabs()
      };
    }

    async function ensureTargetGroup(tab) {
      if (!chromeApi.tabs?.group || !chromeApi.tabGroups?.update) {
        throw browserError('Chrome tab groups are unavailable.', 'BROWSER_TAB_GROUP_UNAVAILABLE');
      }
      let groupId = Number(tab.groupId);
      if (!Number.isInteger(groupId) || groupId < 0) {
        groupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
      }
      await chromeApi.tabGroups.update(groupId, {
        title: TARGET_GROUP_TITLE,
        collapsed: false
      });
      return { ...tab, groupId };
    }

    async function waitForTargetReady(tabId, timeoutMs = 20_000) {
      const current = await chromeApi.tabs.get(tabId);
      if (current.status === 'complete') return current;

      return new Promise((resolve, reject) => {
        const finish = (callback, value) => {
          clearTimeout(timer);
          chromeApi.tabs.onUpdated.removeListener(updated);
          chromeApi.tabs.onRemoved.removeListener(removed);
          callback(value);
        };
        const updated = (id, change, tab) => {
          if (id === tabId && change.status === 'complete') finish(resolve, tab);
        };
        const removed = (id) => {
          if (id === tabId) finish(reject, browserError('Browser target was closed.', 'BROWSER_TARGET_CLOSED'));
        };
        const timer = setTimeout(() => {
          finish(reject, browserError('Browser target load timed out.', 'BROWSER_TARGET_LOAD_TIMEOUT'));
        }, timeoutMs);
        chromeApi.tabs.onUpdated.addListener(updated);
        chromeApi.tabs.onRemoved.addListener(removed);
      });
    }

    async function assertEnabled() {
      const candidate = plugin();
      if (!candidate || typeof automationPluginEnabled !== 'function' || !await automationPluginEnabled(candidate.id)) {
        throw browserError('Enable Browser tool in Automation plugins.', 'BROWSER_TOOL_DISABLED');
      }
      return candidate;
    }

    async function ensureTargetScript(tab) {
      let ping = null;
      try {
        ping = await sendTabMessage(tab.id, { type: 'ITERA_BROWSER_TARGET_PING' });
      } catch {}
      if (ping?.ok) return;

      const candidate = await assertEnabled();
      if (!await permissionGranted(candidate)) {
        throw browserError('Grant Browser tool access to websites in Automation plugins.', 'BROWSER_PERMISSION_REQUIRED');
      }
      await transport.executeScript(tab.id, candidate.contentScriptFiles);
      const ready = await sendTabMessage(tab.id, { type: 'ITERA_BROWSER_TARGET_PING' });
      if (!ready?.ok) {
        throw browserError(
          ready?.error || 'Browser target script is unavailable.',
          'BROWSER_TARGET_SCRIPT_UNAVAILABLE'
        );
      }
    }

    async function observeTarget(target) {
      const observation = await sendTabMessage(target.id, { type: 'ITERA_BROWSER_TARGET_OBSERVE' });
      if (!observation?.ok) {
        throw browserError(
          observation?.error || 'Browser observation failed.',
          observation?.code || 'BROWSER_OBSERVE_FAILED'
        );
      }
      return observation;
    }

    function base64ByteLength(value = '') {
      const source = String(value || '').replace(/\s+/g, '');
      if (!source) return 0;
      const padding = source.endsWith('==') ? 2 : source.endsWith('=') ? 1 : 0;
      return Math.max(0, Math.floor((source.length * 3) / 4) - padding);
    }

    function publicResult(result = {}) {
      const { files, ...visible } = result || {};
      return visible;
    }

    async function captureTargetScreenshot(target, command) {
      if (!chromeApi.debugger?.attach || !chromeApi.debugger?.sendCommand || !chromeApi.debugger?.detach) {
        throw browserError('Chrome debugger API is unavailable.', 'BROWSER_SCREENSHOT_UNAVAILABLE');
      }

      const debuggee = { tabId: target.id };
      let attached = false;
      try {
        await chromeApi.debugger.attach(debuggee, '1.3');
        attached = true;
        const captured = await chromeApi.debugger.sendCommand(debuggee, 'Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false
        });
        const contentBase64 = String(captured?.data || '').trim();
        if (!contentBase64) {
          throw browserError('Chrome returned an empty screenshot.', 'BROWSER_SCREENSHOT_EMPTY');
        }

        const safeId = String(command.id || 'screenshot')
          .replace(/[^a-z0-9._-]+/gi, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 120) || 'screenshot';
        const fileName = `browser-${safeId}.png`;
        const originalBytes = base64ByteLength(contentBase64);
        return {
          ok: true,
          url: target.url || null,
          title: target.title || '',
          screenshot: {
            fileName,
            mimeType: 'image/png',
            originalBytes
          },
          files: [{
            fileName,
            mimeType: 'image/png',
            encoding: 'base64',
            contentBase64,
            originalBytes
          }]
        };
      } finally {
        if (attached) await chromeApi.debugger.detach(debuggee).catch(() => {});
      }
    }

    async function execute(command, sourceTab, session) {
      await assertEnabled();
      let target = await targetForSession(session);

      if (command.action === 'open') {
        target = target?.id
          ? await chromeApi.tabs.update(target.id, { url: command.url })
          : await chromeApi.tabs.create({
              url: command.url,
              active: false,
              windowId: sourceTab.windowId,
              openerTabId: sourceTab.id,
              index: Number(sourceTab.index || 0) + 1
            });
        target = await ensureTargetGroup(target);
        await saveBrowserTarget(session, target.id);
      }

      if (!target?.id) {
        throw browserError('Call browser.open first.', 'BROWSER_TARGET_NOT_OPEN');
      }

      target = await waitForTargetReady(target.id);
      if (command.action === 'screenshot') {
        const screenshot = await captureTargetScreenshot(target, command);
        return { ...screenshot, action: command.action, target: 'target-1' };
      }

      await ensureTargetScript(target);
      if (command.action === 'open' || command.action === 'observe') {
        const observation = await observeTarget(target);
        return { ...observation, action: command.action, target: 'target-1' };
      }

      const request = command.action === 'click'
        ? {
            type: 'ITERA_BROWSER_TARGET_CLICK',
            handle: command.handle,
            revision: command.revision
          }
        : {
            type: 'ITERA_BROWSER_TARGET_TYPE',
            handle: command.handle,
            revision: command.revision,
            text: command.text
          };
      const result = await sendTabMessage(target.id, request);
      if (!result?.ok) {
        throw browserError(
          result?.error || `browser.${command.action} failed.`,
          result?.code || 'BROWSER_ACTION_FAILED'
        );
      }
      return { ...result, action: command.action, target: 'target-1' };
    }

    function resultText(command, result) {
      return [
        'ITERA_BROWSER_RESULT_V1',
        `id: ${command.id}`,
        `action: ${command.action}`,
        `status: ${result.ok === false ? 'failed' : 'success'}`,
        JSON.stringify(publicResult(result), null, 2),
        'END_ITERA_BROWSER_RESULT'
      ].join('\n');
    }

    function reportAudit(session, command, result) {
      callApi('/api/events', {
        method: 'POST',
        body: {
          ...session,
          type: 'extension.browser.action',
          payload: {
            commandId: command.id,
            action: command.action,
            ok: result.ok !== false,
            url: result.url || command.url || null,
            code: result.code || null
          },
          source: { type: 'extension-next' }
        }
      }).catch(() => null);
    }

    async function deliverResult(sourceTabId, session, command, result) {
      const delivery = await sendTabMessage(sourceTabId, {
        type: 'ITERA_NEXT_DELIVER_TEXT',
        expectedSession: session,
        text: resultText(command, result),
        files: Array.isArray(result?.files) ? result.files : [],
        autoSubmit: true,
        confirmNeedles: ['ITERA_BROWSER_RESULT_V1', `id: ${command.id}`],
        sendTimeoutMs: deliverySendTimeoutMs,
        confirmTimeoutMs: 10_000
      }, { timeoutMs: deliverySendTimeoutMs + 15_000 });
      if (!delivery?.ok || delivery.submitted !== true) {
        throw browserError(
          delivery?.error || 'Browser result delivery failed.',
          'BROWSER_RESULT_DELIVERY_FAILED'
        );
      }
      return delivery;
    }

    async function handleDetectedCommandBlocks(message = {}, sender = {}) {
      const session = sessionIdentity(message.session || {});
      const sourceTab = sender.tab;
      const blocks = (Array.isArray(message.blocks) ? message.blocks : [])
        .filter((block) => block?.rawText);
      if (!session || !sourceTab?.id) {
        throw browserError('Browser command source session is unavailable.', 'BROWSER_SOURCE_UNAVAILABLE');
      }

      return enqueue(session, async () => {
        const outcomes = [];
        for (const block of blocks) {
          const command = parseCommand(block.rawText);
          const key = `${session.providerId}\n${session.sessionKey}\n${command.id}`;
          const payloadText = JSON.stringify(command);
          const previous = (await callRecords())[key];

          if (previous && previous.payloadText !== payloadText) {
            throw browserError(
              `Browser command id conflict: ${command.id}.`,
              'BROWSER_COMMAND_ID_CONFLICT'
            );
          }
          if (previous?.delivered) {
            outcomes.push({ ok: true, duplicate: true, commandId: command.id });
            continue;
          }

          let result = previous?.result;
          if (!result || command.action === 'screenshot') {
            try {
              result = await execute(command, sourceTab, session);
            } catch (error) {
              result = {
                ok: false,
                error: error.message,
                code: error.code || 'BROWSER_ACTION_FAILED'
              };
            }
            const storedResult = publicResult(result);
            await saveCallRecord(key, { payloadText, result: storedResult, delivered: false });
            reportAudit(session, command, storedResult);
          }

          const delivery = await deliverResult(sourceTab.id, session, command, result);
          await saveCallRecord(key, { payloadText, result: publicResult(result), delivered: true });
          outcomes.push({ ok: result.ok !== false, commandId: command.id, delivery });
        }
        return {
          ok: outcomes.every((item) => item.ok !== false),
          outcomes
        };
      });
    }

    return Object.freeze({
      browserTabs,
      closeBrowserTabs,
      handleDetectedCommandBlocks,
      permissionGranted,
      permissionOrigins
    });
  }

  return Object.freeze({ create });
});
