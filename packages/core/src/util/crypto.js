import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

import { coreError } from '../errors.js';

const encoder = new TextEncoder();

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return encoder.encode(String(value ?? ''));
}

function bytesToHex(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function randomBytes(length) {
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.getRandomValues !== 'function') {
    throw coreError(500, 'CRYPTO_UNAVAILABLE', 'A secure random source is not available.');
  }
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function nowIso() {
  return new Date().toISOString();
}

export function sha256(value) {
  return bytesToHex(nobleSha256(toBytes(value)));
}

export function randomHex(bytes = 16) {
  return bytesToHex(randomBytes(bytes));
}

export function randomId(prefix = '') {
  return `${prefix}${Date.now().toString(36)}-${randomHex(5)}`;
}

export function utf8ByteLength(value) {
  return encoder.encode(String(value ?? '')).length;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
}
