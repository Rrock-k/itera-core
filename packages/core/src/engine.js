import { coreError } from './errors.js';
import { PATCH_MODE_DISABLED_HINT } from './validator.js';
import { createUnifiedDiff } from './diff.js';
import { matchesAny } from './util/glob.js';
import { normalizeRelativePath } from './util/paths.js';
import {
  nowIso,
  randomHex,
  randomId,
  safeEqual,
  sha256,
  stableStringify,
  utf8ByteLength,
} from './util/crypto.js';

function stripWorkspaceRootPrefix(project, relativePath) {
  const rootPrefix = String(project?.workspaceRootRelative || '').replace(/\/+$/, '');
  if (!rootPrefix || rootPrefix === '.') return relativePath;
  if (relativePath.startsWith(`${rootPrefix}/`)) return relativePath.slice(rootPrefix.length + 1);
  return relativePath;
}

function failingChecksSummary(checks = []) {
  return (Array.isArray(checks) ? checks : [])
    .filter((check) => check?.status === 'fail')
    .map((check) => check.detail || check.name || check.code || 'unknown check')
    .join('; ')
    .slice(0, 600) || 'unknown validation failure';
}

function rulePatterns(rule = {}) {
  const raw = rule.ifChanged ?? rule.when ?? rule.paths ?? '**/*';
  return Array.isArray(raw)
    ? raw.map((item) => String(item || '').trim()).filter(Boolean)
    : [String(raw || '').trim()].filter(Boolean);
}

