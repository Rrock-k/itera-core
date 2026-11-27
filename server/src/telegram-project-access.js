'use strict';

const { HttpError } = require('./util');

const TELEGRAM_PROJECT_ACCESS_KIND = 'telegram_project_access';

function telegramUserId(value = '') {
  const userId = String(value || '').trim();
  if (!/^\d+$/.test(userId)) {
    throw new HttpError(400, 'Telegram user ID must be numeric.', { userId }, 'TELEGRAM_USER_ID_INVALID');
  }
  return userId;
}

function normalizeTelegramProjectAccess(record = {}) {
  const userId = telegramUserId(record.telegramUserId);
  if (String(record.id || '').trim() !== userId) {
    throw new TypeError('Telegram project access id must equal telegramUserId.');
  }
  const createdAt = String(record.createdAt || '').trim();
  const updatedAt = String(record.updatedAt || '').trim();
  if (!createdAt || !updatedAt) {
    throw new TypeError('Telegram project access timestamps are required.');
  }
  return { id: userId, telegramUserId: userId, createdAt, updatedAt };
}

async function listTelegramProjectAccess(store, workspaceId) {
  const records = await store.listRecords(workspaceId, TELEGRAM_PROJECT_ACCESS_KIND);
  if (!Array.isArray(records)) {
    throw new TypeError('Store listRecords must return an array.');
  }
  return records
    .map(normalizeTelegramProjectAccess)
    .sort((left, right) => left.telegramUserId.localeCompare(right.telegramUserId, 'en', { numeric: true }));
}

async function telegramProjectAccessGranted(store, workspaceId, userId) {
  const targetUserId = telegramUserId(userId);
  return (await listTelegramProjectAccess(store, workspaceId))
    .some((record) => record.telegramUserId === targetUserId);
}

async function filterTelegramTaskWorkspaces(store, workspaces = [], authorization = {}) {
  if (!Array.isArray(workspaces)) throw new TypeError('Telegram task workspaces must be an array.');
  const list = workspaces;
  if (authorization.admin === true) return list;
  const userId = telegramUserId(authorization.user?.id);
  const decisions = await Promise.all(list.map(async (workspace) => ({
    workspace,
    allowed: await telegramProjectAccessGranted(store, workspace.id, userId)
  })));
  return decisions.filter((decision) => decision.allowed).map((decision) => decision.workspace);
}

async function applyTelegramProjectAccess(store, workspaceId, input = {}, actor = {}) {
  const op = String(input.op || '').trim().toLowerCase();
  if (!['grant', 'revoke'].includes(op)) {
    throw new HttpError(
      400,
      'Telegram project access op must be grant or revoke.',
      { op },
      'TELEGRAM_PROJECT_ACCESS_OP_INVALID'
    );
  }

  const targetUserId = telegramUserId(input.telegramUserId);
  const current = await listTelegramProjectAccess(store, workspaceId);
  const existing = current.find((record) => record.telegramUserId === targetUserId) || null;
  const now = new Date().toISOString();
  let next = current;
  let changed = false;

  if (op === 'grant' && !existing) {
    next = [
      ...current,
      normalizeTelegramProjectAccess({
        id: targetUserId,
        telegramUserId: targetUserId,
        createdAt: now,
        updatedAt: now
      })
    ];
    changed = true;
  } else if (op === 'revoke' && existing) {
    next = current.filter((record) => record.telegramUserId !== targetUserId);
    changed = true;
  }

  if (changed) {
    await store.setRecords(workspaceId, TELEGRAM_PROJECT_ACCESS_KIND, next);
    await store.emit(
      op === 'grant' ? 'telegram.project_access.granted' : 'telegram.project_access.revoked',
      {
        workspaceId,
        telegramUserId: targetUserId,
        actor
      }
    );
  }

  return {
    changed,
    op,
    telegramUserId: targetUserId,
    records: await listTelegramProjectAccess(store, workspaceId)
  };
}

module.exports = {
  TELEGRAM_PROJECT_ACCESS_KIND,
  applyTelegramProjectAccess,
  filterTelegramTaskWorkspaces,
  listTelegramProjectAccess,
  normalizeTelegramProjectAccess,
  telegramProjectAccessGranted,
  telegramUserId
};
