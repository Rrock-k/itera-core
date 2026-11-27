'use strict';

// DOM-снапшоты эвал-полигона.
//
// Расширение после каждой доставки в сессии, привязанной к воркспейсу с
// `eval: true`, присылает сюда текст транскрипта и состояние композера. Gate
// кладёт текст в существующий attachments-путь dataDir и эмитит событие —
// новых таблиц и нового хранилища у эвала нет.
//
// Флаг воркспейса — единственный допуск: с рабочих сессий DOM не собирается,
// поэтому запрос по неэвальному воркспейсу отклоняется, а не игнорируется
// молча.

const { saveContextAttachments } = require('./terminal-output');
const { HttpError, sha256 } = require('./util');

const MAX_SNAPSHOT_CHARS = 200_000;
const EVENT_TYPE = 'eval.dom.snapshot';

function cleanText(value = '', limit = MAX_SNAPSHOT_CHARS) {
  const text = String(value == null ? '' : value).replace(/\r\n/g, '\n');
  return text.length > limit ? `${text.slice(0, limit)}\n[eval snapshot truncated at ${limit} chars]` : text;
}

function cleanId(value = '', limit = 200) {
  return String(value == null ? '' : value).trim().slice(0, limit);
}

// Одна доставка может нести батч отчётов, поэтому снимок помнит все id батча,
// а deliveryId/commandId в событии — якорь батча (первый из них).
function cleanIdList(value = [], limit = 20) {
  return (Array.isArray(value) ? value : [value])
    .map((item) => cleanId(item))
    .filter(Boolean)
    .slice(0, limit);
}

function composerSummaryLines(composer = {}) {
  if (!composer || typeof composer !== 'object' || Array.isArray(composer)) return ['composer: (missing)'];
  return [
    `composer.ok: ${composer.ok === true}`,
    composer.reason ? `composer.reason: ${cleanId(composer.reason, 120)}` : '',
    composer.tagName ? `composer.tagName: ${cleanId(composer.tagName, 40)}` : '',
    `composer.contentEditable: ${composer.contentEditable === true}`,
    Number.isFinite(Number(composer.textLength)) ? `composer.textLength: ${Number(composer.textLength)}` : ''
  ].filter(Boolean);
}

// Полный HTML не хранится намеренно: текст транскрипта отвечает на все вопросы
// разбора, а HTML раздувает вложения на порядок.
function snapshotDocument(input = {}) {
  const transcript = cleanText(input.transcript);
  return [
    '# itera eval DOM snapshot',
    `workspaceId: ${input.workspaceId}`,
    `sessionScopeKey: ${input.sessionScopeKey}`,
    `providerId: ${input.providerId}`,
    `stage: ${input.stage}`,
    `confirmed: ${input.confirmed === true}`,
    input.deliveryId ? `deliveryId: ${input.deliveryId}` : '',
    input.commandId ? `commandId: ${input.commandId}` : '',
    input.url ? `url: ${input.url}` : '',
    input.title ? `title: ${input.title}` : '',
    `capturedAt: ${input.capturedAt}`,
    ...composerSummaryLines(input.composer),
    `composer.text: ${cleanText(input.composerText, 2000)}`,
    '',
    '## transcript',
    transcript
  ].filter(Boolean).join('\n');
}

async function saveEvalDomSnapshot({ store, workspace, route, sessionScopeKey, body = {} } = {}) {
  if (!store?.dataDir) throw new HttpError(500, 'Store dataDir is required for eval snapshots.', undefined, 'EVAL_SNAPSHOT_STORE_REQUIRED');
  if (workspace?.eval !== true) {
    throw new HttpError(
      403,
      `Workspace ${route?.workspaceId || '(unknown)'} is not an eval workspace; DOM snapshots are refused.`,
      { workspaceId: route?.workspaceId || null },
      'EVAL_WORKSPACE_REQUIRED'
    );
  }

  const transcript = cleanText(body.transcript);
  if (!transcript.trim()) {
    throw new HttpError(400, 'Eval DOM snapshot requires transcript text.', undefined, 'EVAL_SNAPSHOT_TRANSCRIPT_REQUIRED');
  }

  const stage = ['delivery', 'confirm'].includes(String(body.stage || '').trim())
    ? String(body.stage).trim()
    : 'delivery';
  const deliveryIds = cleanIdList(body.deliveryIds?.length ? body.deliveryIds : body.deliveryId);
  const commandIds = cleanIdList(body.commandIds?.length ? body.commandIds : body.commandId);
  const deliveryId = deliveryIds[0] || '';
  const commandId = commandIds[0] || '';
  const capturedAt = new Date().toISOString();
  const document = snapshotDocument({
    workspaceId: route.workspaceId,
    sessionScopeKey,
    providerId: cleanId(route.session?.providerId),
    stage,
    confirmed: body.confirmed === true,
    deliveryId,
    commandId,
    url: cleanId(body.url, 500),
    title: cleanId(body.title, 300),
    capturedAt,
    composer: body.composer,
    composerText: body.composerText,
    transcript
  });

  const buffer = Buffer.from(document, 'utf8');
  const hash = sha256(buffer);
  const snapshotId = `eval-dom-${sessionScopeKey}-${hash.slice(0, 12)}`;
  const [file] = await saveContextAttachments(store.dataDir, snapshotId, [{
    fileName: `${snapshotId}.txt`,
    mimeType: 'text/plain',
    contentBase64: buffer.toString('base64')
  }]);

  const payload = {
    workspaceId: route.workspaceId,
    sessionScopeKey,
    session: route.session,
    binding: route.binding,
    stage,
    confirmed: body.confirmed === true,
    deliveryId: deliveryId || null,
    commandId: commandId || null,
    deliveryIds,
    commandIds,
    fileRef: file.serverFile,
    hash,
    chars: document.length,
    transcriptChars: transcript.length,
    composerTextChars: cleanText(body.composerText, 2000).length,
    capturedAt
  };
  const event = await store.emit(EVENT_TYPE, payload);

  return { snapshotId, fileRef: file.serverFile, hash, chars: document.length, event };
}

module.exports = {
  EVAL_DOM_SNAPSHOT_EVENT: EVENT_TYPE,
  MAX_SNAPSHOT_CHARS,
  saveEvalDomSnapshot,
  snapshotDocument
};
