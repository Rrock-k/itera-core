(function (root) {
  'use strict';

  const host = root.IteraAutomationPlugins;
  if (!host) throw new Error('Browser tool plugin host is unavailable.');

  const providerHosts = new Set([
    'chatgpt.com',
    'chat.openai.com',
    'aistudio.google.com',
    'chat.deepseek.com'
  ]);

  function matchesTab(tab = {}) {
    try {
      const url = new URL(String(tab?.url || ''));
      return ['http:', 'https:'].includes(url.protocol) && !providerHosts.has(url.hostname);
    } catch {
      return false;
    }
  }

  host.register({
    id: 'browser-tool-driver',
    label: 'Browser tool',
    version: '1',
    capabilities: [
      'browser.open',
      'browser.observe',
      'browser.click',
      'browser.type',
      'browser.screenshot',
      'page.inject'
    ],
    providerIds: [],
    permissionOrigins: ['http://*/*', 'https://*/*'],
    contentScriptFiles: ['browser-target.js'],
    matchesTab,
    async start() {
      return true;
    },
    async stop() {
      return true;
    }
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
