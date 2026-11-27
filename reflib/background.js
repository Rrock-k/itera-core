'use strict';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'REFLIB_CAPTURE_VISIBLE') {
    const windowId = sender.tab && sender.tab.windowId;
    chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
      const error = chrome.runtime.lastError;
      if (error) {
        sendResponse({ ok: false, error: error.message });
        return;
      }
      sendResponse({ ok: true, dataUrl });
    });
    return true;
  }

  if (message.type === 'REFLIB_OPEN_LIBRARY') {
    chrome.tabs.create({ url: chrome.runtime.getURL('library.html') }, () => {
      const error = chrome.runtime.lastError;
      sendResponse(error ? { ok: false, error: error.message } : { ok: true });
    });
    return true;
  }

  if (message.type === 'REFLIB_EMBED_FONTS') {
    embedFonts(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REFLIB_CAPTURE_STYLES') {
    captureStyles(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REFLIB_SAVE_REFERENCE') {
    saveReference(message.reference)
      .then((reference) => sendResponse({ ok: true, reference }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REFLIB_LIST_REFERENCES') {
    listReferences()
      .then((references) => sendResponse({ ok: true, references }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REFLIB_GET_CAPSULE') {
    getCapsule(String(message.id || ''))
      .then((capsule) => sendResponse({ ok: true, capsule }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REFLIB_DELETE_REFERENCE') {
    deleteReference(String(message.id || ''))
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

const MAX_STYLESHEETS = 40;
const MAX_CSS_CHARS = 2000000;
const MAX_CAPTURE_CSS_CHARS = 8000000;
const MAX_FONT_FILES = 24;
const MAX_FONT_FILE_BYTES = 1200000;
const MAX_FONT_TOTAL_BYTES = 4000000;
const REFERENCE_INDEX_KEY = 'reflib.references.v4';
const MAX_REFERENCES = 160;
const CAPSULE_DB_NAME = 'reflib-capsules-v4';
const CAPSULE_STORE_NAME = 'capsules';

async function saveReference(reference) {
  if (!reference || reference.schemaVersion !== 4 || !reference.id || !reference.capsule) {
    throw new Error('Invalid Reflib v4 reference.');
  }

  const metadata = { ...reference };
  const capsule = metadata.capsule;
  delete metadata.capsule;
  await putCapsule(reference.id, capsule);

  const stored = await storageGet(REFERENCE_INDEX_KEY, []);
  const references = (Array.isArray(stored) ? stored : []).filter((item) => item && item.id !== reference.id && item.schemaVersion === 4);
  references.unshift(metadata);
  const retained = references.slice(0, MAX_REFERENCES);
  const evicted = references.slice(MAX_REFERENCES);
  await storageSet({ [REFERENCE_INDEX_KEY]: retained });
  await Promise.all(evicted.map((item) => deleteCapsule(item.id)));
  return metadata;
}

async function listReferences() {
  const stored = await storageGet(REFERENCE_INDEX_KEY, []);
  return (Array.isArray(stored) ? stored : []).filter((item) => item && item.schemaVersion === 4);
}

async function getCapsule(id) {
  if (!id) return null;
  const record = await withCapsuleStore('readonly', (store) => requestResult(store.get(id)));
  return record && record.capsule ? record.capsule : null;
}

async function putCapsule(id, capsule) {
  await withCapsuleStore('readwrite', (store) => requestResult(store.put({ id, capsule, updatedAt: new Date().toISOString() })));
}

async function deleteCapsule(id) {
  if (!id) return;
  await withCapsuleStore('readwrite', (store) => requestResult(store.delete(id)));
}

async function deleteReference(id) {
  if (!id) return;
  await deleteCapsule(id);
  const stored = await storageGet(REFERENCE_INDEX_KEY, []);
  const references = (Array.isArray(stored) ? stored : []).filter((item) => item && item.id !== id && item.schemaVersion === 4);
  await storageSet({ [REFERENCE_INDEX_KEY]: references });
}

function withCapsuleStore(mode, operation) {
  return openCapsuleDatabase().then((database) => new Promise((resolve, reject) => {
    const transaction = database.transaction(CAPSULE_STORE_NAME, mode);
    const store = transaction.objectStore(CAPSULE_STORE_NAME);
    let result;
    Promise.resolve(operation(store)).then((value) => {
      result = value;
    }).catch(reject);
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error || new Error('Capsule transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('Capsule transaction was aborted.'));
  }));
}

function openCapsuleDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CAPSULE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(CAPSULE_STORE_NAME)) database.createObjectStore(CAPSULE_STORE_NAME, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open the capsule database.'));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function storageGet(key, fallback) {
  return new Promise((resolve) => {
    chrome.storage.local.get({ [key]: fallback }, (items) => resolve(items[key]));
  });
}

function storageSet(items) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(items, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

async function embedFonts(message) {
  const sourceUrl = String(message.sourceUrl || '');
  const usedFamilies = new Set((message.usedFamilies || []).map(normalizeFamily).filter(Boolean));
  const stylesheetUrls = Array.from(new Set((message.stylesheetUrls || []).map((url) => safeHttpUrl(url, sourceUrl)).filter(Boolean)))
    .slice(0, MAX_STYLESHEETS);
  const cssSources = [{ css: String(message.inlineFontCss || '').slice(0, MAX_CSS_CHARS), baseUrl: sourceUrl }];

  const stylesheets = await Promise.all(stylesheetUrls.map(async (url) => {
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
      if (!response.ok) return null;
      return { css: (await response.text()).slice(0, MAX_CSS_CHARS), baseUrl: url };
    } catch (_error) {
      return null;
    }
  }));
  cssSources.push(...stylesheets.filter(Boolean));

  const faces = [];
  for (const source of cssSources) {
    for (const block of extractFontFaceBlocks(source.css)) {
      const face = parseFontFace(block, source.baseUrl);
      if (!face || (usedFamilies.size && !usedFamilies.has(normalizeFamily(face.family)))) continue;
      faces.push(face);
    }
  }

  const uniqueFaces = dedupeFaces(faces);
  let totalBytes = 0;
  let embeddedFiles = 0;
  const embeddedRules = [];

  for (const face of uniqueFaces) {
    if (embeddedFiles >= MAX_FONT_FILES || totalBytes >= MAX_FONT_TOTAL_BYTES) break;
    const embeddedSources = [];

    for (const source of face.sources) {
      if (embeddedFiles >= MAX_FONT_FILES || totalBytes >= MAX_FONT_TOTAL_BYTES) break;
      try {
        const response = await fetch(source.url, { credentials: 'omit', cache: 'force-cache' });
        if (!response.ok) continue;
        const buffer = await response.arrayBuffer();
        if (!buffer.byteLength || buffer.byteLength > MAX_FONT_FILE_BYTES) continue;
        if (totalBytes + buffer.byteLength > MAX_FONT_TOTAL_BYTES) continue;

        const contentType = response.headers.get('content-type') || fontMimeType(source.url);
        embeddedSources.push({ dataUrl: toDataUrl(buffer, contentType), format: source.format });
        totalBytes += buffer.byteLength;
        embeddedFiles += 1;
      } catch (_error) {
        // Keep saving the reference even when one font resource is unavailable.
      }
    }

    if (embeddedSources.length) embeddedRules.push(serializeFontFace(face, embeddedSources));
  }

  return {
    css: embeddedRules.join('\n'),
    fileCount: embeddedFiles,
    byteCount: totalBytes
  };
}

async function captureStyles(message) {
  const sourceUrl = String(message.sourceUrl || '');
  const stylesheetUrls = Array.from(new Set((message.stylesheetUrls || [])
    .map((url) => safeHttpUrl(url, sourceUrl))
    .filter(Boolean)))
    .slice(0, MAX_STYLESHEETS);
  const responses = await Promise.all(stylesheetUrls.map(async (url) => {
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
      if (!response.ok) return null;
      return { url, css: await response.text() };
    } catch (_error) {
      return null;
    }
  }));

  let totalChars = 0;
  const styles = [];
  for (const result of responses) {
    if (!result || totalChars >= MAX_CAPTURE_CSS_CHARS) continue;
    const css = result.css.slice(0, Math.min(MAX_CSS_CHARS, MAX_CAPTURE_CSS_CHARS - totalChars));
    if (!css) continue;
    styles.push({ url: result.url, css });
    totalChars += css.length;
  }

  return { styles };
}

function extractFontFaceBlocks(css) {
  const text = String(css || '');
  const blocks = [];
  const pattern = /@font-face\s*\{/gi;
  let match;

  while ((match = pattern.exec(text))) {
    let depth = 1;
    let index = pattern.lastIndex;
    while (index < text.length && depth > 0) {
      if (text[index] === '{') depth += 1;
      if (text[index] === '}') depth -= 1;
      index += 1;
    }
    if (depth === 0) blocks.push(text.slice(match.index, index));
    pattern.lastIndex = index;
  }

  return blocks;
}

function parseFontFace(block, baseUrl) {
  const body = String(block || '').replace(/^@font-face\s*\{/i, '').replace(/}\s*$/, '');
  const family = readDescriptor(body, 'font-family').replace(/^['"]|['"]$/g, '').trim();
  const src = readDescriptor(body, 'src');
  if (!family || !src) return null;

  const sources = [];
  const sourcePattern = /url\(\s*(['"]?)(.*?)\1\s*\)\s*(?:format\(\s*(['"]?)(.*?)\3\s*\))?/gi;
  let match;
  while ((match = sourcePattern.exec(src))) {
    const url = safeHttpUrl(match[2], baseUrl);
    if (url) sources.push({ url, format: String(match[4] || '').trim() });
  }
  if (!sources.length) return null;

  return {
    family,
    sources,
    style: safeDescriptor(readDescriptor(body, 'font-style')),
    weight: safeDescriptor(readDescriptor(body, 'font-weight')),
    stretch: safeDescriptor(readDescriptor(body, 'font-stretch')),
    display: safeDescriptor(readDescriptor(body, 'font-display')),
    unicodeRange: safeUnicodeRange(readDescriptor(body, 'unicode-range'))
  };
}

function readDescriptor(body, name) {
  const pattern = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'i');
  const match = pattern.exec(body);
  return match ? match[1].trim() : '';
}

function serializeFontFace(face, sources) {
  const descriptors = [
    `font-family:${JSON.stringify(face.family)}`,
    `src:${sources.map((source) => `url(${JSON.stringify(source.dataUrl)})${source.format ? ` format(${JSON.stringify(source.format)})` : ''}`).join(',')}`
  ];
  if (face.style) descriptors.push(`font-style:${face.style}`);
  if (face.weight) descriptors.push(`font-weight:${face.weight}`);
  if (face.stretch) descriptors.push(`font-stretch:${face.stretch}`);
  if (face.display) descriptors.push(`font-display:${face.display}`);
  if (face.unicodeRange) descriptors.push(`unicode-range:${face.unicodeRange}`);
  return `@font-face{${descriptors.join(';')}}`;
}

function dedupeFaces(faces) {
  const seen = new Set();
  return faces.filter((face) => {
    const key = [face.family, face.style, face.weight, face.stretch, face.sources.map((source) => source.url).join('|')].join(':');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function safeHttpUrl(value, baseUrl) {
  try {
    const url = new URL(String(value || ''), baseUrl);
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch (_error) {
    return '';
  }
}

function normalizeFamily(value) {
  return String(value || '').replace(/^['"]|['"]$/g, '').trim().toLowerCase();
}

function safeDescriptor(value) {
  const descriptor = String(value || '').trim();
  return /^[a-z0-9 .-]+$/i.test(descriptor) ? descriptor : '';
}

function safeUnicodeRange(value) {
  const range = String(value || '').trim();
  return /^[u0-9a-f?,*\s-]+$/i.test(range) ? range : '';
}

function fontMimeType(url) {
  if (/\.woff2(?:$|[?#])/i.test(url)) return 'font/woff2';
  if (/\.woff(?:$|[?#])/i.test(url)) return 'font/woff';
  if (/\.otf(?:$|[?#])/i.test(url)) return 'font/otf';
  if (/\.ttf(?:$|[?#])/i.test(url)) return 'font/ttf';
  return 'application/octet-stream';
}

function toDataUrl(buffer, contentType) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 32768;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return `data:${contentType};base64,${btoa(binary)}`;
}
