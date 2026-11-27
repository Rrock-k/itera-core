(function (root, factory) {
  'use strict';

  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraReportQueue = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Constitution §13: the chat composer is a single shared resource.
  // Reports queue FIFO, merge into ONE user message, deliver only when the
  // chat is idle, survive recovery, never double-send.

  const REPORT_QUEUE_KEY = 'iteraReportQueueV1';
  const DELIVERED_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

  function stableTextHash(text) {
    const value = String(text || '');
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function safeString(value, limit = 300) {
    return String(value || '').trim().slice(0, limit);
  }

  function textByteLength(text) {
    const value = String(text || '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(value, 'utf8');
    return value.length;
  }

  function textToBytes(text) {
    const value = String(text || '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value);
    if (typeof Buffer !== 'undefined') return Uint8Array.from(Buffer.from(value, 'utf8'));
    const bytes = new Uint8Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      bytes[index] = value.charCodeAt(index) & 0xff;
    }
    return bytes;
  }

  function uint8ArrayToBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.slice(index, index + chunkSize));
    }
    return btoa(binary);
  }

  function safeFilePart(value, fallback = 'itera') {
    return String(value || fallback)
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || fallback;
  }

  function stripFileExtension(fileName = '') {
    const value = String(fileName || '').trim();
    const index = value.lastIndexOf('.');
    if (index <= 0) return value;
    return value.slice(0, index);
  }

  function pdfFileName(fileName = 'itera-report.pdf') {
    const stem = safeFilePart(stripFileExtension(fileName), 'itera-report');
    return `${stem}.pdf`;
  }

  function pdfAsciiText(value) {
    const input = String(value || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    let result = '';
    for (const char of input) {
      const codePoint = char.codePointAt(0);
      if (char === '\n' || char === '\t') {
        result += char;
      } else if (codePoint >= 32 && codePoint <= 126) {
        result += char;
      } else if (codePoint <= 0xFFFF) {
        result += `\\u${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
      } else {
        result += `\\u{${codePoint.toString(16).toUpperCase()}}`;
      }
    }
    return result;
  }

  function wrapPdfLine(line, maxChars = 96) {
    const value = String(line || '');
    if (!value) return [''];
    const result = [];
    let rest = value;
    while (rest.length > maxChars) {
      let splitAt = rest.lastIndexOf(' ', maxChars);
      if (splitAt < 40) splitAt = maxChars;
      result.push(rest.slice(0, splitAt));
      rest = rest.slice(splitAt).replace(/^\s+/, '');
    }
    result.push(rest);
    return result;
  }

  function pdfLiteral(value) {
    return String(value || '').replace(/[\\()]/g, '\\$&');
  }

  function pdfLinesFromText(text) {
    const lines = [];
    pdfAsciiText(text || '[empty report]').split('\n').forEach(function (line) {
      wrapPdfLine(line).forEach(function (wrapped) {
        lines.push(wrapped);
      });
    });
    return lines.length ? lines : ['[empty report]'];
  }

  function buildPdfContentStream(lines) {
    const commands = [
      'BT',
      '/F1 9 Tf',
      '12 TL',
      '54 750 Td'
    ];
    (lines || []).forEach(function (line, index) {
      commands.push(`${index === 0 ? '' : 'T* '}(${pdfLiteral(line)}) Tj`);
    });
    commands.push('ET');
    return commands.join('\n');
  }

  function textToPdfPayload(text) {
    const lines = pdfLinesFromText(text);
    const linesPerPage = 57;
    const pages = [];
    for (let index = 0; index < lines.length; index += linesPerPage) {
      pages.push(lines.slice(index, index + linesPerPage));
    }

    const pageCount = Math.max(1, pages.length);
    const catalogId = 1;
    const pagesId = 2;
    const fontId = 3;
    const pageStartId = 4;
    const contentStartId = pageStartId + pageCount;
    const objectCount = contentStartId + pageCount - 1;
    const objects = new Array(objectCount + 1);
    const kids = [];

    for (let index = 0; index < pageCount; index += 1) {
      const pageId = pageStartId + index;
      const contentId = contentStartId + index;
      kids.push(`${pageId} 0 R`);
      const stream = buildPdfContentStream(pages[index] || ['']);
      objects[pageId] = [
        '<<',
        '/Type /Page',
        `/Parent ${pagesId} 0 R`,
        '/MediaBox [0 0 612 792]',
        `/Resources << /Font << /F1 ${fontId} 0 R >> >>`,
        `/Contents ${contentId} 0 R`,
        '>>'
      ].join(' ');
      objects[contentId] = `<< /Length ${textByteLength(stream)} >>\nstream\n${stream}\nendstream`;
    }

    objects[catalogId] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objects[pagesId] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>`;
    objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

    const parts = ['%PDF-1.4\n% Itera report attachment\n'];
    const offsets = [0];
    let offset = textByteLength(parts[0]);
    for (let objectId = 1; objectId <= objectCount; objectId += 1) {
      offsets[objectId] = offset;
      const objectText = `${objectId} 0 obj\n${objects[objectId]}\nendobj\n`;
      parts.push(objectText);
      offset += textByteLength(objectText);
    }

    const xrefStart = offset;
    const xrefLines = [
      `xref\n0 ${objectCount + 1}`,
      '0000000000 65535 f '
    ];
    for (let objectId = 1; objectId <= objectCount; objectId += 1) {
      xrefLines.push(`${String(offsets[objectId]).padStart(10, '0')} 00000 n `);
    }
    parts.push(`${xrefLines.join('\n')}\n`);
    parts.push(`trailer\n<< /Size ${objectCount + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

    const bytes = textToBytes(parts.join(''));
    return {
      contentBase64: uint8ArrayToBase64(bytes),
      size: bytes.length
    };
  }

  function textToPdfAttachment(fileName, text, meta = {}) {
    const name = pdfFileName(fileName || 'itera-report.pdf');
    const header = [
      meta.header || 'ITERA_REPORT_PDF_ATTACHMENT',
      meta.originalFile ? `originalFile: ${meta.originalFile}` : '',
      meta.id ? `id: ${meta.id}` : '',
      'note: Non-ASCII characters are escaped as \\uXXXX or \\u{XXXXX} so this PDF remains provider-safe.',
      '',
      String(text || '')
    ].filter((line) => line !== '').join('\n');
    const payload = textToPdfPayload(header);
    return {
      name,
      fileName: name,
      mimeType: 'application/pdf',
      encoding: 'base64',
      contentBase64: payload.contentBase64,
      size: payload.size
    };
  }

  function storageQuotaExceeded(error) {
    return /quota|QUOTA_BYTES|kQuotaBytes|storage quota/i.test(String(error?.message || error || ''));
  }

  function nowSafe() {
    try {
      return Date.now();
    } catch {
      return 0;
    }
  }

  function createReportQueue({ storageGet, storageSet, now = () => Date.now() } = {}) {
    if (typeof storageGet !== 'function' || typeof storageSet !== 'function') {
      throw new Error('storageGet and storageSet functions are required');
    }

    // Serialize read-modify-write cycles (same failure mode as the operation
    // ledger: concurrent writers drop each other's updates).
    let chain = Promise.resolve();
    function locked(fn) {
      const queued = chain.then(fn);
      chain = queued.catch(() => {});
      return queued;
    }

    async function readItems() {
      const value = await storageGet([REPORT_QUEUE_KEY]);
      const items = value[REPORT_QUEUE_KEY];
      return Array.isArray(items) ? items : [];
    }

    async function writeItems(items) {
      await storageSet({ [REPORT_QUEUE_KEY]: Array.isArray(items) ? items : [] });
    }

    function pruneDelivered(items) {
      return (Array.isArray(items) ? items : [])
        .sort((a, b) => Number(a.enqueuedAt || 0) - Number(b.enqueuedAt || 0));
    }

    function normalizeFile(file = {}) {
      const name = safeString(file.name || file.fileName || '', 200);
      if (!name) return null;
      const size = Number(file.size || file.fileSize || 0) || 0;
      return {
        name,
        mimeType: safeString(file.mimeType || file.type || '', 100) || 'text/plain',
        content: typeof file.content === 'string' ? file.content : (typeof file.text === 'string' ? file.text : null),
        contentBase64: typeof file.contentBase64 === 'string' ? file.contentBase64 : null,
        size
      };
    }

    function normalizeReport(report = {}) {
      const text = String(report.text || '').trim();
      if (!text) throw new Error('Report text is required.');
      const kind = safeString(report.kind || 'report', 40) || 'report';
      const id = safeString(report.id || report.dedupeKey || '', 300) || `${kind}:${stableTextHash(text)}`;
      const files = (Array.isArray(report.files) ? report.files : []).map(normalizeFile).filter(Boolean);
      const confirmNeedles = (Array.isArray(report.confirmNeedles) ? report.confirmNeedles : [])
        .map((needle) => String(needle || '').trim())
        .filter(Boolean)
        .slice(0, 6);
      return {
        id,
        kind,
        title: safeString(report.title || '', 200) || null,
        projectId: safeString(report.projectId || '', 100) || null,
        workspaceId: safeString(report.workspaceId || '', 100) || null,
        // Constitution §6/§13: a report belongs to the chat session that
        // caused it and must never be delivered into another session's tab.
        sessionKey: safeString(report.sessionKey || '', 300) || null,
        sourceTabId: Number(report.sourceTabId || report.tabId || 0) || null,
        // Optional override so queue lifecycle merges into an existing
        // operation-ledger card instead of creating a parallel one.
        ledgerKey: safeString(report.ledgerKey || '', 300) || null,
        errorPackKey: safeString(report.errorPackKey || '', 500) || null,
        text,
        files,
        confirmNeedles,
        status: 'queued',
        attempts: 0,
        lastError: null,
        enqueuedAt: now(),
        updatedAt: now(),
        deliveredAt: null
      };
    }

    return {
      key: REPORT_QUEUE_KEY,

      // Enqueue a report. Same-id reports: a queued/sending one is refreshed
      // in place (latest text wins, FIFO position kept); a recently delivered
      // one suppresses the enqueue entirely.
      async enqueue(report = {}) {
        return locked(async () => {
          const next = normalizeReport(report);
          const items = await readItems();
          const existing = items.find((item) => item.id === next.id);

          if (existing && (existing.status === 'queued' || existing.status === 'sending')) {
            existing.text = next.text;
            // Files and needles travel with the text they were built from:
            // refreshing one without the others would deliver a new message
            // that still carries the previous enqueue's stale attachments.
            existing.files = next.files;
            existing.confirmNeedles = next.confirmNeedles;
            existing.title = next.title || existing.title;
            existing.sourceTabId = next.sourceTabId || existing.sourceTabId || null;
            existing.errorPackKey = next.errorPackKey || null;
            existing.updatedAt = now();
            await writeItems(pruneDelivered(items));
            return { ok: true, id: next.id, updated: true, item: existing };
          }

          if (
            existing &&
            existing.status === 'delivered' &&
            now() - Number(existing.deliveredAt || 0) < DELIVERED_DEDUPE_WINDOW_MS
          ) {
            return { ok: true, id: next.id, skipped: true, reason: 'recently-delivered' };
          }

          const filtered = existing ? items.filter((item) => item.id !== next.id) : items;
          filtered.push(next);
          await writeItems(pruneDelivered(filtered));
          return { ok: true, id: next.id, enqueued: true, item: next };
        });
      },

      // User notes are never deduped: every note the user writes matters.
      async enqueueUserNote(text, extra = {}) {
        const trimmed = String(text || '').trim();
        if (!trimmed) return { ok: false, error: 'Note text is required.' };
        return this.enqueue({
          id: `user_note:${now()}:${stableTextHash(trimmed)}`,
          kind: 'user_note',
          title: 'Заметка пользователя',
          sessionKey: extra.sessionKey || null,
          sourceTabId: extra.sourceTabId || null,
          text: trimmed
        });
      },

      // Atomically claim queued items, FIFO. When a sessionKey filter is
      // given (including explicit null), only that session's items are
      // claimed — one batch never mixes chat sessions. Claimed items move
      // to "sending"; a crash before resolve leaves them recoverable.
      async claimBatch(filter = undefined) {
        const hasSessionFilter = filter !== undefined && filter !== null && 'sessionKey' in filter;
        const wantedSessionKey = hasSessionFilter ? (filter.sessionKey || null) : undefined;
        return locked(async () => {
          const items = await readItems();
          const ts = now();
          const claimed = items.filter((item) => (
            item.status === 'queued' &&
            (wantedSessionKey === undefined || (item.sessionKey || null) === wantedSessionKey)
          ));
          if (!claimed.length) return { ok: true, items: [] };
          for (const item of claimed) {
            item.status = 'sending';
            item.attempts = Number(item.attempts || 0) + 1;
            item.lastError = null;
            item.updatedAt = ts;
          }
          await writeItems(items);
          return { ok: true, items: claimed.map((item) => ({ ...item })) };
        });
      },

      async markDelivered(ids = []) {
        return locked(async () => {
          const wanted = new Set(ids);
          const items = await readItems();
          const ts = now();
          for (const item of items) {
            if (!wanted.has(item.id)) continue;
            item.status = 'delivered';
            item.deliveredAt = ts;
            item.updatedAt = ts;
            item.lastError = null;
          }
          await writeItems(pruneDelivered(items));
          return { ok: true };
        });
      },

      // Failed delivery: back to "queued", FIFO position preserved.
      async markFailed(ids = [], error = '') {
        return locked(async () => {
          const wanted = new Set(ids);
          const items = await readItems();
          const ts = now();
          for (const item of items) {
            if (!wanted.has(item.id)) continue;
            item.status = 'queued';
            item.lastError = safeString(error, 500) || null;
            item.updatedAt = ts;
          }
          await writeItems(items);
          return { ok: true };
        });
      },

      // Recover items stuck in "sending" (service worker died mid-delivery).
      async recoverStuckSending(maxAgeMs = 3 * 60 * 1000) {
        return locked(async () => {
          const items = await readItems();
          const ts = now();
          let recovered = 0;
          for (const item of items) {
            if (item.status !== 'sending') continue;
            const previousError = safeString(item.lastError || '', 500);
            if (!previousError && ts - Number(item.updatedAt || 0) < maxAgeMs) continue;
            item.status = 'queued';
            item.lastError = previousError
              ? `recovered-from-failed-sending: ${previousError}`
              : 'recovered-from-stuck-sending';
            item.updatedAt = ts;
            recovered += 1;
          }
          if (recovered) await writeItems(items);
          return { ok: true, recovered };
        });
      },

      async cancel(id) {
        return locked(async () => {
          const items = await readItems();
          const next = items.filter((item) => item.id !== id || item.status === 'delivered');
          const removed = next.length !== items.length;
          if (removed) await writeItems(next);
          return { ok: true, removed };
        });
      },

      async state() {
        const items = await readItems();
        return {
          ok: true,
          queued: items.filter((item) => item.status === 'queued').length,
          sending: items.filter((item) => item.status === 'sending').length,
          delivered: items.filter((item) => item.status === 'delivered').length,
          items
        };
      }
    };
  }

  // Merge a claimed batch into ONE user message (constitution §13-14).
  // User notes are explicit operator intent, so they lead the merged message
  // and are never deduped; reports keep their claimed FIFO order after that.
  // Files are collected across all non-note reports and deduped by name.
  function mergeBatch(items = []) {
    const notes = [];
    const reportParts = [];
    const files = [];
    const seenNames = new Set();

    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;

      if (item.kind === 'user_note') {
        notes.push(item);
        continue;
      }

      if (item.text) reportParts.push(item.text);

      for (const file of Array.isArray(item.files) ? item.files : []) {
        if (!file?.name || seenNames.has(file.name)) continue;
        seenNames.add(file.name);
        files.push(file);
      }
    }

    const parts = [];
    if (notes.length) {
      parts.push([
        'ITERA_USER_NOTE_V1',
        ...notes.map((note) => note.text),
        'END_ITERA_USER_NOTE'
      ].join('\n'));
    }
    parts.push(...reportParts);

    if (files.length) {
      parts.push([
        'ITERA_BATCH_ATTACHMENTS_V1',
        `count: ${files.length}`,
        ...files.map((file, index) => `file${index + 1}: ${file.name}`),
        'END_ITERA_BATCH_ATTACHMENTS'
      ].join('\n'));
    }

    return { text: parts.join('\n\n'), files };
  }

  const GOOGLE_AI_KIND_MARKERS = {
    agent_start_prompt: 'ITERA_AGENT_START_PROMPT_V1',
    apply_report: 'ITERA_APPLY_REPORT_V1',
    auto_next_task: 'ITERA_AUTO_NEXT_TASK_V1',
    context_report: 'ITERA_CONTEXT_ATTACHMENT_V1',
    debug_context_response: 'ITERA_DEBUG_CONTEXT_RESPONSE_V1',
    debug_state: 'ITERA_DEBUG_STATE_V1',
    edit_report: 'ITERA_EDIT_REPORT_V1',
    task_queue_snapshot: 'ITERA_TASK_QUEUE_SNAPSHOT_V1',
    task_report: 'ITERA_TASKS_REPORT_V1',
    terminal_report: 'ITERA_TERMINAL_REPORT_V1',
    update_report: 'ITERA_UPDATE_REPORT_V1',
    user_note: 'ITERA_USER_NOTE_V1'
  };

  function oneLineValue(value, limit = 180) {
    return String(value || '')
      .trim()
      .replace(/^`+|`+$/g, '')
      .replace(/\s+/g, ' ')
      .slice(0, limit);
  }

  function firstProtocolMarker(text = '') {
    const match = String(text || '').match(/\bITERA_[A-Z0-9_]+_V1\b/);
    return match ? match[0] : '';
  }

  function keyedTextValue(text = '') {
    const keys = ['id', 'commandId', 'requestId', 'payloadId', 'changeId', 'taskId', 'generatedAt'];
    const value = String(text || '');
    for (const key of keys) {
      const regex = new RegExp(`^${key}:\\s*(.+)$`, 'mi');
      const match = value.match(regex);
      const found = oneLineValue(match?.[1] || '');
      if (found) return found;
    }
    return '';
  }

  function itemIdForIndex(item = {}) {
    const id = oneLineValue(item.id || item.dedupeKey || '', 180);
    const kindPrefix = oneLineValue(item.kind || '', 80).replace(/_report$/, '');
    if (id.startsWith('user_note:')) return '';
    if (kindPrefix === 'agent_start_prompt') {
      return id.startsWith(`${kindPrefix}:`) ? oneLineValue(id.slice(kindPrefix.length + 1), 180) : id;
    }

    const fromText = keyedTextValue(item.text);
    if (fromText) return fromText;
    if (!id) return '';

    if (kindPrefix && id.startsWith(`${kindPrefix}:`)) return oneLineValue(id.slice(kindPrefix.length + 1), 180);
    const dashedKindPrefix = kindPrefix.replace(/_/g, '-');
    if (dashedKindPrefix && id.startsWith(`${dashedKindPrefix}:`)) return oneLineValue(id.slice(dashedKindPrefix.length + 1), 180);
    return id;
  }

  function googleAiIndexLine(item = {}) {
    const kind = oneLineValue(item.kind || '', 80);
    const marker = kind === 'user_note'
      ? GOOGLE_AI_KIND_MARKERS.user_note
      : GOOGLE_AI_KIND_MARKERS[kind] || firstProtocolMarker(item.text) || 'ITERA_REPORT_V1';
    if (!marker) return '';
    if (marker === GOOGLE_AI_KIND_MARKERS.user_note) return marker;
    const id = itemIdForIndex(item);
    return id ? `${marker} ${id}` : marker;
  }

  function dedupeLines(lines = []) {
    const result = [];
    const seen = new Set();
    for (const line of lines) {
      const value = oneLineValue(line, 240);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
    return result;
  }

  function isPdfFile(file = {}) {
    const name = String(file.name || file.fileName || '').toLowerCase();
    const mimeType = String(file.mimeType || file.type || '').toLowerCase();
    return name.endsWith('.pdf') || mimeType === 'application/pdf';
  }

  function fileContentText(file = {}) {
    if (typeof file.content === 'string') return file.content;
    if (typeof file.text === 'string') return file.text;
    return null;
  }

  function pdfFileFromAttachment(file = {}, index = 0) {
    const originalName = safeString(file.name || file.fileName || `attachment-${index + 1}.txt`, 200) || `attachment-${index + 1}.txt`;
    if (isPdfFile(file) && typeof file.contentBase64 === 'string' && file.contentBase64.trim()) {
      const name = pdfFileName(originalName);
      return {
        name,
        fileName: name,
        mimeType: 'application/pdf',
        encoding: 'base64',
        contentBase64: file.contentBase64,
        size: Number(file.size || file.fileSize || 0) || 0
      };
    }

    const content = fileContentText(file);
    if (content !== null) {
      return textToPdfAttachment(pdfFileName(originalName), [
        'ITERA_REPORT_ATTACHMENT_PDF_V1',
        `originalFile: ${originalName}`,
        '',
        content
      ].join('\n'), {
        header: 'ITERA_REPORT_ATTACHMENT_PDF_V1',
        originalFile: originalName
      });
    }

    return textToPdfAttachment(pdfFileName(originalName), [
      'ITERA_REPORT_ATTACHMENT_PDF_V1',
      `originalFile: ${originalName}`,
      'status: original attachment was binary and not PDF',
      `mimeType: ${file.mimeType || file.type || 'application/octet-stream'}`,
      `size: ${Number(file.size || file.fileSize || 0) || 0}`,
      '',
      'The original binary file cannot be attached to Google AI Mode in this channel. The full report batch PDF is the source of truth for this delivery.'
    ].join('\n'), {
      header: 'ITERA_REPORT_ATTACHMENT_PDF_V1',
      originalFile: originalName
    });
  }

  function pdfFilesForGoogleAi(files = []) {
    const result = [];
    const seenNames = new Set();
    (Array.isArray(files) ? files : []).forEach(function (file, index) {
      const pdf = pdfFileFromAttachment(file, index);
      if (!pdf?.name) return;
      let name = pdf.name;
      if (seenNames.has(name)) {
        name = pdfFileName(`${stripFileExtension(name)}-${stableTextHash(`${name}:${index}`)}`);
        pdf.name = name;
        pdf.fileName = name;
      }
      seenNames.add(name);
      result.push(pdf);
    });
    return result;
  }

  function mergeBatchForGoogleAiMode(items = []) {
    const batch = mergeBatch(items);
    const indexLines = dedupeLines((Array.isArray(items) ? items : []).map(googleAiIndexLine));
    const visibleText = indexLines.join('\n') || 'ITERA_REPORT_BATCH_V1';
    const batchText = [
      'ITERA_REPORT_BATCH_PDF_V1',
      `items: ${(Array.isArray(items) ? items : []).length}`,
      `generatedAt: ${new Date().toISOString()}`,
      '',
      batch.text,
      'END_ITERA_REPORT_BATCH_PDF'
    ].join('\n');
    const batchPdf = textToPdfAttachment(`itera-report-batch-${stableTextHash(batchText)}.pdf`, batchText, {
      header: 'ITERA_REPORT_BATCH_PDF_V1'
    });
    const files = [batchPdf, ...pdfFilesForGoogleAi(batch.files)];
    return {
      text: visibleText,
      files,
      confirmNeedles: indexLines.slice(0, 6),
      googlePdfMode: true
    };
  }

  function mergeBatchText(items = []) {
    return mergeBatch(items).text;
  }

  // Fallback for drivers that cannot attach files: inline each file as a
  // marker-delimited block. Never use markdown fences here — nested fences
  // break provider rendering and then the protocol parser.
  // 'manifest-inline' context strategy: instead of pushing a huge snapshot
  // into a chat with no attachments (burning the model's context window),
  // describe the files and let the model pull what it needs.
  function buildContextManifestText({ requestId = 'context', files = [], totalChars = 0 } = {}) {
    const lines = (Array.isArray(files) ? files : [])
      .filter((file) => file && (file.path || file.name))
      .map((file) => {
        const size = Number(file.size ?? (typeof file.content === 'string' ? file.content.length : 0)) || 0;
        return `- ${file.path || file.name} (${(size / 1024).toFixed(1)} KB)`;
      });

    return [
      'ITERA_CONTEXT_MANIFEST_V1',
      `requestId: ${requestId}`,
      `files: ${lines.length} (~${Math.round(totalChars / 1024)} KB total — too large to inline into this chat)`,
      ...lines,
      'note: The content is NOT included. Request only the files you need with an ITERA_CONTEXT_REQUEST_V1 block (paths: 1-3 files per request); each will arrive inline.',
      'END_ITERA_CONTEXT_MANIFEST'
    ].join('\n');
  }

  function inlineFileFallbackText(files = []) {
    return (Array.isArray(files) ? files : [])
      .filter((file) => file?.name && typeof file.content === 'string')
      .map((file) => [
        'ITERA_INLINE_FILE_V1',
        `name: ${file.name}`,
        '---BEGIN---',
        file.content,
        '---END---',
        'END_ITERA_INLINE_FILE'
      ].join('\n'))
      .join('\n\n');
  }

  return {
    REPORT_QUEUE_KEY,
    buildContextManifestText,
    createReportQueue,
    inlineFileFallbackText,
    mergeBatch,
    mergeBatchForGoogleAiMode,
    mergeBatchText,
    stableTextHash,
    textToPdfAttachment
  };
});
