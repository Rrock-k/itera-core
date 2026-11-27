import { nowIso, portError } from '@itera/core';

const DEFAULT_DB_NAME = 'itera-webcontainer-store';
const DEFAULT_STORE_NAME = 'kv';
const DEFAULT_PREFIX = 'itera:webcontainer';

function clone(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function sortNewest(records) {
  return records.sort((a, b) => String(b?.createdAt || '').localeCompare(String(a?.createdAt || '')));
}

function recordWorkspaceId(record) {
  return String(record?.workspaceId || 'itera-core').trim() || 'itera-core';
}

function workspaceStateKey(workspaceId) {
  return String(workspaceId || 'itera-core').trim() || 'itera-core';
}

function backupKeyPath(path) {
  return String(path || '').replace(/\\/g, '/');
}

export function createMemoryStoreBackend(seed = {}) {
  const map = new Map(Object.entries(seed).map(([key, value]) => [key, clone(value)]));
  return {
    async get(key) {
      return map.has(key) ? clone(map.get(key)) : null;
    },
    async set(key, value) {
      map.set(key, clone(value));
    },
    async delete(key) {
      map.delete(key);
    },
    _entries() {
      return Array.from(map.entries()).map(([key, value]) => [key, clone(value)]);
    }
  };
}

export function createIndexedDbStoreBackend({ dbName = DEFAULT_DB_NAME, storeName = DEFAULT_STORE_NAME } = {}) {
  const indexedDb = globalThis.indexedDB;
  if (!indexedDb) {
    throw portError('WEBCONTAINER_INDEXEDDB_UNAVAILABLE', 'IndexedDB is required for the default WebContainer StorePort.');
  }

  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDb.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  async function withStore(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let settled = false;
      tx.oncomplete = () => {
        if (!settled) resolve(undefined);
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      Promise.resolve(fn(store)).then((value) => {
        settled = true;
        resolve(value);
      }, reject);
    });
  }

  function requestValue(request, fallback = null) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result === undefined ? fallback : request.result);
      request.onerror = () => reject(request.error);
    });
  }

  return {
    get(key) {
      return withStore('readonly', (store) => requestValue(store.get(key), null));
    },
    set(key, value) {
      return withStore('readwrite', (store) => requestValue(store.put(value, key), undefined));
    },
    delete(key) {
      return withStore('readwrite', (store) => requestValue(store.delete(key), undefined));
    }
  };
}

export class WebContainerStore {
  constructor({ backend, prefix = DEFAULT_PREFIX } = {}) {
    if (!backend || typeof backend.get !== 'function' || typeof backend.set !== 'function') {
      throw portError('WEBCONTAINER_STORE_BACKEND_REQUIRED', 'A get/set Store backend is required.');
    }
    this.backend = backend;
    this.prefix = String(prefix || DEFAULT_PREFIX);
  }

  key(...parts) {
    return [this.prefix, ...parts.map((part) => String(part))].join(':');
  }

  async getValue(key, fallback = null) {
    const value = await this.backend.get(key);
    return value === undefined || value === null ? fallback : value;
  }

  async setValue(key, value) {
    await this.backend.set(key, clone(value));
  }

  async getIndex(name) {
    const value = await this.getValue(this.key('index', name), []);
    return Array.isArray(value) ? value : [];
  }

  async saveIndex(name, values) {
    await this.setValue(this.key('index', name), Array.from(new Set(values)));
  }

  async addToIndex(name, value) {
    const index = await this.getIndex(name);
    if (!index.includes(value)) {
      index.push(value);
      await this.saveIndex(name, index);
    }
  }

  changeRecordKey(id) { return this.key('change', id, 'record'); }
  changePackageKey(id) { return this.key('change', id, 'package'); }
  changeSourcesKey(id) { return this.key('change', id, 'sources'); }
  snapshotKey(id, kind, path) { return this.key('change', id, 'snapshot', kind, backupKeyPath(path)); }
  backupMetadataKey(id) { return this.key('backup', id, 'metadata'); }
  backupFileKey(id, path) { return this.key('backup', id, 'file', backupKeyPath(path)); }
  runtimeStateKey() { return this.key('runtime-state'); }

