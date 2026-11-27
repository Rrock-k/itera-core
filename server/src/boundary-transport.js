'use strict';

function http(url, options = {}) {
  return fetch(url, options);
}

module.exports = Object.freeze({ http });
