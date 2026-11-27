'use strict';

(function bootstrapOptionalAutomationPlugins(root) {
  const host = root.IteraAutomationPlugins;
  if (!host) return;

  const bundles = [
    ['provider-session.js', 'browser-page-driver-plugin.js'],
    ['browser-tool-driver-plugin.js']
  ];

  for (const files of bundles) {
    try {
      importScripts(...files);
    } catch (error) {
      console.warn('[itera] optional automation plugin was not loaded:', error?.message || error);
    }
  }

})(globalThis);
