'use strict';

(() => {
  const previous = globalThis.IteraBoundaryTransport;
  let previousAlive = false;
  try {
    previousAlive = previous?.runtimeGetURL?.('') === chrome.runtime.getURL('');
  } catch {}
  if (previousAlive) return;

  function runtimeGetURL(file = '') {
    return chrome.runtime.getURL(file);
  }

  function runtimeMessage(message = {}) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message || 'Extension runtime message failed.'));
          else resolve(response);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  // A content script that receives a message, returns `true` (async reply) but
  // never calls sendResponse leaves this callback pending forever with no
  // lastError. Without a timeout that hang propagates up into the auto loop and
  // wedges it permanently, so every tab message is bounded.
  const DEFAULT_TAB_MESSAGE_TIMEOUT_MS = 30_000;

  function tabMessage(tabId, message = {}, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_TAB_MESSAGE_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(
        () => finish(reject, new Error(`Extension tab message timed out after ${timeoutMs}ms.`)),
        timeoutMs
      );
      try {
        chrome.tabs.sendMessage(tabId, message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) finish(reject, new Error(error.message || 'Extension tab message failed.'));
          else finish(resolve, response);
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  function executeScript(tabId, files = []) {
    return chrome.scripting.executeScript({
      target: { tabId },
      files: Array.isArray(files) ? files : [files]
    });
  }

  // A service-worker fetch has no implicit timeout: if the Gate accepts the
  // socket but never responds, the await never settles and any caller in the
  // auto loop's critical section wedges it. Bound every request.
  const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

  function http(url, options = {}) {
    const { timeoutMs, ...fetchOptions } = options;
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_HTTP_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    return fetch(url, { ...fetchOptions, signal: fetchOptions.signal || controller.signal })
      .finally(() => clearTimeout(timer));
  }

  function extensionResource(file, options = {}) {
    const url = new URL(chrome.runtime.getURL(file));
    url.searchParams.set('t', String(Date.now()));
    return fetch(url.href, {
      cache: 'no-store',
      ...options
    });
  }

  function windowMessage(target, message = {}, targetOrigin = '*') {
    if (!target || typeof target.postMessage !== 'function') {
      throw new Error('Window message target is unavailable.');
    }
    target.postMessage(message, targetOrigin);
  }

  function websocket(url) {
    return new WebSocket(url);
  }

  globalThis.IteraBoundaryTransport = Object.freeze({
    executeScript,
    extensionResource,
    http,
    windowMessage,
    runtimeGetURL,
    runtimeMessage,
    tabMessage,
    websocket
  });
})();
