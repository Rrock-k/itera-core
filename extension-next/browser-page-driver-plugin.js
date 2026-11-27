(function (root) {
  'use strict';

  const host = root.IteraAutomationPlugins;
  const providerSession = root.IteraProviderSession;
  if (!host || !providerSession) throw new Error('Browser automation plugin dependencies are unavailable.');

  const providerIds = Object.freeze([
    'chatgpt',
    'google-aistudio',
    'deepseek'
  ]);
  const contentScriptFiles = Object.freeze([
    'boundary-transport.js',
    'provider-session.js',
    'provider-adapters.js',
    'provider-dom.js',
    'content.js'
  ]);

  function resolveSession(tab = {}) {
    const resolved = providerSession.chatSessionFromUrl?.(tab?.url, tab?.title || '');
    if (!resolved?.ok || resolved.conversation !== true || !providerIds.includes(resolved.providerId)) return null;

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
      url: resolved.url || tab?.url || ''
    };
  }

  host.register({
    id: 'browser-page-driver',
    label: 'Browser automation',
    version: '1',
    capabilities: [
      'automation.loop',
      'page.deliver',
      'page.inject',
      'page.observe',
      'page.scan',
      'session.resolve'
    ],
    providerIds,
    contentScriptFiles,
    matchesTab(tab = {}) {
      return Boolean(resolveSession(tab));
    },
    resolveSession,
    async start() {
      return true;
    },
    async stop() {
      return true;
    }
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
