'use strict';

const path = require('node:path');
const { ensureDir, HttpError, nowIso, readJson, sha256, writeJsonAtomic } = require('./util');
const { MAIN_TASK_QUEUE_ID, normalizeTaskQueueId } = require('./task-operations');

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const MAX_SESSION_KEY_LENGTH = 512;

function normalizeProviderId(value) {
  const providerId = String(value || '').trim().toLowerCase();
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    throw new HttpError(400, `Invalid provider id: ${providerId || '(missing)'}.`, undefined, 'PROVIDER_ID_INVALID');
  }
  return providerId;
}

function normalizeSessionKey(value) {
  const sessionKey = String(value || '').trim();
  if (!sessionKey) throw new HttpError(400, 'Session key is required.', undefined, 'SESSION_KEY_REQUIRED');
  if (sessionKey.length > MAX_SESSION_KEY_LENGTH) {
    throw new HttpError(400, 'Session key is too long.', { maxLength: MAX_SESSION_KEY_LENGTH }, 'SESSION_KEY_TOO_LONG');
  }
  if (sessionKey.includes('\0')) throw new HttpError(400, 'Session key contains a null byte.', undefined, 'SESSION_KEY_INVALID');
  return sessionKey;
}

function splitProviderPrefix(sessionKey) {
  const separator = sessionKey.indexOf(':');
  if (separator === -1) return { prefix: '', location: sessionKey };
  const prefix = sessionKey.slice(0, separator);
  const location = sessionKey.slice(separator + 1);
  if (!PROVIDER_ID_PATTERN.test(prefix) || location.startsWith('//')) {
    return { prefix: '', location: sessionKey };
  }
  return { prefix: `${prefix}:`, location };
}

function stripMatchingProviderPrefix(providerId, sessionKey) {
  const { prefix, location } = splitProviderPrefix(sessionKey);
  return prefix === `${providerId}:` ? location : sessionKey;
}

function locationFromSessionKeyLocation(location) {
  if (/^https?:\/\//i.test(location)) {
    try {
      const parsed = new URL(location);
      return { host: parsed.hostname.toLowerCase(), path: parsed.pathname || '/' };
    } catch {
      return null;
    }
  }
  const slash = location.indexOf('/');
  if (slash === -1) return { host: location.toLowerCase(), path: '/' };
  return {
    host: location.slice(0, slash).toLowerCase(),
    path: location.slice(slash) || '/'
  };
}

