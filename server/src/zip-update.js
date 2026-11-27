'use strict';

const path = require('node:path');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const { HttpError, sha256 } = require('./util');

const SIMPLE_START = ['ITERA', 'UPDATE_V1'].join('_');
const SIMPLE_END = ['END', 'ITERA_UPDATE'].join('_');
const BLOCK_BEGIN = '---' + 'BEGIN' + '---';
const BLOCK_END = '---' + 'END' + '---';
const JSON_SCHEMA = ['itera', 'change', 'v1'].join('.');

const MAX_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const MAX_PACKAGE_TEXT_BYTES = 3 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 300;

function readUInt16(buffer, offset, label) {
  if (offset < 0 || offset + 2 > buffer.length) throw new HttpError(422, `Invalid zip structure near ${label}.`, undefined, 'ZIP_INVALID');
  return buffer.readUInt16LE(offset);
}

function readUInt32(buffer, offset, label) {
  if (offset < 0 || offset + 4 > buffer.length) throw new HttpError(422, `Invalid zip structure near ${label}.`, undefined, 'ZIP_INVALID');
  return buffer.readUInt32LE(offset);
}

function bufferSlice(buffer, start, end, label) {
  if (start < 0 || end < start || end > buffer.length) throw new HttpError(422, `Invalid zip range for ${label}.`, undefined, 'ZIP_INVALID');
  return buffer.subarray(start, end);
}

function normalizeZipEntryName(name) {
  const value = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(value);
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..') return null;
  return normalized;
}

function decodeEntryName(buffer, flags) {
  return buffer.toString((flags & 0x0800) ? 'utf8' : 'utf8');
}

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new HttpError(422, 'Could not find zip end-of-central-directory record.', undefined, 'ZIP_EOCD_MISSING');
}

function inflateEntry(method, data, expectedBytes, entryName) {
  if (expectedBytes > MAX_ENTRY_BYTES) {
    throw new HttpError(413, `Zip entry is too large: ${entryName}`, { entryName, expectedBytes }, 'ZIP_ENTRY_TOO_LARGE');
  }

  if (method === 0) return data;
  if (method === 8) {
    const inflated = zlib.inflateRawSync(data);
    if (inflated.length > MAX_ENTRY_BYTES) {
      throw new HttpError(413, `Inflated zip entry is too large: ${entryName}`, { entryName, bytes: inflated.length }, 'ZIP_ENTRY_TOO_LARGE');
    }
    return inflated;
  }

  throw new HttpError(422, `Unsupported zip compression method ${method} for ${entryName}.`, undefined, 'ZIP_METHOD_UNSUPPORTED');
}

function parseZipEntries(zipBuffer) {
  const buffer = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer || []);
  if (buffer.length < 22) throw new HttpError(422, 'Zip file is too small.', undefined, 'ZIP_TOO_SMALL');
  if (buffer.length > MAX_ZIP_BYTES) throw new HttpError(413, 'Zip file exceeds max size.', undefined, 'ZIP_TOO_LARGE');

  const eocdOffset = findEndOfCentralDirectory(buffer);
  const diskNumber = readUInt16(buffer, eocdOffset + 4, 'eocd.diskNumber');
  const centralDisk = readUInt16(buffer, eocdOffset + 6, 'eocd.centralDisk');
  if (diskNumber !== 0 || centralDisk !== 0) throw new HttpError(422, 'Multi-disk zip files are not supported.', undefined, 'ZIP_MULTI_DISK_UNSUPPORTED');

  const entryCount = readUInt16(buffer, eocdOffset + 10, 'eocd.entryCount');
  const centralSize = readUInt32(buffer, eocdOffset + 12, 'eocd.centralSize');
  const centralOffset = readUInt32(buffer, eocdOffset + 16, 'eocd.centralOffset');

  if (entryCount > MAX_ZIP_ENTRIES) throw new HttpError(413, 'Zip contains too many entries.', { entryCount }, 'ZIP_TOO_MANY_ENTRIES');
  if (centralOffset + centralSize > buffer.length) throw new HttpError(422, 'Zip central directory points outside the file.', undefined, 'ZIP_INVALID');

  const entries = [];
  let cursor = centralOffset;

  for (let index = 0; index < entryCount; index += 1) {
    if (readUInt32(buffer, cursor, 'central.signature') !== 0x02014b50) {
      throw new HttpError(422, 'Invalid zip central directory header.', { index }, 'ZIP_INVALID');
    }

    const flags = readUInt16(buffer, cursor + 8, 'central.flags');
    const method = readUInt16(buffer, cursor + 10, 'central.method');
    const compressedSize = readUInt32(buffer, cursor + 20, 'central.compressedSize');
    const uncompressedSize = readUInt32(buffer, cursor + 24, 'central.uncompressedSize');
    const nameLength = readUInt16(buffer, cursor + 28, 'central.nameLength');
    const extraLength = readUInt16(buffer, cursor + 30, 'central.extraLength');
    const commentLength = readUInt16(buffer, cursor + 32, 'central.commentLength');
    const localOffset = readUInt32(buffer, cursor + 42, 'central.localOffset');

    if (flags & 0x0001) throw new HttpError(422, 'Encrypted zip entries are not supported.', undefined, 'ZIP_ENCRYPTED_UNSUPPORTED');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new HttpError(422, 'Zip64 entries are not supported yet.', undefined, 'ZIP64_UNSUPPORTED');
    }

    const rawName = decodeEntryName(bufferSlice(buffer, cursor + 46, cursor + 46 + nameLength, 'central.name'), flags);
    const entryName = normalizeZipEntryName(rawName);

    cursor += 46 + nameLength + extraLength + commentLength;

    if (!entryName || entryName.endsWith('/')) continue;

    if (readUInt32(buffer, localOffset, 'local.signature') !== 0x04034b50) {
      throw new HttpError(422, `Invalid zip local header for ${entryName}.`, undefined, 'ZIP_INVALID');
    }

    const localNameLength = readUInt16(buffer, localOffset + 26, 'local.nameLength');
    const localExtraLength = readUInt16(buffer, localOffset + 28, 'local.extraLength');
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bufferSlice(buffer, dataOffset, dataOffset + compressedSize, `entry ${entryName}`);
    const data = inflateEntry(method, compressed, uncompressedSize, entryName);

    if (uncompressedSize !== 0xffffffff && data.length !== uncompressedSize) {
      throw new HttpError(422, `Zip entry size mismatch: ${entryName}`, { expected: uncompressedSize, actual: data.length }, 'ZIP_SIZE_MISMATCH');
    }

    entries.push({
      path: entryName,
      method,
      compressedBytes: compressedSize,
      bytes: data.length,
      sha256: sha256(data),
      data,
    });
  }

  return entries;
}

