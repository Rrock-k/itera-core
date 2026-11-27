(function (root, factory) {
  'use strict';

  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraSessionBindingsClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function trimString(value, maxLength = 1000) {
    const text = String(value || '').trim();
    return text ? text.slice(0, maxLength) : null;
  }

  function normalizeProviderId(value) {
    const providerId = String(value || '').trim().toLowerCase();
    if (!providerId) throw new Error('providerId is required');
    return providerId;
  }

  function normalizeSessionKey(value) {
    const sessionKey = String(value || '').trim();
    if (!sessionKey) throw new Error('sessionKey is required');
    return sessionKey;
  }

  function normalizeWorkspaceId(value) {
    const workspaceId = String(value || '').trim();
    if (!workspaceId) throw new Error('workspaceId is required');
    return workspaceId;
  }

  function sessionToBindingRequest(session, workspaceId = null) {
    const source = session && typeof session === 'object' ? session : {};
    const providerId = normalizeProviderId(source.providerId || source.provider);
    const sessionKey = normalizeSessionKey(source.sessionKey || source.key);

    const request = {
      providerId,
      sessionKey,
      title: trimString(source.title, 300),
      url: trimString(source.url, 1000)
    };

    if (workspaceId !== null && workspaceId !== undefined) {
      request.workspaceId = normalizeWorkspaceId(workspaceId);
    }

    return request;
  }

  function assertRequestJson(requestJson) {
    if (typeof requestJson !== 'function') {
      throw new Error('requestJson function is required');
    }
  }

  function createSessionBindingsClient({ requestJson } = {}) {
    assertRequestJson(requestJson);

    return {
      async listWorkspaces() {
        return requestJson('/api/workspaces');
      },

      async createWorkspace(workspace) {
        const source = workspace && typeof workspace === 'object' && !Array.isArray(workspace)
          ? workspace
          : { name: workspace };
        return requestJson('/api/workspaces', {
          method: 'POST',
          body: source
        });
      },

      async listBindings() {
        return requestJson('/api/session-bindings');
      },

      async resolveSessionBinding(session) {
        return requestJson('/api/session-bindings/resolve', {
          method: 'POST',
          body: sessionToBindingRequest(session)
        });
      },

      async bindSessionToWorkspace(session, workspaceId) {
        return requestJson('/api/session-bindings/bind', {
          method: 'POST',
          body: sessionToBindingRequest(session, workspaceId)
        });
      },

      // Explicit dangerous verb: moves an already-bound chat to another
      // workspace. Only confirmed UI actions may call this.
      async rebindSessionToWorkspace(session, workspaceId) {
        return requestJson('/api/session-bindings/rebind', {
          method: 'POST',
          body: sessionToBindingRequest(session, workspaceId)
        });
      },

      async setPrimarySession(session) {
        return requestJson('/api/session-bindings/set-primary', {
          method: 'POST',
          body: sessionToBindingRequest(session)
        });
      },

      async unbindSession(session) {
        return requestJson('/api/session-bindings/unbind', {
          method: 'POST',
          body: sessionToBindingRequest(session)
        });
      }
    };
  }

  return {
    createSessionBindingsClient,
    normalizeProviderId,
    normalizeSessionKey,
    normalizeWorkspaceId,
    sessionToBindingRequest
  };
});