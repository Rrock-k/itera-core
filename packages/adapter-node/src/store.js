// StorePort на диске (JSON в data-томе). Портировано из server/src/store.js —
// канонический дом персистентности ядра: change-рекорды, пакеты, снапшоты
// base/proposed/diff, бэкапы, runtime-state (последнее применённое).
//
// Не входит: events (emit/eventsAfter) — это SSE-транспорт Gate, а не персистентность
// ядра, живёт на стороне Gate. HttpError заменён на portError (HTTP — забота Gate).

import fs from 'node:fs/promises';
import path from 'node:path';
import { portError } from '@itera/core';
import { ensureDir, readJson, safeFileName, writeJsonAtomic, writeTextAtomic } from './fs-util.js';

export class NodeStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.changesDir = path.join(dataDir, 'changes');
    this.backupsDir = path.join(dataDir, 'backups');
    this.runtimeStatePath = path.join(dataDir, 'runtime-state.json');
  }

  async init() {
    await Promise.all([ensureDir(this.changesDir), ensureDir(this.backupsDir)]);
    return this;
  }

  changeDir(id) { return path.join(this.changesDir, safeFileName(id)); }
  changeRecordPath(id) { return path.join(this.changeDir(id), 'record.json'); }
  packagePath(id) { return path.join(this.changeDir(id), 'package.json'); }
  sourcePath(id) { return path.join(this.changeDir(id), 'sources.json'); }
  snapshotPath(id, kind, relativePath) { return path.join(this.changeDir(id), 'snapshots', kind, ...relativePath.split('/')); }
  backupDir(id) { return path.join(this.backupsDir, safeFileName(id)); }

  // Контракт StorePort: createChange(record, { envelope, sources, artifacts }).
  async createChange(record, { envelope = {}, sources = {}, artifacts = [] } = {}) {
    await ensureDir(this.changeDir(record.id));
    await writeJsonAtomic(this.changeRecordPath(record.id), record);
    await writeJsonAtomic(this.packagePath(record.id), envelope);
    await writeJsonAtomic(this.sourcePath(record.id), sources);
    for (const artifact of artifacts) {
      if (artifact.baseExists) await writeTextAtomic(this.snapshotPath(record.id, 'base', artifact.path), artifact.baseContent, 0o600);
      if (artifact.proposedExists) await writeTextAtomic(this.snapshotPath(record.id, 'proposed', artifact.path), artifact.proposedContent, 0o600);
      await writeTextAtomic(this.snapshotPath(record.id, 'diff', `${artifact.path}.diff`), artifact.diff || '', 0o600);
    }
  }

  async saveChange(record) {
    await writeJsonAtomic(this.changeRecordPath(record.id), record);
    return record;
  }

  // Контракт: не бросает, отсутствие — null (HTTP-404 остаётся на Gate).
  async getChange(id) {
    return readJson(this.changeRecordPath(id), null);
  }

  async requireChange(id) {
    const record = await this.getChange(id);
    if (!record) throw portError('CHANGE_NOT_FOUND', `Unknown change: ${id}`);
    return record;
  }

  async readPackage(id) { return readJson(this.packagePath(id)); }

  async listChanges({ status, workspaceId, limit = 100 } = {}) {
    await ensureDir(this.changesDir);
    const entries = await fs.readdir(this.changesDir, { withFileTypes: true });
    const records = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const record = await readJson(path.join(this.changesDir, entry.name, 'record.json'), null);
      if (record && (!status || record.status === status) && (!workspaceId || recordWorkspaceId(record) === workspaceId)) {
        records.push(record);
      }
    }
    return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, Number(limit) || 100);
  }

  async findByPayloadId(payloadId) {
    const records = await this.listChanges({ limit: 10000 });
    return records.find((record) => record.payloadId === payloadId) || null;
  }

  async findByProjectPayloadId(projectId, payloadId) {
    const records = await this.listChanges({ limit: 10000 });
    return records.find((record) => record.projectId === projectId && record.payloadId === payloadId) || null;
  }

  async findByProjectWorkspacePayloadId(projectId, workspaceId, payloadId) {
    const records = await this.listChanges({ limit: 10000 });
    return records.find((record) => (
      record.projectId === projectId && record.workspaceId === workspaceId && record.payloadId === payloadId
    )) || null;
  }

  async readSnapshot(id, relativePath, kind) {
    const filePath = kind === 'diff'
      ? this.snapshotPath(id, 'diff', `${relativePath}.diff`)
      : this.snapshotPath(id, kind, relativePath);
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async createBackup(backup, files) {
    const dir = this.backupDir(backup.id);
    await ensureDir(dir);
    await writeJsonAtomic(path.join(dir, 'metadata.json'), backup);
    for (const file of files) {
      if (!file.baseExists) continue;
      const content = await this.readSnapshot(backup.changeId, file.path, 'base');
      await writeTextAtomic(path.join(dir, 'files', ...file.path.split('/')), content ?? '', file.baseMode || 0o644);
    }
  }

  async getBackup(id) { return readJson(path.join(this.backupDir(id), 'metadata.json'), null); }
  async readBackupFile(id, relativePath) { return fs.readFile(path.join(this.backupDir(id), 'files', ...relativePath.split('/')), 'utf8'); }

  async listBackups({ projectId, workspaceId, limit = 100 } = {}) {
    await ensureDir(this.backupsDir);
    const entries = await fs.readdir(this.backupsDir, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metadata = await readJson(path.join(this.backupsDir, entry.name, 'metadata.json'), null);
      if (metadata && (!projectId || metadata.projectId === projectId) && (!workspaceId || recordWorkspaceId(metadata) === workspaceId)) {
        items.push(metadata);
      }
    }
    return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, Number(limit) || 100);
  }

  async readRuntimeState() {
    const state = await readJson(this.runtimeStatePath, null);
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      return {
        schema: state.schema || 'itera.runtime-state.v1',
        appliedSequence: Number(state.appliedSequence || 0) || 0,
        updatedAt: state.updatedAt || null,
        workspaces: state.workspaces && typeof state.workspaces === 'object' && !Array.isArray(state.workspaces) ? state.workspaces : {}
      };
    }
    return { schema: 'itera.runtime-state.v1', appliedSequence: 0, updatedAt: null, workspaces: {} };
  }

  async writeRuntimeState(state) {
    await writeJsonAtomic(this.runtimeStatePath, state);
    return state;
  }

  appliedUpdateFromRecord(record, sequence = null) {
    const numericSequence = Number(sequence || record?.appliedSequence || 0) || null;
    const appliedVersion = numericSequence ? `applied-${String(numericSequence).padStart(6, '0')}` : null;
    const files = Array.isArray(record?.files)
      ? record.files.map((file) => ({ path: file.path, mode: file.mode, noOp: file.noOp === true })).slice(0, 120)
      : [];
    return {
      schema: 'itera.last-applied-update.v1',
      sequence: numericSequence,
      appliedVersion,
      changeId: record?.id || null,
      payloadId: record?.payloadId || null,
      projectId: record?.projectId || null,
      projectLabel: record?.projectLabel || null,
      workspaceId: recordWorkspaceId(record),
      workspaceLabel: record?.workspaceLabel || null,
      summary: record?.summary || null,
      packageVersion: record?.version || null,
      status: record?.status || null,
      appliedAt: record?.appliedAt || null,
      recordedAt: new Date().toISOString(),
      files,
      deployPlan: Array.isArray(record?.deployPlan) ? record.deployPlan : [],
      git: record?.git || null
    };
  }

  async recordAppliedUpdate(record) {
    const state = await this.readRuntimeState();
    const sequence = Number(state.appliedSequence || 0) + 1;
    const update = this.appliedUpdateFromRecord(record, sequence);
    const key = workspaceStateKey(update.workspaceId);
    state.schema = 'itera.runtime-state.v1';
    state.appliedSequence = sequence;
    state.updatedAt = update.recordedAt;
    state.workspaces = {
      ...(state.workspaces || {}),
      [key]: { ...((state.workspaces || {})[key] || {}), workspaceId: key, updatedAt: update.recordedAt, lastAppliedUpdate: update }
    };
    await this.writeRuntimeState(state);
    return update;
  }

  async getRuntimeState(workspaceId) {
    const state = await this.readRuntimeState();
    const key = workspaceStateKey(workspaceId);
    let lastAppliedUpdate = state.workspaces?.[key]?.lastAppliedUpdate || null;
    if (!lastAppliedUpdate) {
      const records = await this.listChanges({ status: 'applied', workspaceId: key, limit: 1000 });
      const latest = records.sort((a, b) => String(b.appliedAt || b.updatedAt || b.createdAt).localeCompare(String(a.appliedAt || a.updatedAt || a.createdAt)))[0] || null;
      if (latest) lastAppliedUpdate = this.appliedUpdateFromRecord(latest, latest.appliedSequence || null);
    }
    return {
      schema: 'itera.runtime-state.v1',
      appliedSequence: Number(state.appliedSequence || 0) || 0,
      workspaceId: key,
      updatedAt: state.updatedAt || null,
      lastAppliedUpdate
    };
  }
}

export function recordWorkspaceId(record) {
  return String(record?.workspaceId || 'itera-core').trim() || 'itera-core';
}

export function workspaceStateKey(workspaceId) {
  return String(workspaceId || 'itera-core').trim() || 'itera-core';
}

/**
 * @param {{dataDir: string}} options
 * @returns {NodeStore} реализует StorePort (+ расширенный API для Gate)
 */
export function createNodeStorePort({ dataDir } = {}) {
  if (!dataDir) throw portError('ADAPTER_DATADIR_REQUIRED', 'createNodeStorePort requires { dataDir }.');
  return new NodeStore(dataDir);
}
