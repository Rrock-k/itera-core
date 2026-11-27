'use strict';

const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');
const { CANONICAL_PROJECT_ID } = require('./config');
const { matchesAny } = require('./glob');
const { ensureDir, HttpError, readJson, writeJsonAtomic } = require('./util');
const { normalizeObservabilityChecks } = require('./observability');

const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const CREATED_WORKSPACE_ROOT_PREFIX = 'workspaces/';
const CREATED_WORKSPACE_DEFAULT_DENIED = [
  '.git/**',
  'node_modules/**',
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.webp',
  '*.zip',
];
const RUNNER_MODES = new Set(['container', 'webcontainer']);
const DEFAULT_RUNNER_IMAGE = 'itera-project-runner:latest';
const DEFAULT_RUNNER_WORKDIR = '/project';

function normalizeStringArray(value, fieldName, configPath, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(500, `${fieldName} is required in ${configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    return [];
  }
  if (!Array.isArray(value)) {
    throw new HttpError(500, `${fieldName} must be an array in ${configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
  }
  return value.map((item) => String(item || '').trim()).filter(Boolean);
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

// Теневые снапшоты включены везде, где включён git: воркспейс без явной
// настройки — это ровно тот случай, где работа копится в рабочем дереве и её
// некому защитить. Отключать приходится осознанно.
function normalizeGitSnapshotsConfig(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const config = { enabled: raw.enabled !== false };
  for (const key of ['intervalMs', 'keep', 'keepDays', 'maxFileBytes']) {
    if (raw[key] === undefined || raw[key] === null) continue;
    const numeric = Number(raw[key]);
    if (Number.isFinite(numeric)) config[key] = numeric;
  }
  const exclude = Array.isArray(raw.exclude)
    ? raw.exclude.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (exclude.length) config.exclude = exclude;
  return config;
}

function normalizeGitConfig(value) {
  if (value === false) {
    return { enabled: false, required: false, commitPrefix: 'itera', snapshots: { enabled: false } };
  }
  if (value === true || value === undefined || value === null) {
    return { enabled: true, required: false, commitPrefix: 'itera', snapshots: normalizeGitSnapshotsConfig(null) };
  }

  const raw = typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: raw.enabled !== false,
    required: raw.required === true,
    commitPrefix: String(raw.commitPrefix || 'itera').trim() || 'itera',
    snapshots: normalizeGitSnapshotsConfig(raw.snapshots),
  };
}

function assertInsideBaseRoot(baseRoot, absolutePath, configPath) {
  const relation = path.relative(baseRoot, absolutePath);
  if (relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new HttpError(
      500,
      `Workspace root escapes registry root in ${configPath}: ${absolutePath}`,
      undefined,
      'WORKSPACE_ROOT_ESCAPES_REGISTRY'
    );
  }
  return relation || '.';
}

function normalizeWorkspaceRoot(baseRoot, rawRoot, configPath) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
    throw new HttpError(500, `Workspace root is required in ${configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
  }

  const trimmed = rawRoot.trim().replace(/\\/g, '/');
  if (trimmed.includes('\0')) {
    throw new HttpError(500, `Workspace root contains a null byte in ${configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
  }

  if (path.isAbsolute(trimmed)) {
    const absolutePath = path.resolve(trimmed);
    const relation = path.relative(baseRoot, absolutePath);
    const insideBaseRoot = relation === '' || (!relation.startsWith('..') && !path.isAbsolute(relation));
    return {
      absolutePath,
      relativePath: insideBaseRoot
        ? (relation || '.').replace(/\\/g, '/')
        : absolutePath.replace(/\\/g, '/')
    };
  }

  const absolutePath = path.resolve(baseRoot, ...trimmed.split('/').filter(Boolean));
  const relativePath = assertInsideBaseRoot(baseRoot, absolutePath, configPath).replace(/\\/g, '/');
  return { absolutePath, relativePath };
}

function normalizeContainerPort(value, configPath, workspaceId) {
  if (value === undefined || value === null || value === '') return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(
      500,
      `Invalid runner container previewPort for workspace ${workspaceId} in ${configPath}.`,
      undefined,
      'WORKSPACE_RUNNER_PORT_INVALID'
    );
  }
  return port;
}

