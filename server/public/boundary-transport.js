'use strict';

(() => {
  if (globalThis.IteraBoundaryTransport) return;

  function http(url, options = {}) {
    return fetch(url, options);
  }

  globalThis.IteraBoundaryTransport = Object.freeze({ http });
})();
