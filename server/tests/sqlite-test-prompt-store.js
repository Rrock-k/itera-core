'use strict';

const crypto = require('node:crypto');

const PROMPT_DELIVERY_KEEP = 1000;

function cleanWorkspaceId(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('workspaceId is required.');
  return text;
}

function cleanPromptDeliveryLimit(value, fallback = 50) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), 200));
}

class SqliteTestPromptStore {
  constructor(sqliteOwner) {
    this.sqliteOwner = sqliteOwner;
    this.db = null;
  }

  async init() {
    if (!this.sqliteOwner || typeof this.sqliteOwner.requireDb !== 'function') {
      throw new Error('SqliteTestPromptStore requires the test-only SQLite owner.');
    }
    this.db = this.sqliteOwner.requireDb();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS prompt_bodies (
        hash TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        chars INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prompt_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        session_key TEXT,
        trigger_id TEXT NOT NULL,
        pack TEXT NOT NULL,
        blocks_json TEXT NOT NULL,
        chars INTEGER NOT NULL,
        budget_chars INTEGER,
        over_budget INTEGER NOT NULL DEFAULT 0,
        body_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'rendered',
        contract_version TEXT,
        detail_json TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prompt_deliveries_workspace_id_id
      ON prompt_deliveries(workspace_id, id);
      CREATE INDEX IF NOT EXISTS idx_prompt_deliveries_body_hash
      ON prompt_deliveries(body_hash);
    `);
    return this;
  }

  async close() {}

  promptDeliveryFromRow(row = {}) {
    let blocks = [];
    let detail = null;
    try { blocks = JSON.parse(row.blocks_json || '[]'); } catch { blocks = []; }
    try { detail = row.detail_json ? JSON.parse(row.detail_json) : null; } catch { detail = null; }
    return {
      id: Number(row.id),
      workspaceId: row.workspace_id,
      sessionKey: row.session_key || null,
      trigger: row.trigger_id,
      pack: row.pack,
      blocks,
      chars: Number(row.chars || 0),
      budgetChars: row.budget_chars === null || row.budget_chars === undefined ? null : Number(row.budget_chars),
      overBudget: Number(row.over_budget || 0) === 1,
      bodyHash: row.body_hash,
      status: row.status,
      contractVersion: row.contract_version || null,
      detail,
      at: row.at
    };
  }

  async recordPromptDelivery({
    workspaceId,
    sessionKey = null,
    trigger,
    pack,
    blocks = [],
    chars = null,
    budgetChars = null,
    overBudget = false,
    text = '',
    status = 'rendered',
    contractVersion = null,
    detail = null
  } = {}) {
    const safeWorkspaceId = cleanWorkspaceId(workspaceId);
    const safeTrigger = String(trigger || '').trim();
    const safePack = String(pack || '').trim();
    if (!safeTrigger) throw new Error('prompt delivery trigger is required.');
    if (!safePack) throw new Error('prompt delivery pack is required.');
    const body = String(text || '');
    const hash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    const at = new Date().toISOString();
    const safeBlocks = (Array.isArray(blocks) ? blocks : []).map((block) => ({
      id: String(block?.id || '').slice(0, 80),
      chars: Number(block?.chars || 0)
    }));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO prompt_bodies (hash, text, chars, created_at) VALUES (?, ?, ?, ?)')
        .run(hash, body, body.length, at);
      const result = this.db.prepare(`
        INSERT INTO prompt_deliveries (
          workspace_id, session_key, trigger_id, pack, blocks_json, chars,
          budget_chars, over_budget, body_hash, status, contract_version, detail_json, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        safeWorkspaceId,
        sessionKey ? String(sessionKey).slice(0, 240) : null,
        safeTrigger.slice(0, 80),
        safePack.slice(0, 80),
        JSON.stringify(safeBlocks),
        Number.isFinite(Number(chars)) && chars !== null ? Number(chars) : body.length,
        budgetChars === null || budgetChars === undefined ? null : Number(budgetChars),
        overBudget === true ? 1 : 0,
        hash,
        String(status || 'rendered').slice(0, 40),
        contractVersion ? String(contractVersion).slice(0, 40) : null,
        detail ? JSON.stringify(detail).slice(0, 4000) : null,
        at
      );
      this.db.prepare(`
        DELETE FROM prompt_deliveries
        WHERE workspace_id = ? AND id NOT IN (
          SELECT id FROM prompt_deliveries WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
        )
      `).run(safeWorkspaceId, safeWorkspaceId, PROMPT_DELIVERY_KEEP);
      this.db.prepare('DELETE FROM prompt_bodies WHERE hash NOT IN (SELECT DISTINCT body_hash FROM prompt_deliveries)').run();
      this.db.exec('COMMIT');
      return this.promptDeliveryFromRow(
        this.db.prepare('SELECT * FROM prompt_deliveries WHERE id = ?').get(Number(result.lastInsertRowid))
      );
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async listPromptDeliveries({ workspaceId = null, limit, before } = {}) {
    const safeLimit = cleanPromptDeliveryLimit(limit);
    const beforeId = Math.max(0, Number(before) || 0);
    const conditions = [];
    const params = [];
    if (workspaceId) {
      conditions.push('workspace_id = ?');
      params.push(cleanWorkspaceId(workspaceId));
    }
    if (beforeId > 0) {
      conditions.push('id < ?');
      params.push(beforeId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM prompt_deliveries ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    const pageRows = rows.slice(0, safeLimit);
    const lastRow = pageRows[pageRows.length - 1] || null;
    return {
      items: pageRows.map((row) => this.promptDeliveryFromRow(row)),
      limit: safeLimit,
      hasMore,
      nextBefore: hasMore && lastRow ? Number(lastRow.id) : null
    };
  }

  async latestPromptDeliveryDetail(workspaceId, sessionKey, key) {
    const safeKey = String(key || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(safeKey)) throw new Error('detail key is invalid.');
    const safeSessionKey = String(sessionKey || '').trim();
    if (!safeSessionKey) return null;
    const row = this.db.prepare(`
      SELECT json_extract(detail_json, ?) AS value
      FROM prompt_deliveries
      WHERE workspace_id = ? AND session_key = ? AND json_extract(detail_json, ?) IS NOT NULL
      ORDER BY id DESC LIMIT 1
    `).get(`$.${safeKey}`, cleanWorkspaceId(workspaceId), safeSessionKey, `$.${safeKey}`);
    return row ? row.value : null;
  }

  async latestPromptContractVersion(workspaceId, sessionKey) {
    const safeSessionKey = String(sessionKey || '').trim();
    if (!safeSessionKey) return null;
    const row = this.db.prepare(`
      SELECT contract_version AS version
      FROM prompt_deliveries
      WHERE workspace_id = ? AND session_key = ? AND pack IN ('boot', 'reference') AND contract_version IS NOT NULL
      ORDER BY id DESC LIMIT 1
    `).get(cleanWorkspaceId(workspaceId), safeSessionKey);
    return row ? row.version : null;
  }

  async getPromptBody(hash) {
    const safeHash = String(hash || '').trim();
    if (!/^[a-f0-9]{64}$/.test(safeHash)) return null;
    const row = this.db.prepare('SELECT * FROM prompt_bodies WHERE hash = ?').get(safeHash);
    return row
      ? { hash: row.hash, text: row.text, chars: Number(row.chars || 0), createdAt: row.created_at }
      : null;
  }
}

module.exports = { SqliteTestPromptStore };