function normalizeTrustedDelegatedBindings(value, configPath) {
  const raw = String(value || '').trim();
  if (!raw) return new Map();

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new HttpError(
      500,
      `ITERA_DELEGATED_WORKSPACES_JSON is invalid JSON: ${error.message}`,
      undefined,
      'WORKSPACE_DELEGATED_BINDINGS_INVALID'
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(
      500,
      'ITERA_DELEGATED_WORKSPACES_JSON must be an object keyed by workspace id.',
      undefined,
      'WORKSPACE_DELEGATED_BINDINGS_INVALID'
    );
  }

  const bindings = new Map();
  for (const [workspaceId, value] of Object.entries(parsed)) {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw new HttpError(
        500,
        `Invalid delegated workspace id in ${configPath}: ${workspaceId || '(missing)'}.`,
        undefined,
        'WORKSPACE_DELEGATED_BINDINGS_INVALID'
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(
        500,
        `Delegated binding for workspace ${workspaceId} must be an object.`,
        undefined,
        'WORKSPACE_DELEGATED_BINDINGS_INVALID'
      );
    }

    const arenaProjectId = String(value.arenaProjectId || '').trim();
    const rawPreviewUrl = String(value.previewUrl || '').trim();
    let previewUrl;
    try {
      const parsedUrl = new URL(rawPreviewUrl);
      if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
        throw new Error('previewUrl must be an HTTP(S) URL without credentials');
      }
      previewUrl = parsedUrl.toString();
    } catch (error) {
      throw new HttpError(
        500,
        `Invalid delegated previewUrl for workspace ${workspaceId}: ${error.message}`,
        undefined,
        'WORKSPACE_DELEGATED_BINDINGS_INVALID'
      );
    }

    if (!arenaProjectId) {
      throw new HttpError(
        500,
        `Delegated binding for workspace ${workspaceId} requires arenaProjectId.`,
        undefined,
        'WORKSPACE_DELEGATED_BINDINGS_INVALID'
      );
    }

    bindings.set(workspaceId, { arenaProjectId, previewUrl });
  }
  return bindings;
}

function normalizeRunnerConfig(value, workspaceId, rootRelative, configPath, trustedDelegatedBinding = null) {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw new HttpError(
      500,
      `Workspace ${workspaceId} runner must be an object in ${configPath}.`,
      undefined,
      'WORKSPACE_RUNNER_INVALID'
    );
  }

  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = String(raw.mode || raw.type || 'container').trim().toLowerCase();
  const previewOwner = String(raw.preview?.owner || '').trim().toLowerCase();

  if (mode === 'delegated' || previewOwner) {
    throw new HttpError(
      500,
      `Workspace ${workspaceId} cannot self-declare Arena preview ownership.`,
      undefined,
      'WORKSPACE_RUNNER_DELEGATED_UNTRUSTED'
    );
  }

  if (!RUNNER_MODES.has(mode)) {
    throw new HttpError(
      500,
      `Invalid runner mode for workspace ${workspaceId}: ${mode || '(missing)'}.`,
      { allowedModes: Array.from(RUNNER_MODES) },
      'WORKSPACE_RUNNER_MODE_INVALID'
    );
  }

  let normalized;
  if (mode === 'webcontainer') {
    // WebContainer previews read the project's own .itera/preview.json for the
    // start command and port (same contract as the Docker runner). The platform
    // config only selects the runtime, so no startCommand lives here anymore.
    normalized = {
      mode,
      webcontainer: {}
    };
  } else {
    const rawContainer = raw.container && typeof raw.container === 'object' && !Array.isArray(raw.container)
      ? raw.container
      : {};

    const name = String(rawContainer.name || `itera-project-${workspaceId}`).trim();
    if (!CONTAINER_NAME_PATTERN.test(name)) {
      throw new HttpError(
        500,
        `Invalid runner container name for workspace ${workspaceId}: ${name || '(missing)'}.`,
        undefined,
        'WORKSPACE_RUNNER_CONTAINER_NAME_INVALID'
      );
    }

    const image = String(rawContainer.image || DEFAULT_RUNNER_IMAGE).trim();
    if (!image) {
      throw new HttpError(
        500,
        `Runner container image is required for workspace ${workspaceId}.`,
        undefined,
        'WORKSPACE_RUNNER_IMAGE_REQUIRED'
      );
    }

    const workdir = String(rawContainer.workdir || rawContainer.projectDir || DEFAULT_RUNNER_WORKDIR).trim();
    if (!workdir.startsWith('/')) {
      throw new HttpError(
        500,
        `Runner container workdir must be absolute for workspace ${workspaceId}.`,
        { workdir },
        'WORKSPACE_RUNNER_WORKDIR_INVALID'
      );
    }

    normalized = {
      mode,
      http: raw.http && typeof raw.http === 'object' && !Array.isArray(raw.http) ? raw.http : undefined,
      app: raw.app && typeof raw.app === 'object' && !Array.isArray(raw.app) ? raw.app : undefined,
      container: {
        enabled: true,
        name,
        image,
        workdir,
        projectDir: workdir,
        workspaceRoot: String(rawContainer.workspaceRoot || rootRelative || '.').trim() || '.',
        previewPort: normalizeContainerPort(rawContainer.previewPort, configPath, workspaceId),
      },
    };
  }

  if (!trustedDelegatedBinding) return normalized;

  return {
    ...normalized,
    app: {
      ...(normalized.app || {}),
      enabled: false
    },
    preview: {
      owner: 'arena',
      arenaProjectId: trustedDelegatedBinding.arenaProjectId,
      previewUrl: trustedDelegatedBinding.previewUrl
    }
  };
}