  async createChange(record, { envelope = {}, sources = {}, artifacts = [] } = {}) {
    await this.setValue(this.changeRecordKey(record.id), record);
    await this.setValue(this.changePackageKey(record.id), envelope);
    await this.setValue(this.changeSourcesKey(record.id), sources);
    await this.addToIndex('changes', record.id);

    for (const artifact of artifacts) {
      if (artifact.baseExists) await this.setValue(this.snapshotKey(record.id, 'base', artifact.path), artifact.baseContent || '');
      if (artifact.proposedExists) await this.setValue(this.snapshotKey(record.id, 'proposed', artifact.path), artifact.proposedContent || '');
      await this.setValue(this.snapshotKey(record.id, 'diff', `${artifact.path}.diff`), artifact.diff || '');
    }
  }

  async saveChange(record) {
    await this.setValue(this.changeRecordKey(record.id), record);
    await this.addToIndex('changes', record.id);
    return record;
  }

  async getChange(id) {
    return this.getValue(this.changeRecordKey(id), null);
  }

  async requireChange(id) {
    const record = await this.getChange(id);
    if (!record) throw portError('CHANGE_NOT_FOUND', `Unknown change: ${id}`);
    return record;
  }

  async listChanges({ status, workspaceId, limit = 100 } = {}) {
    const ids = await this.getIndex('changes');
    const records = [];
    for (const id of ids) {
      const record = await this.getChange(id);
      if (record && (!status || record.status === status) && (!workspaceId || recordWorkspaceId(record) === workspaceId)) {
        records.push(record);
      }
    }
    return sortNewest(records).slice(0, Number(limit) || 100);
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
      record.projectId === projectId &&
      recordWorkspaceId(record) === recordWorkspaceId({ workspaceId }) &&
      record.payloadId === payloadId
    )) || null;
  }

  async readPackage(id) {
    return this.getValue(this.changePackageKey(id), null);
  }

  async readSnapshot(changeId, path, kind) {
    return this.getValue(this.snapshotKey(changeId, kind, kind === 'diff' ? `${path}.diff` : path), null);
  }

  async createBackup(backup, files = []) {
    await this.setValue(this.backupMetadataKey(backup.id), backup);
    await this.addToIndex('backups', backup.id);
    for (const file of files) {
      if (!file.baseExists) continue;
      const content = file.content ?? await this.readSnapshot(backup.changeId, file.path, 'base') ?? '';
      await this.setValue(this.backupFileKey(backup.id, file.path), content);
    }
  }

  async getBackup(id) {
    return this.getValue(this.backupMetadataKey(id), null);
  }

  async readBackupFile(id, path) {
    const content = await this.getValue(this.backupFileKey(id, path), null);
    if (content === null) throw portError('BACKUP_MISSING', `Backup file is missing: ${id}/${path}`);
    return content;
  }

  async listBackups({ projectId, workspaceId, limit = 100 } = {}) {
    const ids = await this.getIndex('backups');
    const backups = [];
    for (const id of ids) {
      const metadata = await this.getBackup(id);
      if (metadata && (!projectId || metadata.projectId === projectId) && (!workspaceId || recordWorkspaceId(metadata) === workspaceId)) {
        backups.push(metadata);
      }
    }
    return sortNewest(backups).slice(0, Number(limit) || 100);
  }

  async readRuntimeState() {
    const state = await this.getValue(this.runtimeStateKey(), null);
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
    await this.setValue(this.runtimeStateKey(), state);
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
      recordedAt: nowIso(),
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

export function createWebContainerStorePort({ backend = null, prefix = DEFAULT_PREFIX, indexedDb = null } = {}) {
  const actualBackend = backend || createIndexedDbStoreBackend(indexedDb || {});
  return new WebContainerStore({ backend: actualBackend, prefix });
}
