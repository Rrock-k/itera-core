(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IteraAutomationPlugins = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const plugins = new Map();
  const runtimeState = new Map();

  function normalizedId(value = '') {
    return String(value || '').trim();
  }

  function normalizedCapabilities(value = []) {
    return [...new Set((Array.isArray(value) ? value : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean))].sort();
  }

  function normalizedProviderIds(value = []) {
    return [...new Set((Array.isArray(value) ? value : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean))].sort();
  }

  function normalizedPermissionOrigins(value = []) {
    return [...new Set((Array.isArray(value) ? value : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean))].sort();
  }

  function normalizedOrderedIds(value = []) {
    const seen = new Set();
    const result = [];
    for (const candidate of Array.isArray(value) ? value : []) {
      const id = String(candidate || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  }

  function publicPlugin(plugin = {}) {
    return {
      id: plugin.id,
      label: plugin.label,
      version: plugin.version,
      capabilities: [...plugin.capabilities],
      providerIds: [...plugin.providerIds],
      permissionOrigins: [...plugin.permissionOrigins],
      contentScriptFiles: [...plugin.contentScriptFiles]
    };
  }

  function register(candidate = {}) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Automation plugin must be an object.');
    }

    const id = normalizedId(candidate.id);
    if (!id) throw new Error('Automation plugin id is required.');
    if (plugins.has(id)) throw new Error(`Automation plugin already registered: ${id}`);

    const capabilities = normalizedCapabilities(candidate.capabilities);
    if (!capabilities.length) throw new Error(`Automation plugin ${id} must declare capabilities.`);

    const plugin = Object.freeze({
      ...candidate,
      id,
      label: String(candidate.label || id).trim() || id,
      version: String(candidate.version || '1').trim() || '1',
      capabilities,
      providerIds: normalizedProviderIds(candidate.providerIds),
      permissionOrigins: normalizedPermissionOrigins(candidate.permissionOrigins),
      contentScriptFiles: normalizedOrderedIds(candidate.contentScriptFiles)
    });

    plugins.set(id, plugin);
    runtimeState.set(id, {
      status: 'registered',
      startedAt: null,
      stoppedAt: null,
      error: null
    });
    return publicPlugin(plugin);
  }

  function unregister(id = '') {
    const key = normalizedId(id);
    const removed = plugins.delete(key);
    runtimeState.delete(key);
    return removed;
  }

  function hasCapability(plugin = {}, capability = '') {
    const wanted = normalizedId(capability);
    return Boolean(wanted && plugin.capabilities?.includes(wanted));
  }

  function isStarted(plugin = {}) {
    return runtimeState.get(plugin.id)?.status === 'started';
  }

  function capabilityAvailableWhileStopped(plugin = {}, capability = '') {
    const wanted = normalizedId(capability);
    if (wanted === 'session.resolve') return true;
    return plugin.id === 'browser-page-driver' && ['page.deliver', 'page.inject'].includes(wanted);
  }

  function list(options = {}) {
    const capability = normalizedId(options.capability);
    return [...plugins.values()]
      .filter((plugin) => !capability || hasCapability(plugin, capability))
      .map((plugin) => ({
        ...publicPlugin(plugin),
        runtime: { ...(runtimeState.get(plugin.id) || {}) }
      }));
  }

  function pluginForProvider(providerId = '', capability = '') {
    const provider = normalizedId(providerId);
    if (!provider) return null;
    return [...plugins.values()].find((plugin) => (
      (isStarted(plugin) || capabilityAvailableWhileStopped(plugin, capability)) &&
      plugin.providerIds.includes(provider) &&
      (!capability || hasCapability(plugin, capability))
    )) || null;
  }

  function pluginForTab(tab = {}, capability = '') {
    return [...plugins.values()].find((plugin) => {
      if (!isStarted(plugin) && !capabilityAvailableWhileStopped(plugin, capability)) return false;
      if (capability && !hasCapability(plugin, capability)) return false;
      if (typeof plugin.matchesTab !== 'function') return false;
      try {
        return plugin.matchesTab(tab) === true;
      } catch {
        return false;
      }
    }) || null;
  }

  function resolveSessionForTab(tab = {}) {
    const plugin = pluginForTab(tab, 'session.resolve');
    if (!plugin || typeof plugin.resolveSession !== 'function') return null;
    const session = plugin.resolveSession(tab);
    if (!session || typeof session !== 'object') return null;
    const started = isStarted(plugin);
    return {
      ...session,
      automationPluginId: plugin.id,
      automationPluginEnabled: started,
      automationCapabilities: started ? [...plugin.capabilities] : ['session.resolve']
    };
  }

  function contentScriptFilesForTab(tab = {}) {
    const plugin = pluginForTab(tab, 'page.inject');
    return plugin ? [...plugin.contentScriptFiles] : [];
  }

  async function start(id = '', context = {}) {
    const key = normalizedId(id);
    const plugin = plugins.get(key);
    if (!plugin) throw new Error(`Unknown automation plugin: ${key || '(missing)'}`);
    const current = runtimeState.get(key) || {};
    if (current.status === 'started') return { ...publicPlugin(plugin), runtime: { ...current } };

    try {
      if (typeof plugin.start === 'function') await plugin.start(context);
      const next = {
        status: 'started',
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        error: null
      };
      runtimeState.set(key, next);
      return { ...publicPlugin(plugin), runtime: { ...next } };
    } catch (error) {
      const next = {
        status: 'failed',
        startedAt: null,
        stoppedAt: null,
        error: error?.message || String(error)
      };
      runtimeState.set(key, next);
      throw error;
    }
  }

  async function startAll(context = {}) {
    const results = [];
    for (const plugin of plugins.values()) {
      try {
        results.push(await start(plugin.id, context));
      } catch (error) {
        results.push({
          ...publicPlugin(plugin),
          runtime: { ...(runtimeState.get(plugin.id) || {}), error: error?.message || String(error) }
        });
      }
    }
    return results;
  }

  async function stop(id = '', context = {}) {
    const key = normalizedId(id);
    const plugin = plugins.get(key);
    if (!plugin) return false;
    if (typeof plugin.stop === 'function') await plugin.stop(context);
    runtimeState.set(key, {
      status: 'stopped',
      startedAt: runtimeState.get(key)?.startedAt || null,
      stoppedAt: new Date().toISOString(),
      error: null
    });
    return true;
  }

  function capabilityAvailable(capability = '') {
    const wanted = normalizedId(capability);
    return Boolean(wanted && [...plugins.values()].some((plugin) => (
      isStarted(plugin) && hasCapability(plugin, wanted)
    )));
  }

  return Object.freeze({
    capabilityAvailable,
    contentScriptFilesForTab,
    hasCapability,
    list,
    pluginForProvider,
    pluginForTab,
    register,
    resolveSessionForTab,
    start,
    startAll,
    stop,
    unregister
  });
});
