'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { HttpError, nowIso, randomDigits, randomHex, readJson, safeEqual, writeJsonAtomic } = require('./util');

// Itera extensions carry fixed manifest keys, so their ids are stable across
// browser profiles. Auto-pairing trusts the browser-set Origin header: web
// pages cannot forge chrome-extension origins, and local processes can already
// read data/auth.json directly — so handing the token to exactly these
// extensions keeps the same trust boundary with zero steps.
//
// That argument only holds for callers on Gate's own loopback origin: an
// arbitrary HTTP client sets any Origin it likes, so pairing must never be
// reachable from outside. server/src/public-surface.js keeps it off the public
// surface, and this file must not be the only thing standing between a tunnel
// visitor and the master token.
const DEFAULT_TRUSTED_EXTENSION_IDS = Object.freeze([
  'gnnaibonndknjoppklgddgcgoahfnfkd',
  'enlfgojohbolnmbfbgpbphnokfhfppbc'
]);

function trustedExtensionIds(env = process.env) {
  const extra = String(env.ITERA_TRUSTED_EXTENSION_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return [...new Set([...DEFAULT_TRUSTED_EXTENSION_IDS, ...extra])];
}

class AuthManager {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'auth.json');
    this.state = null;
    this.attempts = [];
  }

  get pairingCode() { return this.state?.pairingCode || ''; }
  get isPaired() { return Boolean(this.state?.pairedAt); }

  async init() {
    this.state = await readJson(this.filePath, null);
    if (!this.state?.token || !this.state?.pairingCode) {
      this.state = {
        token: randomHex(32),
        pairingCode: randomDigits(6),
        createdAt: nowIso(),
        pairedAt: null,
        extensionIds: []
      };
      await writeJsonAtomic(this.filePath, this.state);
    }
    return this;
  }

  isAuthorized(header) {
    if (!this.state?.token || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return safeEqual(this.state.token, header.slice(7));
  }

  assertAuthorized(header) {
    if (!this.isAuthorized(header)) throw new HttpError(401, 'Pair the extension with the local server first.', undefined, 'UNAUTHORIZED');
  }

  // Short-lived signatures for preview links (constitution §18): the API
  // token itself must never appear in a page URL.

  runtimeSignature(payload) {
    if (!this.state?.token) throw new HttpError(500, 'Auth state is not initialized.', undefined, 'AUTH_NOT_READY');
    return crypto.createHmac('sha256', `${this.state.token}:runtime-v1`).update(String(payload)).digest('hex').slice(0, 32);
  }

  async autoPair(originHeader) {
    const origin = String(originHeader || '').trim().toLowerCase();
    const match = origin.match(/^chrome-extension:\/\/([a-p]{32})$/);
    if (!match || !trustedExtensionIds().includes(match[1])) {
      throw new HttpError(403, 'Auto-pairing is only available to the itera extension.', undefined, 'AUTO_PAIR_ORIGIN_INVALID');
    }
    if (!this.state.extensionIds.includes(match[1])) this.state.extensionIds.push(match[1]);
    this.state.pairedAt = this.state.pairedAt || nowIso();
    await writeJsonAtomic(this.filePath, this.state);
    return { token: this.state.token, pairedAt: this.state.pairedAt, method: 'auto-origin' };
  }

  async pair(code, extensionId) {
    const cutoff = Date.now() - 60_000;
    this.attempts = this.attempts.filter((time) => time > cutoff);
    if (this.attempts.length >= 10) throw new HttpError(429, 'Too many pairing attempts. Try again in one minute.', undefined, 'PAIR_RATE_LIMIT');
    if (String(code || '').trim() !== this.state.pairingCode) {
      this.attempts.push(Date.now());
      throw new HttpError(403, 'Incorrect pairing code.', undefined, 'PAIR_CODE_INVALID');
    }
    if (extensionId && !this.state.extensionIds.includes(extensionId)) this.state.extensionIds.push(String(extensionId).slice(0, 200));
    this.state.pairedAt = nowIso();
    this.state.pairingCode = randomDigits(6);
    await writeJsonAtomic(this.filePath, this.state);
    return { token: this.state.token, pairedAt: this.state.pairedAt, nextPairingCode: this.state.pairingCode };
  }
}

module.exports = { AuthManager };