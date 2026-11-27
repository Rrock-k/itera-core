(function (root, factory) {
  'use strict';

  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraContextRequestParser = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const START = 'ITERA_CONTEXT_REQUEST_V1';
  const END = 'END_ITERA_CONTEXT_REQUEST';
  const COMMAND_ID_PATTERN = /^\d{3,}-[A-Za-z0-9][A-Za-z0-9._-]{1,115}$/;

  function normalize(value) {
    return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  }

  function stripFence(value) {
    const text = normalize(value);
    const match = text.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```\s*$/);
    return match ? normalize(match[1]) : text;
  }

  function lineIs(line, marker) {
    return String(line || '').trim() === marker;
  }

  function applyRequestField(request, key, value) {
    const normalizedKey = String(key || '').toLowerCase();
    const normalizedValue = String(value || '').trim();

    if (normalizedKey === 'id' || normalizedKey === 'requestid') request.id = normalizedValue;
    else if (normalizedKey === 'project' || normalizedKey === 'projectid') request.project = normalizedValue;
    else if (normalizedKey === 'workspace' || normalizedKey === 'workspaceid') request.workspace = normalizedValue;
    else if (normalizedKey === 'delivery') request.delivery = normalizedValue;
    else if (normalizedKey === 'fallback') request.fallback = normalizedValue;
    else if (normalizedKey === 'autosubmit') request.autoSubmit = normalizedValue.toLowerCase() === 'true';
    else if (normalizedKey === 'maxchars') {
      const maxChars = Number.parseInt(normalizedValue, 10);
      if (Number.isFinite(maxChars) && maxChars > 0) request.maxChars = maxChars;
    }
    else if (normalizedKey === 'paths' || normalizedKey === 'files') {
      request.paths = parseInlineList(normalizedValue);
    } else if (normalizedKey === 'include') {
      request.include = parseInlineList(normalizedValue);
    }
  }

  function parseInlineList(value) {
    const text = String(value || '').trim();
    if (!text) return [];
    return text
      .split(/,\s*|\s+-\s+|\s+/)
      .map((item) => item.replace(/^-+/, '').trim())
      .filter(Boolean);
  }

  function isCommandId(value) {
    return COMMAND_ID_PATTERN.test(String(value || '').trim());
  }

  function finalizeRequest(request) {
    if (!request.id) request.id = '000-ctx-' + Date.now();
    if (!isCommandId(request.id)) return null;
    if (!request.project) request.project = 'itera';
    return request;
  }

  function parseLineRequestText(text) {
    const lines = normalize(text).split('\n');
    const start = lines.findIndex((line) => lineIs(line, START));
    const end = lines.findIndex((line, index) => index > start && lineIs(line, END));
    if (start < 0 || end < 0 || end <= start) return null;

    const request = { paths: [] };
    let activeList = null;

    for (let i = start + 1; i < end; i++) {
      const rawLine = lines[i];
      const line = rawLine.trim();
      if (!line) continue;

      const listItem = line.match(/^-\s*(.+)$/);
      if (listItem && activeList) {
        request[activeList].push(listItem[1].trim());
        continue;
      }

      const field = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
      if (!field) {
        activeList = null;
        continue;
      }

      const key = field[1];
      const value = field[2] || '';
      const normalizedKey = key.toLowerCase();

      if ((normalizedKey === 'paths' || normalizedKey === 'files' || normalizedKey === 'include') && !value.trim()) {
        activeList = normalizedKey === 'include' ? 'include' : 'paths';
        if (!Array.isArray(request[activeList])) request[activeList] = [];
        continue;
      }

      activeList = null;
      applyRequestField(request, key, value);
    }

    return finalizeRequest(request);
  }

  function parseCompactRequestText(text) {
    const normalized = normalize(text);
    const start = normalized.indexOf(START);
    const end = normalized.indexOf(END, start + START.length);
    if (start < 0 || end < 0 || end <= start) return null;

    const body = normalized.slice(start + START.length, end).trim();
    const request = { paths: [] };

    const tokenPattern = /\b(id|requestId|project|projectId|workspace|workspaceId|delivery|fallback|autoSubmit|maxChars|paths|files|include)\s*:/gi;
    const matches = [];
    let match;
    while ((match = tokenPattern.exec(body))) {
      matches.push({ key: match[1], index: match.index, valueStart: tokenPattern.lastIndex });
    }
    if (!matches.length) return finalizeRequest(request);

    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      const next = matches[i + 1];
      const value = body.slice(current.valueStart, next ? next.index : body.length).trim();
      applyRequestField(request, current.key, value);
    }

    return finalizeRequest(request);
  }

  function parseRequestText(value) {
    const text = stripFence(value);
    const parsedLine = parseLineRequestText(text);
    if (parsedLine) return parsedLine;
    return parseCompactRequestText(text);
  }

  return {
    START,
    END,
    normalize,
    parseInlineList,
    parseCompactRequestText,
    parseRequestText,
    stripFence,
    isCommandId
  };
});
