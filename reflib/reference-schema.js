(function initReflibSchema(globalScope) {
  'use strict';

  const STORAGE_KEYS = Object.freeze({
    references: 'reflib.references.v4',
    settings: 'reflib.settings.v4'
  });

  const SCHEMA_VERSION = 4;
  const MAX_TEXT_CHARS = 12000;
  const MAX_REFERENCES = 160;

  function nowIso() {
    return new Date().toISOString();
  }

  function makeId(prefix) {
    const randomPart = Math.random().toString(36).slice(2, 10);
    const timePart = Date.now().toString(36);
    return `${prefix || 'ref'}_${timePart}_${randomPart}`;
  }

  function clampText(value, maxChars) {
    const text = String(value || '');
    return {
      value: text.slice(0, maxChars),
      charCount: text.length,
      truncated: text.length > maxChars
    };
  }

  function preserveText(value) {
    const text = String(value || '');
    return {
      value: text,
      charCount: text.length,
      truncated: false
    };
  }

  function normalizeTags(value) {
    if (Array.isArray(value)) {
      return value
        .map((tag) => String(tag || '').trim())
        .filter(Boolean)
        .map((tag) => tag.replace(/^#/, ''))
        .filter(Boolean)
        .slice(0, 24);
    }

    return String(value || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)
      .map((tag) => tag.replace(/^#/, ''))
      .filter(Boolean)
      .slice(0, 24);
  }

  function normalizeCollections(value) {
    const values = Array.isArray(value) ? value : String(value || '').split(',');
    return Array.from(new Set(values
      .map((collection) => String(collection || '').trim())
      .filter(Boolean)))
      .slice(0, 24);
  }

  function domainFromUrl(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (_error) {
      return '';
    }
  }

  function createReference(input) {
    const sourceUrl = String(input.sourceUrl || '');
    const createdAt = input.createdAt || nowIso();
    return {
      schemaVersion: SCHEMA_VERSION,
      id: input.id || makeId('ref'),
      createdAt,
      updatedAt: createdAt,
      collections: normalizeCollections(input.collections),
      tags: normalizeTags(input.tags),
      note: String(input.note || '').trim(),
      source: {
        url: sourceUrl,
        title: String(input.sourceTitle || ''),
        domain: input.sourceDomain || domainFromUrl(sourceUrl)
      },
      selection: input.selection || null,
      snapshot: input.snapshot || null,
      recordingSummary: input.recordingSummary || null,
      capsule: input.capsule || null
    };
  }

  function referenceCollections(reference) {
    if (!reference || typeof reference !== 'object') return [];
    const collections = normalizeCollections(reference.collections);
    if (collections.length) return collections;

    return [];
  }

  function summarizeReferences(references) {
    const list = Array.isArray(references) ? references : [];
    const collections = new Map();
    const domains = new Map();
    const tags = new Map();

    for (const reference of list) {
      const domain = reference.source && reference.source.domain ? reference.source.domain : 'unknown';
      for (const collection of referenceCollections(reference)) {
        collections.set(collection, (collections.get(collection) || 0) + 1);
      }
      domains.set(domain, (domains.get(domain) || 0) + 1);
      for (const tag of normalizeTags(reference.tags || [])) {
        tags.set(tag, (tags.get(tag) || 0) + 1);
      }
    }

    return {
      total: list.length,
      collections: Array.from(collections.entries()).sort(compareCountThenName),
      domains: Array.from(domains.entries()).sort(compareCountThenName),
      tags: Array.from(tags.entries()).sort(compareCountThenName)
    };
  }

  function compareCountThenName(a, b) {
    if (b[1] !== a[1]) return b[1] - a[1];
    return String(a[0]).localeCompare(String(b[0]));
  }

  const api = {
    STORAGE_KEYS,
    SCHEMA_VERSION,
    MAX_TEXT_CHARS,
    MAX_REFERENCES,
    nowIso,
    makeId,
    clampText,
    preserveText,
    normalizeTags,
    normalizeCollections,
    domainFromUrl,
    createReference,
    referenceCollections,
    summarizeReferences
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    globalScope.ReflibSchema = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