function assertWorkspaceEntry(raw, configPath) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(500, `Invalid workspace entry in ${configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
  }

  const id = String(raw.id || '').trim();
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new HttpError(500, `Invalid workspace id in ${configPath}: ${id || '(missing)'}`, undefined, 'WORKSPACE_ID_INVALID');
  }

  if (!Array.isArray(raw.allowed) || !raw.allowed.length) {
    throw new HttpError(500, `Workspace ${id} must declare allowed paths.`, undefined, 'WORKSPACE_ALLOWED_REQUIRED');
  }

  return id;
}

function workspaceToProject(workspace) {
  const source = workspace && typeof workspace === 'object' ? workspace : null;
  if (!source) throw new HttpError(500, 'Workspace is required.', undefined, 'WORKSPACE_REQUIRED');

  return {
    ...source,
    id: CANONICAL_PROJECT_ID,
    label: source.label || source.name || source.id,
    protocolProject: CANONICAL_PROJECT_ID,
    workspaceId: source.id,
    workspaceLabel: source.label || source.name || source.id,
    workspaceRootRelative: source.rootRelative,
    isAllowedPath: source.isAllowedPath,
    runner: source.runner,
  };
}

function slugWorkspaceId(value) {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);

  if (WORKSPACE_ID_PATTERN.test(slug)) return slug;
  return `workspace-${Date.now().toString(36)}`.slice(0, 64);
}

function normalizeNewWorkspaceInput(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const name = String(input.name || input.label || input.title || input.id || '').trim();
  const explicitId = String(input.id || '').trim();
  const id = explicitId || slugWorkspaceId(name);

  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new HttpError(400, `Invalid workspace id: ${id || '(missing)'}.`, undefined, 'WORKSPACE_ID_INVALID');
  }

  const label = name || id;
  const root = `${CREATED_WORKSPACE_ROOT_PREFIX}${id}`;
  const runnerInput = input.runner && typeof input.runner === 'object' && !Array.isArray(input.runner)
    ? input.runner
    : {};
  const runnerMode = String(runnerInput.mode || 'container').trim().toLowerCase();

  if (!RUNNER_MODES.has(runnerMode)) {
    throw new HttpError(
      400,
      `Invalid runner mode: ${runnerMode || '(missing)'}.`,
      { allowedModes: Array.from(RUNNER_MODES) },
      'WORKSPACE_RUNNER_MODE_INVALID'
    );
  }

  return { id, label, root, runnerMode };
}

function normalizeExistingWorkspaceInput(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const name = String(input.name || input.label || input.title || input.id || '').trim();
  const explicitId = String(input.id || '').trim();
  const id = explicitId || slugWorkspaceId(name);
  const rawRoot = String(input.rootPath || input.root || '').trim();

  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new HttpError(400, `Invalid workspace id: ${id || '(missing)'}.`, undefined, 'WORKSPACE_ID_INVALID');
  }
  if (!rawRoot) {
    throw new HttpError(400, 'Existing workspace rootPath is required.', undefined, 'WORKSPACE_ROOT_REQUIRED');
  }
  if (!path.isAbsolute(rawRoot)) {
    throw new HttpError(
      400,
      'Existing workspace rootPath must be absolute.',
      { rootPath: rawRoot },
      'WORKSPACE_ROOT_ABSOLUTE_REQUIRED'
    );
  }

  const runnerInput = input.runner && typeof input.runner === 'object' && !Array.isArray(input.runner)
    ? input.runner
    : {};
  const runnerMode = String(runnerInput.mode || input.runtimeMode || 'container').trim().toLowerCase();
  if (runnerMode !== 'container') {
    throw new HttpError(
      400,
      'Existing server folders require the container runtime.',
      { allowedModes: ['container'] },
      'WORKSPACE_EXISTING_RUNTIME_INVALID'
    );
  }

  return {
    id,
    label: name || id,
    root: path.resolve(rawRoot).replace(/\\/g, '/'),
    runnerMode
  };
}

function normalizePreviewConfig(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { public: raw.public === true };
}

function workspaceEntry({ id, label, root, runnerMode }) {
  return {
    id,
    name: label,
    root,
    preview: { public: false },
    observability: [],
    runner: runnerMode === 'webcontainer'
      ? {
          mode: 'webcontainer',
          webcontainer: {},
        }
      : {
          mode: 'container',
          http: {
            port: 17374,
            healthPath: '/api/runner/health',
            timeoutMs: 1500,
          },
          container: {
            enabled: true,
            name: `itera-project-${id}`,
            workspaceRoot: root,
            projectDir: DEFAULT_RUNNER_WORKDIR,
            workdir: DEFAULT_RUNNER_WORKDIR,
          },
        },
    git: {
      enabled: true,
      required: false,
      commitPrefix: id,
    },
    allowed: ['**/*'],
    denied: CREATED_WORKSPACE_DEFAULT_DENIED,
    maxFileBytes: 2 * 1024 * 1024,
    validators: [],
    afterApply: [],
  };
}

function publicWorkspace(workspace) {
  return {
    id: workspace.id,
    label: workspace.label,
    protocolProject: workspace.protocolProject,
    root: workspace.rootRelative,
    allowed: workspace.allowed,
    denied: workspace.denied,
    maxFileBytes: workspace.maxFileBytes,
    validators: workspace.validators,
    observability: workspace.observability,
    eval: workspace.eval === true,
    preview: workspace.preview,
    git: workspace.git,
    afterApply: workspace.afterApply,
    runner: workspace.runner,
  };
}

class WorkspaceRegistry {
  constructor(configPath, { env = process.env } = {}) {
    this.configPath = configPath;
    this.env = env;
    this.root = null;
    this.workspaces = new Map();
  }

  async load() {
    const data = await readJson(this.configPath);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(500, `Invalid workspace registry: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    }
    if (data.protocolProject !== CANONICAL_PROJECT_ID) {
      throw new HttpError(500, `workspace registry protocolProject must be ${CANONICAL_PROJECT_ID}.`, undefined, 'WORKSPACE_PROTOCOL_PROJECT_INVALID');
    }
    if (typeof data.root !== 'string' || !data.root.trim()) {
      throw new HttpError(500, `workspace registry root is required: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    }
    if (!Array.isArray(data.workspaces) || !data.workspaces.length) {
      throw new HttpError(500, `workspace registry must contain at least one workspace: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_EMPTY');
    }

    const baseRoot = path.resolve(data.root);
    const delegatedBindings = normalizeTrustedDelegatedBindings(
      this.env.ITERA_DELEGATED_WORKSPACES_JSON,
      this.configPath
    );
    const next = new Map();

    for (const raw of data.workspaces) {
      const id = assertWorkspaceEntry(raw, this.configPath);
      if (next.has(id)) throw new HttpError(500, `Duplicate workspace id: ${id}`, undefined, 'WORKSPACE_DUPLICATE');

      const root = normalizeWorkspaceRoot(baseRoot, raw.root, this.configPath);
      const workspace = {
        id,
        label: raw.name || raw.label || id,
        protocolProject: CANONICAL_PROJECT_ID,
        root: root.absolutePath,
        rootRelative: root.relativePath,
        allowed: normalizeStringArray(raw.allowed, `workspace ${id} allowed`, this.configPath, { required: true }),
        denied: normalizeStringArray(raw.denied, `workspace ${id} denied`, this.configPath),
        maxFileBytes: Number(raw.maxFileBytes || 2 * 1024 * 1024),
        validators: normalizeStringArray(raw.validators, `workspace ${id} validators`, this.configPath),
        observability: normalizeObservabilityChecks(raw.observability, `workspace ${id} observability`, this.configPath),
        // Единственный признак эвал-полигона. По нему расширение снимает DOM
        // после доставок; с рабочих воркспейсов DOM не собирается.
        eval: raw.eval === true,
        preview: normalizePreviewConfig(raw.preview),
        git: normalizeGitConfig(raw.git),
        afterApply: normalizeAfterApply(raw.afterApply),
        runner: normalizeRunnerConfig(
          raw.runner,
          id,
          root.relativePath,
          this.configPath,
          delegatedBindings.get(id) || null
        ),
      };

      workspace.isAllowedPath = (relativePath) => matchesAny(relativePath, workspace.allowed) && !matchesAny(relativePath, workspace.denied);
      next.set(id, workspace);
    }

    this.root = baseRoot;
    this.workspaces = next;
    return this;
  }

  get(id) {
    const workspaceId = String(id || '').trim();
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) throw new HttpError(404, `Unknown workspace: ${workspaceId || '(missing)'}.`, undefined, 'UNKNOWN_WORKSPACE');
    return workspace;
  }

  getProject(id) {
    return workspaceToProject(this.get(id));
  }

  registryForWorkspace(id) {
    const project = this.getProject(id);
    return {
      get(projectId) {
        const requestedProjectId = String(projectId || '').trim();
        if (requestedProjectId !== CANONICAL_PROJECT_ID) {
          throw new HttpError(404, `Unknown project: ${requestedProjectId || '(missing)'}. Use project: ${CANONICAL_PROJECT_ID}.`, undefined, 'UNKNOWN_PROJECT');
        }
        return project;
      },
      listPublic() {
        return [{
          id: project.id,
          label: project.label,
          workspaceId: project.workspaceId,
          workspaceLabel: project.workspaceLabel,
          root: project.workspaceRootRelative,
          allowed: project.allowed,
          denied: project.denied,
          maxFileBytes: project.maxFileBytes,
          validators: project.validators,
          observability: project.observability,
          git: project.git,
          afterApply: project.afterApply,
          runner: project.runner,
        }];
      },
    };
  }

  async create(input = {}) {
    const data = await readJson(this.configPath);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(500, `Invalid workspace registry: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    }

    const baseRoot = path.resolve(data.root || this.root || '/project');
    const nextWorkspace = normalizeNewWorkspaceInput(input);

    if ((data.workspaces || []).some((workspace) => String(workspace?.id || '') === nextWorkspace.id)) {
      throw new HttpError(409, `Workspace already exists: ${nextWorkspace.id}.`, undefined, 'WORKSPACE_ALREADY_EXISTS');
    }

    const root = normalizeWorkspaceRoot(baseRoot, nextWorkspace.root, this.configPath);
    if (!root.relativePath.startsWith(CREATED_WORKSPACE_ROOT_PREFIX)) {
      throw new HttpError(
        400,
        `New workspaces must be created under ${CREATED_WORKSPACE_ROOT_PREFIX}.`,
        { root: root.relativePath },
        'WORKSPACE_ROOT_NOT_CREATABLE'
      );
    }

    const entry = workspaceEntry({
      id: nextWorkspace.id,
      label: nextWorkspace.label,
      root: root.relativePath,
      runnerMode: nextWorkspace.runnerMode
    });

    const nextData = {
      ...data,
      workspaces: [...(Array.isArray(data.workspaces) ? data.workspaces : []), entry],
    };

    await ensureDir(root.absolutePath);
    await writeJsonAtomic(this.configPath, nextData);
    await this.load();

    return this.get(nextWorkspace.id);
  }

  async registerExisting(input = {}) {
    const data = await readJson(this.configPath);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(500, `Invalid workspace registry: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    }

    const baseRoot = path.resolve(data.root || this.root || '/project');
    const nextWorkspace = normalizeExistingWorkspaceInput(input);
    const existing = Array.isArray(data.workspaces) ? data.workspaces : [];

    if (existing.some((workspace) => String(workspace?.id || '') === nextWorkspace.id)) {
      throw new HttpError(409, `Workspace already exists: ${nextWorkspace.id}.`, undefined, 'WORKSPACE_ALREADY_EXISTS');
    }

    const root = normalizeWorkspaceRoot(baseRoot, nextWorkspace.root, this.configPath);
    const duplicateRoot = existing.find((workspace) => {
      try {
        return normalizeWorkspaceRoot(baseRoot, workspace?.root, this.configPath).absolutePath === root.absolutePath;
      } catch {
        return false;
      }
    });
    if (duplicateRoot) {
      throw new HttpError(
        409,
        `Workspace root is already registered by ${duplicateRoot.id}.`,
        { workspaceId: duplicateRoot.id, rootPath: root.absolutePath },
        'WORKSPACE_ROOT_ALREADY_REGISTERED'
      );
    }

    let stat;
    try {
      stat = await fs.stat(root.absolutePath);
      await fs.access(root.absolutePath, fsConstants.R_OK | fsConstants.W_OK);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new HttpError(404, 'Existing workspace folder was not found.', { rootPath: root.absolutePath }, 'WORKSPACE_ROOT_NOT_FOUND');
      }
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw new HttpError(403, 'Existing workspace folder is not readable and writable by Gate.', { rootPath: root.absolutePath }, 'WORKSPACE_ROOT_FORBIDDEN');
      }
      throw error;
    }
    if (!stat.isDirectory()) {
      throw new HttpError(422, 'Existing workspace rootPath must point to a directory.', { rootPath: root.absolutePath }, 'WORKSPACE_ROOT_NOT_DIRECTORY');
    }

    const entry = workspaceEntry({
      id: nextWorkspace.id,
      label: nextWorkspace.label,
      root: root.relativePath,
      runnerMode: nextWorkspace.runnerMode
    });
    await writeJsonAtomic(this.configPath, {
      ...data,
      workspaces: [...existing, entry],
    });
    await this.load();

    return this.get(nextWorkspace.id);
  }

  async setPreviewPublic(id, value) {
    const workspaceId = String(id || '').trim();
    const data = await readJson(this.configPath);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(500, `Invalid workspace registry: ${this.configPath}`, undefined, 'WORKSPACE_CONFIG_INVALID');
    }

    const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    const index = workspaces.findIndex((workspace) => String(workspace?.id || '').trim() === workspaceId);
    if (index < 0) {
      throw new HttpError(404, `Unknown workspace: ${workspaceId || '(missing)'}.`, undefined, 'UNKNOWN_WORKSPACE');
    }

    const nextPublic = value === true;
    const currentPublic = normalizePreviewConfig(workspaces[index].preview).public;
    if (currentPublic === nextPublic) {
      return { changed: false, workspace: this.get(workspaceId) };
    }

    const nextWorkspaces = [...workspaces];
    nextWorkspaces[index] = {
      ...nextWorkspaces[index],
      preview: { public: nextPublic }
    };
    await writeJsonAtomic(this.configPath, { ...data, workspaces: nextWorkspaces });
    await this.load();
    return { changed: true, workspace: this.get(workspaceId) };
  }

  listPublic() {
    return Array.from(this.workspaces.values()).map(publicWorkspace);
  }
}

module.exports = {
  WORKSPACE_ID_PATTERN,
  WorkspaceRegistry,
  normalizeRunnerConfig,
  normalizeTrustedDelegatedBindings,
  workspaceToProject,
};