function canonicalChatGptSessionKey(sessionKey) {
  const parsed = locationFromSessionKeyLocation(sessionKey);
  if (!parsed || !['chatgpt.com', 'chat.openai.com'].includes(parsed.host)) return sessionKey;
  const match = parsed.path.match(/(?:^|\/)c\/([^/?#]+)/);
  if (!match) return sessionKey;
  return `${parsed.host}/c/${match[1]}`;
}

function canonicalSessionKey(providerId, sessionKey) {
  const location = stripMatchingProviderPrefix(providerId, sessionKey);
  return providerId === 'chatgpt' ? canonicalChatGptSessionKey(location) : location;
}

function canonicalSessionUrl(providerId, sessionKey, value = '') {
  const location = locationFromSessionKeyLocation(sessionKey);
  if (providerId === 'google-ai-mode' && location) {
    const match = location.path.match(/^\/search\/ai\/([^/?#]+)/);
    if (match) return `https://${location.host}/search?udm=50&mtid=${encodeURIComponent(match[1])}`;
  }
  if (location?.host?.includes('.') && location.path && location.path !== '/') {
    return `https://${location.host}${location.path}`;
  }

  const fallback = normalizeOptionalString(value, 1000);
  if (!fallback) return null;
  try {
    const parsed = new URL(fallback);
    parsed.searchParams.delete('iteraSessionId');
    parsed.searchParams.delete('iteraProjectId');
    parsed.searchParams.delete('iteraSessionManager');
    return parsed.href;
  } catch {
    return fallback;
  }
}

// A key like "chatgpt:chatgpt.com/" points at a provider home page, not a
// conversation. Binding it would capture every new chat opened from that page.
function isTransientSessionKey(sessionKey) {
  const separator = sessionKey.indexOf(':');
  const location = separator === -1 ? sessionKey : sessionKey.slice(separator + 1);
  const slash = location.indexOf('/');
  if (slash === -1) return false;
  const path = location.slice(slash);
  if (path === '/') return true;
  if (location.startsWith('aistudio.google.com/') && path === '/prompts/new_chat') return true;
  return false;
}

function assertBindableSessionKey(sessionKey) {
  if (isTransientSessionKey(sessionKey)) {
    throw new HttpError(
      400,
      'Session key points at a provider home page, not a conversation. Open the chat itself and bind again.',
      { sessionKey },
      'SESSION_KEY_TRANSIENT'
    );
  }
  return sessionKey;
}

function normalizeWorkspaceId(value, workspaceRegistry) {
  const workspaceId = String(value || '').trim();
  if (!workspaceId) throw new HttpError(400, 'Workspace id is required.', undefined, 'WORKSPACE_ID_REQUIRED');
  workspaceRegistry.get(workspaceId);
  return workspaceId;
}

function normalizeOptionalString(value, maxLength = 300) {
  const text = String(value || '').trim();
  return text ? text.slice(0, maxLength) : null;
}

function bindingKey(providerId, sessionKey) {
  return `${providerId}:${sha256(sessionKey)}`;
}

function normalizeStoredBinding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const providerId = normalizeProviderId(value.providerId || value.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(value.sessionKey));
    const workspaceId = String(value.workspaceId || value.workspace || '').trim();
    if (!workspaceId) return null;
    return {
      providerId,
      sessionKey,
      workspaceId,
      taskQueueId: normalizeTaskQueueId(value.taskQueueId || value.queueId),
      title: normalizeOptionalString(value.title),
      url: canonicalSessionUrl(providerId, sessionKey, value.url),
      primary: value.primary === true,
      auto: value.auto !== false,
      createdAt: String(value.createdAt || nowIso()),
      updatedAt: String(value.updatedAt || value.createdAt || nowIso()),
    };
  } catch (error) {
    return null;
  }
}

class SessionBindingStore {
  constructor(dataDir, workspaceRegistry) {
    this.dataDir = dataDir;
    this.workspaceRegistry = workspaceRegistry;
    this.bindingsPath = path.join(dataDir, 'session-bindings.json');
    this.bindings = new Map();
  }

  async init() {
    await ensureDir(this.dataDir);
    const stored = await readJson(this.bindingsPath, []);
    const bindings = Array.isArray(stored) ? stored : [];
    this.bindings = new Map();
    for (const raw of bindings) {
      const binding = normalizeStoredBinding(raw);
      if (!binding) continue;
      if (isTransientSessionKey(binding.sessionKey)) continue;
      try {
        this.workspaceRegistry.get(binding.workspaceId);
      } catch (error) {
        continue;
      }
      const key = bindingKey(binding.providerId, binding.sessionKey);
      const existing = this.bindings.get(key);
      if (existing && String(existing.updatedAt) >= String(binding.updatedAt)) continue;
      this.bindings.set(key, binding);
    }
    if (JSON.stringify(bindings) !== JSON.stringify(this.list())) await this.save();
    return this;
  }

  publicBinding(binding) {
    return {
      providerId: binding.providerId,
      sessionKey: binding.sessionKey,
      workspaceId: binding.workspaceId,
      taskQueueId: normalizeTaskQueueId(binding.taskQueueId),
      title: binding.title,
      url: binding.url,
      primary: binding.primary === true,
      auto: binding.auto !== false,
      createdAt: binding.createdAt,
      updatedAt: binding.updatedAt,
    };
  }

  list() {
    return Array.from(this.bindings.values())
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
      .map((binding) => this.publicBinding(binding));
  }

  resolve(input = {}) {
    const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey));
    const binding = this.bindings.get(bindingKey(providerId, sessionKey));
    return binding ? this.publicBinding(binding) : null;
  }

  // Binding is write-once (one truth): a chat binds to a workspace exactly
  // once. Re-binding the same workspace is an idempotent refresh; pointing
  // an already-bound chat at a DIFFERENT workspace is a hard conflict that
  // only the explicit rebind verb (its own confirmed UI action) may perform.
  async bind(input = {}) {
    return this.writeBinding(input, { allowRebind: false });
  }

  async rebind(input = {}) {
    return this.writeBinding(input, { allowRebind: true });
  }

  async writeBinding(input, { allowRebind }) {
    const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = assertBindableSessionKey(canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey)));
    const workspaceId = normalizeWorkspaceId(input.workspaceId || input.workspace, this.workspaceRegistry);
    const now = nowIso();
    const existing = this.bindings.get(bindingKey(providerId, sessionKey));

    if (existing && existing.workspaceId !== workspaceId && !allowRebind) {
      throw new HttpError(
        409,
        `Chat session is already bound to workspace "${existing.workspaceId}". Use the explicit rebind action to move it to "${workspaceId}".`,
        { providerId, sessionKey, boundWorkspaceId: existing.workspaceId, requestedWorkspaceId: workspaceId },
        'BINDING_ALREADY_EXISTS'
      );
    }

    const binding = {
      providerId,
      sessionKey,
      workspaceId,
      taskQueueId: existing?.workspaceId === workspaceId
        ? normalizeTaskQueueId(existing.taskQueueId)
        : MAIN_TASK_QUEUE_ID,
      title: normalizeOptionalString(input.title) || existing?.title || null,
      url: canonicalSessionUrl(providerId, sessionKey, input.url || existing?.url),
      // Moving to another workspace drops the primary mark: the new
      // workspace has its own primary chat.
      primary: existing?.workspaceId === workspaceId ? existing?.primary === true : false,
      auto: existing ? existing.auto !== false : true,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.bindings.set(bindingKey(providerId, sessionKey), binding);
    await this.save();
    return this.publicBinding(binding);
  }

  async setAuto(input = {}) {
        const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey));
    if (typeof input.auto !== 'boolean') {
      throw new HttpError(400, 'Session Auto must be a boolean.', undefined, 'SESSION_AUTO_INVALID');
    }

    const key = bindingKey(providerId, sessionKey);
    const binding = this.bindings.get(key);
    if (!binding) {
      throw new HttpError(404, 'No binding exists for this chat session.', { providerId, sessionKey }, 'BINDING_NOT_FOUND');
    }

    this.bindings.set(key, {
      ...binding,
      auto: input.auto,
      updatedAt: nowIso()
    });
    await this.save();
    return this.publicBinding(this.bindings.get(key));
  }

  // Mark a binding as the workspace's primary chat

  async setTaskQueue(input = {}) {
    const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey));
    const key = bindingKey(providerId, sessionKey);
    const binding = this.bindings.get(key);
    if (!binding) {
      throw new HttpError(404, 'No binding exists for this chat session.', { providerId, sessionKey }, 'BINDING_NOT_FOUND');
    }

    this.bindings.set(key, {
      ...binding,
      taskQueueId: normalizeTaskQueueId(input.taskQueueId || input.queueId),
      updatedAt: nowIso()
    });
    await this.save();
    return this.publicBinding(this.bindings.get(key));
  }

  // Mark a binding as the workspace's primary chat (at most one per
  // workspace); marking a new one silently unmarks the previous.
  async setPrimary(input = {}) {
    const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey));
    const key = bindingKey(providerId, sessionKey);
    const binding = this.bindings.get(key);
    if (!binding) {
      throw new HttpError(404, 'No binding exists for this chat session.', { providerId, sessionKey }, 'BINDING_NOT_FOUND');
    }
    const now = nowIso();
    for (const [otherKey, other] of this.bindings) {
      if (otherKey !== key && other.workspaceId === binding.workspaceId && other.primary === true) {
        this.bindings.set(otherKey, { ...other, primary: false, updatedAt: now });
      }
    }
    this.bindings.set(key, { ...binding, primary: true, updatedAt: now });
    await this.save();
    return this.publicBinding(this.bindings.get(key));
  }

  async unbind(input = {}) {
    const providerId = normalizeProviderId(input.providerId || input.provider);
    const sessionKey = canonicalSessionKey(providerId, normalizeSessionKey(input.sessionKey));
    const removed = this.bindings.delete(bindingKey(providerId, sessionKey));
    if (removed) await this.save();
    return { providerId, sessionKey, removed };
  }

  async save() {
    await writeJsonAtomic(this.bindingsPath, this.list());
  }
}

module.exports = {
  MAX_SESSION_KEY_LENGTH,
  PROVIDER_ID_PATTERN,
  SessionBindingStore,
  isTransientSessionKey,
  normalizeProviderId,
  normalizeSessionKey,
};
