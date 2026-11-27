'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./util');

const DEFAULT_MAX_AGE_SECONDS = 24 * 60 * 60;
const MAX_INIT_DATA_CHARS = 16 * 1024;

function telegramUserIds(value = '') {
  const source = value instanceof Set || Array.isArray(value)
    ? [...value]
    : String(value || '').split(/[\s,;]+/);
  return new Set(source
    .map((item) => String(item || '').trim())
    .filter((item) => /^\d+$/.test(item)));
}

function telegramDataCheckString(initData = '') {
  const params = initData instanceof URLSearchParams
    ? initData
    : new URLSearchParams(String(initData || ''));
  return [...params.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function telegramWebAppHash(initData = '', botToken = '') {
  const token = String(botToken || '').trim();
  if (!token) return '';
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  return crypto.createHmac('sha256', secret)
    .update(telegramDataCheckString(initData))
    .digest('hex');
}

function secureHexEqual(left = '', right = '') {
  const first = String(left || '').trim().toLowerCase();
  const second = String(right || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(first) || !/^[a-f0-9]{64}$/.test(second)) return false;
  return crypto.timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));
}

function publicTelegramUser(user = {}) {
  return {
    id: String(user.id || ''),
    username: String(user.username || '').trim().slice(0, 64) || null,
    firstName: String(user.first_name || user.firstName || '').trim().slice(0, 128) || null,
    lastName: String(user.last_name || user.lastName || '').trim().slice(0, 128) || null,
    languageCode: String(user.language_code || user.languageCode || '').trim().slice(0, 16) || null,
    isPremium: user.is_premium === true || user.isPremium === true
  };
}

class TelegramWebAppAuth {
  constructor(options = {}) {
    this.botToken = String(options.botToken ?? process.env.ITERA_TELEGRAM_BOT_TOKEN ?? '').trim();
    this.adminUserIds = telegramUserIds(
      options.adminUserIds ?? process.env.ITERA_TELEGRAM_ADMIN_USER_IDS ?? ''
    );
    this.maxAgeSeconds = Math.max(
      60,
      Number(
        options.maxAgeSeconds
        ?? process.env.ITERA_TELEGRAM_AUTH_MAX_AGE_SECONDS
        ?? DEFAULT_MAX_AGE_SECONDS
      ) || DEFAULT_MAX_AGE_SECONDS
    );
    this.now = typeof options.now === 'function' ? options.now : Date.now;
  }

  authorize(rawInitData = '') {
    if (!this.botToken) {
      throw new HttpError(
        503,
        'Telegram WebApp auth is not configured.',
        undefined,
        'TELEGRAM_AUTH_NOT_CONFIGURED'
      );
    }

    const initData = String(rawInitData || '').trim();
    if (!initData || initData.length > MAX_INIT_DATA_CHARS) {
      throw new HttpError(
        401,
        'Telegram initData is missing or invalid.',
        undefined,
        'TELEGRAM_INIT_DATA_REQUIRED'
      );
    }

    const params = new URLSearchParams(initData);
    const providedHash = String(params.get('hash') || '').trim();
    const expectedHash = telegramWebAppHash(params, this.botToken);
    if (!secureHexEqual(providedHash, expectedHash)) {
      throw new HttpError(
        401,
        'Telegram initData signature is invalid.',
        undefined,
        'TELEGRAM_INIT_DATA_INVALID'
      );
    }

    const authDate = Number(params.get('auth_date') || 0);
    const nowSeconds = Math.floor(Number(this.now()) / 1000);
    if (!Number.isInteger(authDate) || authDate <= 0 || authDate > nowSeconds + 60) {
      throw new HttpError(
        401,
        'Telegram initData auth_date is invalid.',
        undefined,
        'TELEGRAM_AUTH_DATE_INVALID'
      );
    }
    if (nowSeconds - authDate > this.maxAgeSeconds) {
      throw new HttpError(
        401,
        'Telegram initData has expired.',
        undefined,
        'TELEGRAM_INIT_DATA_EXPIRED'
      );
    }

    let rawUser;
    try {
      rawUser = JSON.parse(String(params.get('user') || ''));
    } catch {
      throw new HttpError(
        401,
        'Telegram initData user is invalid.',
        undefined,
        'TELEGRAM_USER_INVALID'
      );
    }

    const user = publicTelegramUser(rawUser);
    if (!/^\d+$/.test(user.id)) {
      throw new HttpError(
        401,
        'Telegram user id is invalid.',
        undefined,
        'TELEGRAM_USER_INVALID'
      );
    }

    return {
      ok: true,
      admin: this.adminUserIds.has(user.id),
      user,
      authDate,
      queryId: String(params.get('query_id') || '').trim().slice(0, 256) || null
    };
  }
}

module.exports = {
  TelegramWebAppAuth,
  publicTelegramUser,
  telegramDataCheckString,
  telegramUserIds,
  telegramWebAppHash
};
