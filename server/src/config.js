'use strict';

const path = require('node:path');
const { matchesAny } = require('./glob');
const { HttpError, readJson } = require('./util');

const CANONICAL_PROJECT_ID = 'itera';

function normalizeGitConfig(value) {
  if (value === false) return { enabled: false, required: false, commitPrefix: 'itera' };
  if (value === true || value === undefined || value === null) return { enabled: true, required: false, commitPrefix: 'itera' };

  const raw = typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: raw.enabled !== false,
    required: raw.required === true,
    commitPrefix: String(raw.commitPrefix || 'itera').trim() || 'itera',
  };
}

function normalizeAfterApply(value) {
  const raw = Array.isArray(value) ? value : [];
  return raw
    .map((rule) => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
      const action = String(rule.action || '').trim();
      const ifChangedRaw = rule.ifChanged ?? rule.when ?? rule.paths ?? '**/*';
      const ifChanged = Array.isArray(ifChangedRaw)
        ? ifChangedRaw.map((item) => String(item || '').trim()).filter(Boolean)
        : [String(ifChangedRaw || '').trim()].filter(Boolean);
      if (!action || !ifChanged.length) return null;
      return { ifChanged, action };
    })
    .filter(Boolean);
}

function assertCanonicalProjectConfig(raw, configPath) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(500, `Invalid project entry in ${configPath}`, undefined, 'PROJECT_CONFIG_INVALID');
  }

  if (raw.id !== CANONICAL_PROJECT_ID) {
    throw new HttpError(
      500,
      `Only project ${CANONICAL_PROJECT_ID} is supported. Remove legacy project id: ${raw.id || '(missing)'}`,
      undefined,
      'PROJECT_CONFIG_LEGACY_PROJECT'
    );
  }

  if (!raw.root || !Array.isArray(raw.allowed)) {
    throw new HttpError(500, `Invalid project entry in ${configPath}`, undefined, 'PROJECT_CONFIG_INVALID');
  }
}

class ProjectRegistry {
  constructor(configPath) {
    this.configPath = configPath;
    this.project = null;
  }

  async load() {
    const data = await readJson(this.configPath);
    if (!data || !Array.isArray(data.projects)) {
      throw new HttpError(500, `Invalid projects config: ${this.configPath}`, undefined, 'PROJECT_CONFIG_INVALID');
    }
    if (data.projects.length !== 1) {
      throw new HttpError(500, 'Project registry must contain exactly one project: itera.', undefined, 'PROJECT_CONFIG_MULTIPLE_PROJECTS');
    }

    const raw = data.projects[0];
    assertCanonicalProjectConfig(raw, this.configPath);

    const project = {
      id: CANONICAL_PROJECT_ID,
      label: raw.name || raw.label || CANONICAL_PROJECT_ID,
      root: path.resolve(raw.root),
      allowed: raw.allowed,
      denied: raw.denied || [],
      maxFileBytes: Number(raw.maxFileBytes || 2 * 1024 * 1024),
      validators: Array.isArray(raw.validators) ? raw.validators : [],
      git: normalizeGitConfig(raw.git),
      afterApply: normalizeAfterApply(raw.afterApply),
    };

    project.isAllowedPath = (relativePath) => matchesAny(relativePath, project.allowed) && !matchesAny(relativePath, project.denied);
    this.project = project;
    return this;
  }

  get(id) {
    const projectId = String(id || '').trim();
    if (projectId !== CANONICAL_PROJECT_ID) {
      throw new HttpError(404, `Unknown project: ${projectId || '(missing)'}. Use project: itera.`, undefined, 'UNKNOWN_PROJECT');
    }
    if (!this.project) throw new HttpError(500, 'Project registry is not loaded.', undefined, 'PROJECT_REGISTRY_NOT_LOADED');
    return this.project;
  }

  listPublic() {
    if (!this.project) return [];
    return [{
      id: this.project.id,
      label: this.project.label,
      root: '/project',
      allowed: this.project.allowed,
      denied: this.project.denied,
      maxFileBytes: this.project.maxFileBytes,
      validators: this.project.validators,
      git: this.project.git,
      afterApply: this.project.afterApply,
    }];
  }
}

module.exports = { CANONICAL_PROJECT_ID, ProjectRegistry };
