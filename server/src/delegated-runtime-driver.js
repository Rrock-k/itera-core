'use strict';

const { HttpError } = require('./util');

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 75_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const REQUESTED_TIMEOUT_REASON = 'Preview refresh was requested, but a new serving generation was not confirmed before timeout.';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizedBaseUrl(value, fieldName) {
  const raw = String(value || '').trim();
  if (!raw) throw new HttpError(500, `${fieldName} is required for delegated preview refresh.`, undefined, 'DELEGATED_PREVIEW_CONFIG_MISSING');
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('must be an HTTP(S) URL without credentials');
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch (error) {
    throw new HttpError(500, `${fieldName} is invalid: ${error.message}`, undefined, 'DELEGATED_PREVIEW_CONFIG_INVALID');
  }
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readGeneration(fetchImpl, generationUrl, token, requestTimeoutMs) {
  try {
    const response = await fetchWithTimeout(fetchImpl, generationUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-arena-preview-refresh-token': token
      }
    }, requestTimeoutMs);
    if (!response.ok) {
      return { ok: false, error: `Generation endpoint returned HTTP ${response.status}.` };
    }

    let body;
    try {
      body = await response.json();
    } catch (error) {
      return { ok: false, error: `Generation endpoint returned invalid JSON: ${error.message}` };
    }

    const generation = body && typeof body === 'object' && !Array.isArray(body)
      ? body.generation
      : null;
    if (generation === undefined || generation === null || String(generation).trim() === '') {
      return { ok: false, error: 'Generation endpoint returned an empty generation.' };
    }
    return { ok: true, generation };
  } catch (error) {
    return { ok: false, error: `Generation endpoint request failed: ${error.message}` };
  }
}

async function requestRefresh(fetchImpl, refreshUrl, token, requestTimeoutMs) {
  try {
    const response = await fetchWithTimeout(fetchImpl, refreshUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-arena-preview-refresh-token': token
      },
      body: '{}'
    }, requestTimeoutMs);

    if (!response.ok) {
      return { ok: false, error: `Arena refresh endpoint returned HTTP ${response.status}.` };
    }

    let body;
    try {
      body = await response.json();
    } catch (error) {
      return { ok: false, error: `Arena refresh endpoint returned invalid JSON: ${error.message}` };
    }

    if (body?.success !== true) {
      return { ok: false, error: 'Arena refresh endpoint did not confirm success.' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Arena refresh request failed: ${error.message}` };
  }
}

function delegatedRuntimePayload(workspace, action, state, { generation = null, error = null } = {}) {
  const ready = state === 'ready';
  const previewBinding = workspace?.runner?.preview || {};
  return {
    ok: state !== 'failed',
    schema: 'itera.runtime.v1',
    workspaceId: workspace.id,
    target: 'delegated',
    action,
    state,
    managed: true,
    actions: ['ensure', 'restart', 'status'],
    preview: {
      kind: 'external',
      ready,
      url: ready ? previewBinding.previewUrl : null
    },
    runner: {
      provider: 'arena',
      projectId: previewBinding.arenaProjectId
    },
    logs: [],
    error,
    generation
  };
}

function createDelegatedRuntimeDriver({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  now = Date.now,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new HttpError(500, 'Fetch is required for delegated runtime.', undefined, 'DELEGATED_PREVIEW_FETCH_MISSING');
  }

  function config(workspace) {
    const previewBinding = workspace?.runner?.preview || {};
    if (previewBinding.owner !== 'arena') {
      throw new HttpError(500, 'Workspace has no trusted Arena delegated binding.', undefined, 'DELEGATED_PREVIEW_BINDING_MISSING');
    }

    const governanceUrl = normalizedBaseUrl(env.ITERA_ARENA_GOVERNANCE_URL, 'ITERA_ARENA_GOVERNANCE_URL');
    const token = String(env.ITERA_ARENA_PREVIEW_REFRESH_TOKEN || '').trim();
    if (!token) {
      throw new HttpError(500, 'ITERA_ARENA_PREVIEW_REFRESH_TOKEN is required for delegated preview refresh.', undefined, 'DELEGATED_PREVIEW_CONFIG_MISSING');
    }

    const arenaProjectId = String(previewBinding.arenaProjectId || '').trim();
    if (!arenaProjectId) {
      throw new HttpError(500, 'Trusted delegated binding requires arenaProjectId.', undefined, 'DELEGATED_PREVIEW_BINDING_MISSING');
    }

    return {
      generationUrl: `${governanceUrl}/api/admin/ctl/projects/${encodeURIComponent(arenaProjectId)}/preview-status`,
      refreshUrl: `${governanceUrl}/api/admin/ctl/projects/${encodeURIComponent(arenaProjectId)}/preview-refresh`,
      token
    };
  }

  async function status(workspace, action = 'status') {
    let urls;
    try {
      urls = config(workspace);
    } catch (error) {
      return delegatedRuntimePayload(workspace, action, 'failed', { error: error.message });
    }

    const observed = await readGeneration(fetchImpl, urls.generationUrl, urls.token, requestTimeoutMs);
    return observed.ok
      ? delegatedRuntimePayload(workspace, action, 'ready', { generation: observed.generation })
      : delegatedRuntimePayload(workspace, action, 'failed', { error: observed.error });
  }

  async function refresh(workspace, action) {
    let urls;
    try {
      urls = config(workspace);
    } catch (error) {
      return delegatedRuntimePayload(workspace, action, 'failed', { error: error.message });
    }

    const baseline = await readGeneration(fetchImpl, urls.generationUrl, urls.token, requestTimeoutMs);
    if (!baseline.ok) {
      return delegatedRuntimePayload(workspace, action, 'failed', { error: baseline.error });
    }

    const requested = await requestRefresh(fetchImpl, urls.refreshUrl, urls.token, requestTimeoutMs);
    if (!requested.ok) {
      return delegatedRuntimePayload(workspace, action, 'failed', {
        generation: baseline.generation,
        error: requested.error
      });
    }

    const deadline = now() + refreshTimeoutMs;
    while (now() < deadline) {
      await sleepImpl(pollIntervalMs);
      const observed = await readGeneration(fetchImpl, urls.generationUrl, urls.token, requestTimeoutMs);
      if (observed.ok && String(observed.generation) !== String(baseline.generation)) {
        return delegatedRuntimePayload(workspace, action, 'ready', { generation: observed.generation });
      }
    }

    return delegatedRuntimePayload(workspace, action, 'requested', {
      generation: baseline.generation,
      error: REQUESTED_TIMEOUT_REASON
    });
  }

  return {
    target: 'delegated',
    status(workspace) {
      return status(workspace, 'status');
    },
    ensure(workspace) {
      return status(workspace, 'ensure');
    },
    restart(workspace) {
      return refresh(workspace, 'restart');
    },
    afterApply(workspace) {
      return refresh(workspace, 'afterApply');
    }
  };
}

module.exports = {
  REQUESTED_TIMEOUT_REASON,
  createDelegatedRuntimeDriver,
  delegatedRuntimePayload,
  readGeneration,
  requestRefresh
};