function buildDeployPlan(project, files = []) {
  const changedPaths = files
    .filter((file) => file && file.noOp !== true)
    .map((file) => file.path)
    .filter(Boolean);

  if (!changedPaths.length) return [];

  const plan = [];
  const seen = new Set();

  for (const rule of project.afterApply || []) {
    const action = String(rule?.action || '').trim();
    const patterns = rulePatterns(rule);
    if (!action || !patterns.length) continue;

    const matched = changedPaths.filter((filePath) => matchesAny(filePath, patterns));
    if (!matched.length) continue;

    const key = `${action}:${patterns.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    plan.push({
      action,
      ifChanged: patterns.length === 1 ? patterns[0] : patterns,
      files: matched,
      reason: `${matched.length} changed file(s) matched ${patterns.join(', ')}`,
    });
  }

  return plan;
}

// «Путь не разрешён» без списка разрешённого не даёт агенту следующего шага:
// он не знает, промахнулся ли префиксом, расширением или каталогом. Список
// глобов берётся из конфига воркспейса — второго источника правды нет.
function allowedPathHint(project = {}) {
  const allowed = Array.isArray(project.allowed) ? project.allowed.filter(Boolean) : [];
  const denied = Array.isArray(project.denied) ? project.denied.filter(Boolean) : [];
  return [
    allowed.length ? ` Allowed roots: ${allowed.join(', ')}.` : '',
    denied.length ? ` Denied: ${denied.join(', ')}.` : ''
  ].join('');
}

function assertAllowedPath(project, relativePath) {
  if (typeof project?.isAllowedPath === 'function' && !project.isAllowedPath(relativePath)) {
    throw coreError(
      403,
      'PATH_NOT_ALLOWED',
      `Path is not allowed for project ${project.id}: ${relativePath}.${allowedPathHint(project)}`,
      { path: relativePath, allowed: project.allowed || [], denied: project.denied || [] }
    );
  }
}

async function requireStoreChange(store, id) {
  if (typeof store.requireChange === 'function') return store.requireChange(id);
  if (typeof store.getChange === 'function') {
    const record = await store.getChange(id);
    if (record) return record;
  }
  throw coreError(404, 'CHANGE_NOT_FOUND', `Unknown change: ${id}`);
}

async function findExistingChange(store, projectId, workspaceId, payloadId) {
  if (workspaceId && typeof store.findByProjectWorkspacePayloadId === 'function') {
    return store.findByProjectWorkspacePayloadId(projectId, workspaceId, payloadId);
  }
  if (!workspaceId && typeof store.findByProjectPayloadId === 'function') {
    return store.findByProjectPayloadId(projectId, payloadId);
  }
  const records = await store.listChanges({ limit: 10000 });
  return records.find((record) => (
    record.projectId === projectId &&
    (!workspaceId || record.workspaceId === workspaceId) &&
    record.payloadId === payloadId
  )) || null;
}

async function emitStore(store, type, payload) {
  if (typeof store.emit === 'function') await store.emit(type, payload);
}

export class ChangeEngine {
  constructor({ registry, workspaceRegistry = null, store = null, validator, runtime = null, runtimeForProject = null }) {
    this.registry = registry;
    this.workspaceRegistry = workspaceRegistry;
    this.store = store || runtime?.store || null;
    this.validator = validator;
    this.runtime = runtime;
    this.runtimeForProject = runtimeForProject;
    this.locks = new Set();
  }

  async runtimeFor(project) {
    const runtime = this.runtimeForProject ? await this.runtimeForProject(project) : this.runtime;
    if (!runtime || typeof runtime !== 'object') {
      throw coreError(500, 'RUNTIME_ADAPTER_MISSING', `Runtime adapter is not configured for project ${project?.id || '(unknown)'}.`);
    }
    const store = runtime.store || this.store;
    if (!store) throw coreError(500, 'STORE_PORT_MISSING', 'StorePort is not configured.');
    return { ...runtime, store };
  }

  get defaultStore() {
    const store = this.store || this.runtime?.store || null;
    if (!store) throw coreError(500, 'STORE_PORT_MISSING', 'StorePort is not configured.');
    return store;
  }

  normalizeWorkspaceId(input) {
    const workspaceId = String(input || '').trim();
    if (!workspaceId) return null;
    return workspaceId;
  }

  projectForPreview(projectId, workspaceId = null) {
    const protocolProject = this.registry.get(projectId);
    const resolvedWorkspaceId = this.normalizeWorkspaceId(workspaceId);
    if (!resolvedWorkspaceId) return protocolProject;
    if (!this.workspaceRegistry?.getProject) throw coreError(500, 'WORKSPACE_REGISTRY_NOT_LOADED', 'Workspace registry is not loaded.');
    return this.workspaceRegistry.getProject(resolvedWorkspaceId);
  }

  projectForRecord(record) {
    if (record?.workspaceId && this.workspaceRegistry?.getProject) return this.workspaceRegistry.getProject(record.workspaceId);
    return this.registry.get(record.projectId);
  }

  makeReviewToken(record) {
    record.reviewToken = randomHex(24);
    record.reviewTokenExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  }

  assertReviewToken(record, token) {
    if (!record.reviewToken || !safeEqual(record.reviewToken, token)) {
      throw coreError(401, 'REVIEW_TOKEN_INVALID', 'Invalid review token.');
    }
    if (Date.parse(record.reviewTokenExpiresAt || '') < Date.now()) {
      throw coreError(401, 'REVIEW_TOKEN_EXPIRED', 'Review token has expired. Open the change again from the extension.');
    }
  }

  publicRecord(record, { includeReviewToken = false } = {}) {
    const result = {
      id: record.id,
      payloadId: record.payloadId,
      projectId: record.projectId,
      projectLabel: record.projectLabel,
      workspaceId: record.workspaceId || null,
      workspaceLabel: record.workspaceLabel || null,
      workspaceRoot: record.workspaceRoot || null,
      summary: record.summary,
      version: record.version || null,
      status: record.status,
      source: record.source || null,
      files: record.files,
      checks: record.checks,
      deployPlan: record.deployPlan || [],
      git: record.git || null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      appliedAt: record.appliedAt || null,
      appliedSequence: record.appliedSequence || null,
      appliedVersion: record.appliedVersion || null,
      lastAppliedUpdate: record.lastAppliedUpdate || null,
      rejectedAt: record.rejectedAt || null,
      rolledBackAt: record.rolledBackAt || null,
      backupId: record.backupId || null,
      error: record.error || null,
    };
    if (includeReviewToken) result.reviewToken = record.reviewToken;
    return result;
  }

  async readDiskState(project, relativePath, runtime = null) {
    const normalized = normalizeRelativePath(relativePath);
    assertAllowedPath(project, normalized);
    const rt = runtime || await this.runtimeFor(project);
    return rt.files.read(normalized);
  }

  async readVirtualFile(project, changedMap, inputPath, runtime = null) {
    const relativePath = normalizeRelativePath(inputPath);
    if (changedMap.has(relativePath)) {
      const artifact = changedMap.get(relativePath);
      return { exists: artifact.proposedExists, content: artifact.proposedContent || '' };
    }
    if (typeof project?.isAllowedPath === 'function' && !project.isAllowedPath(relativePath)) {
      return { exists: false, content: '' };
    }
    const rt = runtime || await this.runtimeFor(project);
    try {
      const file = await rt.files.read(relativePath);
      return { exists: file.exists, content: file.content || '' };
    } catch (error) {
      if (error.code === 'NOT_A_FILE' || error.code === 'SYMLINK_BLOCKED' || error.code === 'BINARY_FILE') return { exists: false, content: '' };
      throw error;
    }
  }

  async preview({ envelope, sources = {}, source = null, workspaceId = null }) {
    this.validator.validateEnvelope(envelope, sources);
    const project = this.projectForPreview(envelope.projectId, workspaceId || envelope.workspaceId || envelope.workspace);
    const runtime = await this.runtimeFor(project);
    const store = runtime.store;
    const resolvedWorkspaceId = project.workspaceId || null;
    if (resolvedWorkspaceId) envelope.workspaceId = resolvedWorkspaceId;
    const existing = await findExistingChange(store, envelope.projectId, resolvedWorkspaceId, envelope.payloadId);
    const envelopeHash = sha256(stableStringify(envelope));

    if (existing) {
      const existingPackage = await store.readPackage(existing.id).catch(() => null);
      const existingHash = existingPackage ? sha256(stableStringify(existingPackage)) : null;

      if (existingHash && existingHash !== envelopeHash) {
        throw coreError(
          409,
          'PAYLOAD_ID_REUSED',
          `payloadId is already used for a different package: ${envelope.payloadId}`,
          {
            projectId: envelope.projectId,
            workspaceId: resolvedWorkspaceId,
            payloadId: envelope.payloadId,
            existingChangeId: existing.id,
            existingStatus: existing.status,
          },
        );
      }

      existing._duplicate = true;
      return existing;
    }

    const artifacts = [];
    const changedMap = new Map();
    for (const rawChange of envelope.changes) {
      const relativePath = stripWorkspaceRootPrefix(project, normalizeRelativePath(rawChange.path));
      assertAllowedPath(project, relativePath);
      const file = await this.readDiskState(project, relativePath, runtime);
      let proposedExists = true;
      let proposedContent = '';

      if (rawChange.mode === 'delete') {
        if (!file.exists) throw coreError(422, 'DELETE_MISSING', `delete requires an existing file: ${relativePath}`);
        proposedExists = false;
        proposedContent = '';
      } else if (rawChange.mode === 'create') {
        if (file.exists) throw coreError(422, 'CREATE_EXISTS', `create would overwrite an existing file: ${relativePath}`);
        proposedContent = rawChange.content;
      } else if (rawChange.mode === 'replace') {
        if (!file.exists) throw coreError(422, 'REPLACE_MISSING', `replace requires an existing file: ${relativePath}`);
        proposedContent = rawChange.content;
      } else if (rawChange.mode === 'write') {
        proposedContent = rawChange.content;
      } else if (rawChange.mode === 'patch') {
        throw coreError(422, 'PATCH_MODE_DISABLED', PATCH_MODE_DISABLED_HINT);
      } else {
        throw coreError(422, 'UNSUPPORTED_MODE', `Unsupported change mode: ${rawChange.mode}`);
      }

      if (rawChange.expectedBaseSha256 && file.hash !== rawChange.expectedBaseSha256) {
        throw coreError(409, 'BASE_HASH_MISMATCH', `Base hash mismatch for ${relativePath}`, { expected: rawChange.expectedBaseSha256, actual: file.hash });
      }

      const proposedHash = proposedExists ? sha256(proposedContent) : null;
      const artifact = {
        path: relativePath,
        mode: rawChange.mode,
        baseExists: file.exists,
        proposedExists,
        baseHash: file.hash,
        proposedHash,
        baseBytes: file.bytes,
        proposedBytes: proposedExists ? utf8ByteLength(proposedContent) : 0,
        baseMode: file.mode,
        noOp: file.exists === proposedExists && (proposedExists ? file.content === proposedContent : true),
        baseContent: file.content,
        proposedContent,
        diff: createUnifiedDiff(relativePath, file.exists ? file.content : '', proposedExists ? proposedContent : '', file.exists, proposedExists),
      };
      artifacts.push(artifact);
      changedMap.set(relativePath, artifact);
    }

    const files = artifacts.map((artifact) => ({
      path: artifact.path,
      mode: artifact.mode,
      baseExists: artifact.baseExists,
      proposedExists: artifact.proposedExists,
      baseHash: artifact.baseHash,
      proposedHash: artifact.proposedHash,
      baseBytes: artifact.baseBytes,
      proposedBytes: artifact.proposedBytes,
      baseMode: artifact.baseMode,
      noOp: artifact.noOp,
    }));

    const checks = await this.validator.runChecks(project, artifacts, {
      readFile: (relativePath) => this.readVirtualFile(project, changedMap, relativePath, runtime),
    });

    if (!files.some((file) => !file.noOp)) {
      checks.push({ name: 'Effective change', status: 'warn', detail: 'All proposed files are identical to the current files.' });
    } else {
      checks.push({ name: 'Effective change', status: 'pass', detail: 'At least one file will change.' });
    }

    const now = nowIso();
    const record = {
      id: randomId('chg'),
      payloadId: envelope.payloadId,
      envelopeHash,
      projectId: envelope.projectId,
      projectLabel: project.projectLabel || project.id,
      workspaceId: project.workspaceId || null,
      workspaceLabel: project.workspaceLabel || null,
      workspaceRoot: project.workspaceRootRelative || null,
      summary: envelope.summary,
      version: envelope.version || null,
      status: 'pending',
      source,
      files,
      checks,
      deployPlan: buildDeployPlan(project, files),
      createdAt: now,
      updatedAt: now,
    };
    this.makeReviewToken(record);
    await store.createChange(record, { envelope, sources, artifacts });
    await emitStore(store, 'change.created', {
      id: record.id,
      projectId: record.projectId,
      workspaceId: record.workspaceId || null,
      payloadId: envelope.payloadId,
      change: this.publicRecord(record)
    });
    return record;
  }

  async getChange(id) { return requireStoreChange(this.defaultStore, id); }
  async getPackage(id) { return this.defaultStore.readPackage(id); }
  async listChanges(options) { return this.defaultStore.listChanges(options); }
  async getSnapshot(id, relativePath, kind) { await requireStoreChange(this.defaultStore, id); return this.defaultStore.readSnapshot(id, relativePath, kind); }
  async listBackups(options) { return this.defaultStore.listBackups(options); }

  async assertApplyBaseStillMatches(project, record, runtime = null) {
    const rt = runtime || await this.runtimeFor(project);
    for (const file of record.files || []) {
      const current = await this.readDiskState(project, file.path, rt);

      if (file.baseExists && (!current.exists || current.hash !== file.baseHash)) {
        throw coreError(
          409,
          'APPLY_BASE_DRIFT',
          `Current file changed since preview: ${file.path}`,
          {
            path: file.path,
            expectedBaseHash: file.baseHash,
            actualHash: current.hash,
            expectedExists: true,
            actualExists: current.exists,
          },
        );
      }

      if (!file.baseExists && current.exists) {
        throw coreError(
          409,
          'APPLY_BASE_DRIFT',
          `File appeared since preview: ${file.path}`,
          {
            path: file.path,
            expectedExists: false,
            actualExists: true,
            actualHash: current.hash,
          },
        );
      }
    }
  }

  async apply(id, confirmed) {
    if (confirmed !== true) throw coreError(400, 'CONFIRMATION_REQUIRED', 'Apply requires confirmed=true.');
    if (this.locks.has(id)) throw coreError(409, 'CHANGE_LOCKED', 'Change is already being applied.');

    this.locks.add(id);
    try {
      const store = this.defaultStore;
      const record = await requireStoreChange(store, id);
      const project = this.projectForRecord(record);
      const runtime = await this.runtimeFor(project);

      if (record.status === 'applied') {
        let allMatch = true;

        for (const file of record.files) {
          if (!file.proposedExists) continue;
          const current = await this.readDiskState(project, file.path, runtime);
          if (!current.exists || current.hash !== file.proposedHash) {
            allMatch = false;
            break;
          }
        }

        if (allMatch) {
          record._alreadyApplied = true;
          return record;
        }

        throw coreError(409, 'ALREADY_APPLIED_DRIFT', 'Change was already applied, but current files no longer match the applied snapshot.', { changeId: id });
      }

      if (record.status !== 'pending') throw coreError(409, 'CHANGE_NOT_PENDING', `Cannot apply change in status ${record.status}`);

      if (record.checks.some((check) => check.status === 'fail')) {
        throw coreError(422, 'VALIDATION_FAILED', `Cannot apply because validation has failing checks: ${failingChecksSummary(record.checks)}`, { checks: record.checks });
      }

      await this.assertApplyBaseStillMatches(project, record, runtime);

      const backupId = randomId('bak');
      const backup = { id: backupId, changeId: record.id, projectId: record.projectId, workspaceId: record.workspaceId || null, createdAt: nowIso(), files: record.files };
      await runtime.store.createBackup(backup, record.files);

      for (const file of record.files) {
        assertAllowedPath(project, file.path);
        if (file.proposedExists) {
          const content = await runtime.store.readSnapshot(id, file.path, 'proposed');
          await runtime.files.write(file.path, content ?? '', { mode: file.baseMode || 0o644 });
        } else {
          await runtime.files.delete(file.path);
        }
      }

      record.status = 'applied';
      record.appliedAt = nowIso();
      record.updatedAt = record.appliedAt;
      record.backupId = backupId;
      await runtime.store.saveChange(record);

      const lastAppliedUpdate = await runtime.store.recordAppliedUpdate(record);
      record.appliedSequence = lastAppliedUpdate.sequence || null;
      record.appliedVersion = lastAppliedUpdate.appliedVersion || null;
      record.lastAppliedUpdate = lastAppliedUpdate;
      record.updatedAt = nowIso();
      await runtime.store.saveChange(record);

      await emitStore(runtime.store, 'change.applied', {
        id: record.id,
        projectId: record.projectId,
        workspaceId: record.workspaceId || null,
        backupId,
        appliedSequence: record.appliedSequence || null,
        appliedVersion: record.appliedVersion || null,
        lastAppliedUpdate,
        change: this.publicRecord(record)
      });
      return record;
    } finally {
      this.locks.delete(id);
    }
  }

  async reject(id, reason = null) {
    const store = this.defaultStore;
    const record = await requireStoreChange(store, id);
    if (record.status !== 'pending') throw coreError(409, 'CHANGE_NOT_PENDING', `Cannot reject change in status ${record.status}`);
    record.status = 'rejected';
    record.rejectedAt = nowIso();
    record.updatedAt = record.rejectedAt;
    record.rejectedReason = reason ? String(reason).slice(0, 500) : null;
    await store.saveChange(record);
    await emitStore(store, 'change.rejected', {
      id: record.id,
      projectId: record.projectId,
      workspaceId: record.workspaceId || null,
      reason: record.rejectedReason,
      change: this.publicRecord(record)
    });
    return record;
  }

  async rollback(id, { force = false } = {}) {
    const store = this.defaultStore;
    const record = await requireStoreChange(store, id);
    if (record.status !== 'applied' && !force) {
      throw coreError(409, 'CHANGE_NOT_APPLIED', 'Only applied changes can be rolled back.');
    }
    if (!record.backupId) throw coreError(409, 'BACKUP_MISSING', 'No backup is available for this change.');

    const project = this.projectForRecord(record);
    const runtime = await this.runtimeFor(project);
    const backup = await runtime.store.getBackup(record.backupId);
    if (!backup) throw coreError(409, 'BACKUP_MISSING', 'Backup metadata is missing.');

    for (const file of record.files) {
      assertAllowedPath(project, file.path);
      if (file.baseExists) {
        const content = await runtime.store.readBackupFile(record.backupId, file.path);
        await runtime.files.write(file.path, content, { mode: file.baseMode || 0o644 });
      } else {
        await runtime.files.delete(file.path);
      }
    }

    record.status = 'rolled_back';
    record.rolledBackAt = nowIso();
    record.updatedAt = record.rolledBackAt;
    await runtime.store.saveChange(record);
    await emitStore(runtime.store, 'change.rolled_back', {
      id: record.id,
      projectId: record.projectId,
      workspaceId: record.workspaceId || null,
      change: this.publicRecord(record)
    });
    return record;
  }
}

export { failingChecksSummary, stripWorkspaceRootPrefix };
