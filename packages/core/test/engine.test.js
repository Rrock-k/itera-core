import test from 'node:test';
import assert from 'node:assert/strict';

import { ChangeEngine, ChangeValidator, matchesAny, sha256, utf8ByteLength } from '../src/index.js';

function makeProject() {
  const project = {
    id: 'itera',
    allowed: ['**/*'],
    denied: [],
    maxFileBytes: 1_000_000,
    validators: [],
    git: { enabled: false },
    afterApply: [{ ifChanged: 'src/**', action: 'restart-server' }]
  };
  project.isAllowedPath = (relativePath) => matchesAny(relativePath, project.allowed) && !matchesAny(relativePath, project.denied);
  return project;
}

function makeMemoryRuntime(initialFiles = {}) {
  const files = new Map(Object.entries(initialFiles));
  const records = new Map();
  const packages = new Map();
  const snapshots = new Map();
  const backups = new Map();
  let appliedSequence = 0;

  function readFile(relativePath) {
    if (!files.has(relativePath)) return { exists: false, content: '', hash: null, bytes: 0, mode: null };
    const content = files.get(relativePath);
    return { exists: true, content, hash: sha256(content), bytes: utf8ByteLength(content), mode: 0o644 };
  }

  function snapshotKey(id, kind, relativePath) {
    return `${id}\0${kind}\0${relativePath}`;
  }

  const store = {
    async createChange(record, { envelope, sources, artifacts }) {
      records.set(record.id, { ...record });
      packages.set(record.id, envelope);
      for (const artifact of artifacts) {
        if (artifact.baseExists) snapshots.set(snapshotKey(record.id, 'base', artifact.path), artifact.baseContent);
        if (artifact.proposedExists) snapshots.set(snapshotKey(record.id, 'proposed', artifact.path), artifact.proposedContent);
        snapshots.set(snapshotKey(record.id, 'diff', `${artifact.path}.diff`), artifact.diff || '');
      }
      this.sources = sources;
    },
    async saveChange(record) {
      records.set(record.id, { ...record });
      return record;
    },
    async getChange(id) {
      return records.get(id) || null;
    },
    async listChanges() {
      return [...records.values()];
    },
    async readPackage(id) {
      return packages.get(id) || null;
    },
    async readSnapshot(id, relativePath, kind) {
      return snapshots.get(snapshotKey(id, kind, kind === 'diff' ? `${relativePath}.diff` : relativePath)) ?? null;
    },
    async createBackup(backup, backupFiles) {
      backups.set(backup.id, { ...backup, contents: new Map() });
      for (const file of backupFiles) {
        if (!file.baseExists) continue;
        backups.get(backup.id).contents.set(file.path, await this.readSnapshot(backup.changeId, file.path, 'base'));
      }
    },
    async getBackup(id) {
      const backup = backups.get(id);
      return backup ? { ...backup, contents: undefined } : null;
    },
    async readBackupFile(id, relativePath) {
      return backups.get(id)?.contents.get(relativePath) ?? null;
    },
    async listBackups() {
      return [...backups.values()].map((backup) => ({ ...backup, contents: undefined }));
    },
    async recordAppliedUpdate(record) {
      appliedSequence += 1;
      return { sequence: appliedSequence, appliedVersion: `applied-${String(appliedSequence).padStart(6, '0')}`, changeId: record.id };
    }
  };

  const runtime = {
    files: {
      async read(relativePath) {
        return readFile(relativePath);
      },
      async write(relativePath, content) {
        files.set(relativePath, String(content ?? ''));
      },
      async delete(relativePath) {
        files.delete(relativePath);
      }
    },
    git: {
      async preflight() {
        return { ok: true };
      },
      async commit() {
        return { ok: true };
      }
    },
    store
  };

  return { runtime, files };
}

test('ChangeEngine previews, applies, and rolls back through ports', async () => {
  const project = makeProject();
  const { runtime, files } = makeMemoryRuntime({ 'src/app.js': 'const value = 1;\n' });
  const engine = new ChangeEngine({
    registry: { get: () => project },
    runtime,
    validator: new ChangeValidator({ canonicalProjectId: 'itera' })
  });

  const record = await engine.preview({
    envelope: {
      schema: 'itera.change.v1',
      payloadId: '014-core-engine',
      projectId: 'itera',
      summary: 'update app',
      changes: [{ path: 'src/app.js', mode: 'write', content: 'const value = 2;\n' }]
    }
  });

  assert.equal(record.status, 'pending');
  assert.equal(record.deployPlan[0].action, 'restart-server');
  assert.equal(files.get('src/app.js'), 'const value = 1;\n');

  const applied = await engine.apply(record.id, true);
  assert.equal(applied.status, 'applied');
  assert.equal(files.get('src/app.js'), 'const value = 2;\n');

  const rolledBack = await engine.rollback(record.id);
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(files.get('src/app.js'), 'const value = 1;\n');
});