function stripFence(value) {
  const text = String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const match = text.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```\s*$/);
  return match ? match[1].trim() : text;
}

function lineIsMarker(line, marker) {
  return String(line || '').trim() === marker;
}

function headerValue(headers, names) {
  for (const name of names) if (headers[name]) return headers[name];
  return '';
}

function parseJsonPackage(text) {
  try {
    const parsed = JSON.parse(stripFence(text));
    if (parsed?.schema === JSON_SCHEMA) return parsed;
    if (parsed?.changePackage?.schema === JSON_SCHEMA) return parsed.changePackage;
    if (parsed?.package?.schema === JSON_SCHEMA) return parsed.package;
    if (parsed?.envelope?.schema === JSON_SCHEMA) return parsed.envelope;
  } catch {}
  return null;
}

function parsePackageChunk(lines, startIndex, endIndex) {
  const local = lines.slice(startIndex + 1, endIndex);
  let firstFile = -1;

  for (let index = 0; index < local.length; index += 1) {
    if (/^FILE\s+\S+\s+(replace|patch|create|delete|write)\s*$/.test(local[index])) {
      firstFile = index;
      break;
    }
  }

  if (firstFile < 0) return null;

  const headers = {};
  for (let index = 0; index < firstFile; index += 1) {
    const match = local[index].match(/^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/);
    if (match) headers[match[1].toLowerCase()] = match[2];
  }

  const payloadId = headerValue(headers, ['id', 'payloadid', 'changeid']);
  const projectId = headerValue(headers, ['project', 'projectid']);
  const summary = headerValue(headers, ['summary']);
  if (!payloadId || !projectId || !summary) return null;

  const changes = [];
  let cursor = firstFile;

  while (cursor < local.length) {
    const fileMatch = local[cursor].match(/^FILE\s+(\S+)\s+(replace|patch|create|delete|write)\s*$/);
    if (!fileMatch) {
      cursor += 1;
      continue;
    }

    const filePath = fileMatch[1];
    const mode = fileMatch[2];
    cursor += 1;

    while (cursor < local.length && local[cursor].trim() === '') cursor += 1;
    if (!lineIsMarker(local[cursor], BLOCK_BEGIN)) return null;
    cursor += 1;

    const content = [];
    while (cursor < local.length && !lineIsMarker(local[cursor], BLOCK_END)) {
      content.push(local[cursor]);
      cursor += 1;
    }

    if (!lineIsMarker(local[cursor], BLOCK_END)) return null;
    cursor += 1;

    const change = { path: filePath, mode };
    if (mode !== 'delete') change.content = content.join('\n');
    changes.push(change);
  }

  if (!changes.length) return null;

  return {
    schema: JSON_SCHEMA,
    payloadId,
    changeId: payloadId,
    projectId,
    summary,
    version: headers.version || undefined,
    notes: headers.notes || undefined,
    changes,
  };
}

function parseSimplePackage(text) {
  const lines = stripFence(text).split('\n');
  const starts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lineIsMarker(lines[index], SIMPLE_START)) starts.push(index);
  }

  for (let s = starts.length - 1; s >= 0; s -= 1) {
    const start = starts[s];
    for (let end = lines.length - 1; end > start; end -= 1) {
      if (!lineIsMarker(lines[end], SIMPLE_END)) continue;
      const parsed = parsePackageChunk(lines, start, end);
      if (parsed) return parsed;
      break;
    }
  }

  return null;
}

function parseUpdatePackageText(text) {
  return parseJsonPackage(text) || parseSimplePackage(text);
}

function looksTextLikeCandidate(text) {
  return text.includes(JSON_SCHEMA) || (text.includes(SIMPLE_START) && text.includes(SIMPLE_END));
}

function entryCandidateScore(entry) {
  const name = entry.path.toLowerCase();
  let score = 0;
  if (/(^|\/)(itera-)?update(\.|-|_|$)/.test(name)) score += 20;
  if (/(^|\/)package\.(json|txt|md)$/.test(name)) score += 8;
  if (/\.(json|txt|md)$/.test(name)) score += 4;
  score -= Math.min(10, name.split('/').length - 1);
  return score;
}

function findUpdatePackageInEntries(entries) {
  const candidates = [...entries]
    .filter((entry) => entry.bytes > 0 && entry.bytes <= MAX_PACKAGE_TEXT_BYTES)
    .filter((entry) => !entry.data.includes(0))
    .sort((a, b) => entryCandidateScore(b) - entryCandidateScore(a));

  const inspected = [];

  for (const entry of candidates) {
    const text = entry.data.toString('utf8');
    if (!looksTextLikeCandidate(text)) {
      inspected.push({ path: entry.path, bytes: entry.bytes, accepted: false, reason: 'markers-not-found' });
      continue;
    }

    const envelope = parseUpdatePackageText(text);
    if (envelope) {
      return {
        envelope,
        packageEntry: {
          path: entry.path,
          bytes: entry.bytes,
          sha256: entry.sha256,
        },
        inspected,
      };
    }

    inspected.push({ path: entry.path, bytes: entry.bytes, accepted: false, reason: 'parse-failed' });
  }

  throw new HttpError(422, 'No itera update package was found inside the zip.', { inspected: inspected.slice(0, 40) }, 'ZIP_UPDATE_NOT_FOUND');
}

async function downloadZip(urlValue, options = {}) {
  const maxBytes = Number(options.maxBytes || MAX_ZIP_BYTES);
  const url = new URL(String(urlValue || ''));
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Only http/https zip URLs are supported.', undefined, 'ZIP_URL_UNSUPPORTED');

  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(Number(options.timeoutMs || 30000)),
  });

  if (!response.ok) throw new HttpError(422, `Could not download zip: HTTP ${response.status}`, undefined, 'ZIP_DOWNLOAD_FAILED');

  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > maxBytes) throw new HttpError(413, 'Remote zip exceeds max size.', { declaredLength, maxBytes }, 'ZIP_TOO_LARGE');

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.length > maxBytes) throw new HttpError(413, 'Downloaded zip exceeds max size.', { bytes: buffer.length, maxBytes }, 'ZIP_TOO_LARGE');

  return buffer;
}

async function loadZipBuffer(body = {}) {
  if (body.url) {
    const buffer = await downloadZip(body.url, { maxBytes: Number(body.maxBytes || MAX_ZIP_BYTES), timeoutMs: body.timeoutMs });
    return { buffer, input: { kind: 'url', url: String(body.url), bytes: buffer.length } };
  }

  throw new HttpError(400, 'Zip input requires url.', undefined, 'ZIP_INPUT_REQUIRED');
}

async function loadZipUpdatePackage(body = {}) {
  const loaded = await loadZipBuffer(body);
  const entries = parseZipEntries(loaded.buffer);
  const found = findUpdatePackageInEntries(entries);

  return {
    envelope: found.envelope,
    sources: {},
    info: {
      input: loaded.input,
      zipSha256: sha256(loaded.buffer),
      entryCount: entries.length,
      packageEntry: found.packageEntry,
      inspected: found.inspected.slice(0, 20),
    },
  };
}

async function loadZipUpdatePackageFromBuffer(buffer, options = {}) {
  const entries = parseZipEntries(buffer);
  const found = findUpdatePackageInEntries(entries);
  return {
    envelope: found.envelope,
    sources: {},
    info: {
      input: { kind: options.inputKind || 'buffer', bytes: Buffer.byteLength(buffer) },
      zipSha256: sha256(buffer),
      entryCount: entries.length,
      packageEntry: found.packageEntry,
      inspected: found.inspected.slice(0, 20),
    },
  };
}

module.exports = {
  loadZipUpdatePackage,
  loadZipUpdatePackageFromBuffer,
  parseUpdatePackageText,
  parseZipEntries,
};