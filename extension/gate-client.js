'use strict';

// GateClient is the extension-side client for the single server Gate API.
//
// Architecture rule:
// - Gate is the server API.
// - Extension is only a frontend.
// - WebContainer is only a runtime target, not a local backend.

(function initIteraGateClient(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraGateClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  function cleanId(value = '') {
    return String(value || '').trim();
  }

  function cleanObject(value = {}) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function notImplemented(name) {
    return async () => {
      throw new Error(`Gate.${name} is declared but has no server route yet.`);
    };
  }

  function requireRequestJson(requestJson) {
    if (typeof requestJson !== 'function') throw new Error('Gate client requires requestJson.');
    return requestJson;
  }

  function assertObject(value, methodName, label = 'input') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${methodName} ${label} must be an object.`);
    }
    return value;
  }

  function requireString(value, methodName, fieldName) {
    const text = cleanId(value);
    if (!text) throw new Error(`${methodName} requires ${fieldName}.`);
    return text;
  }

  function optionalString(value) {
    const text = cleanId(value);
    return text || undefined;
  }

  function optionalText(value, maxLength = 1000) {
    const text = cleanId(value);
    return text ? text.slice(0, maxLength) : null;
  }

  function normalizeSession(input = {}, methodName = 'Gate.session') {
    const source = cleanObject(input.session || input.source || input);
    const providerId = cleanId(source.providerId || source.provider).toLowerCase();
    const sessionKey = cleanId(source.sessionKey || source.key || input.sessionKey || input.key);

    if (!providerId) throw new Error(`${methodName} requires session.providerId.`);
    if (!sessionKey) throw new Error(`${methodName} requires session.sessionKey.`);

    return {
      ...source,
      providerId,
      sessionKey,
      key: source.key || sessionKey,
      title: source.title || input.title || null,
      url: source.url || input.sessionUrl || input.url || null
    };
  }

  function sessionBindingBody(input = {}, workspaceId = undefined, methodName = 'Gate.sessionBinding') {
    const session = normalizeSession(input, methodName);
    const body = {
      providerId: session.providerId,
      sessionKey: session.sessionKey,
      title: optionalText(session.title, 300),
      url: optionalText(session.url, 1000)
    };

    if (workspaceId !== undefined && workspaceId !== null) {
      body.workspaceId = requireString(workspaceId, methodName, 'workspaceId');
    }

    return body;
  }

  function normalizeWorkspaceRoute(input = {}, methodName = 'Gate.route') {
    const value = assertObject(input, methodName);
    const workspaceId = cleanId(value.workspaceId || value.workspace || value.projectId || value.project);
    if (!workspaceId) throw new Error(`${methodName} requires workspaceId.`);
    return {
      ...value,
      workspaceId,
      session: value.session ? normalizeSession(value, methodName) : undefined
    };
  }

  function requestBody(input = {}) {
    return cleanObject(input.body || input);
  }

  function assertOkResponse(response, methodName) {
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw new Error(`${methodName} returned a non-object response.`);
    }

    if (response.ok === false) {
      const message = response.error?.message || response.error || `${methodName} failed.`;
      throw new Error(message);
    }

    return response;
  }

  async function callJson(requestJson, methodName, path, options = {}) {
    const response = await requestJson(path, options);
    return assertOkResponse(response, methodName);
  }

  function workspaceListFrom(data = {}) {
    return Array.isArray(data.workspaces)
      ? data.workspaces
      : Array.isArray(data.projects)
        ? data.projects
        : [];
  }

  function projectListFrom(data = {}) {
    return Array.isArray(data.projects)
      ? data.projects
      : workspaceListFrom(data).map((workspace) => ({
        ...workspace,
        title: workspace.title || workspace.name || workspace.label || workspace.id
      }));
  }

  function bindingListFrom(data = {}) {
    return Array.isArray(data.bindings) ? data.bindings : [];
  }

  function appendWorkspaceRouteParams(query, input = {}) {
    const source = cleanObject(input);
    const session = cleanObject(source.session);
    const workspaceId = cleanId(source.workspaceId || source.workspace);
    const providerId = cleanId(source.providerId || source.provider || session.providerId || session.provider);
    const sessionKey = cleanId(source.sessionKey || source.key || session.sessionKey || session.key);
    const title = cleanId(source.title || session.title);
    const sessionUrl = cleanId(source.sessionUrl || source.url || session.url);

    if (workspaceId) query.set('workspaceId', workspaceId);
    if (providerId) query.set('providerId', providerId);
    if (sessionKey) query.set('sessionKey', sessionKey);
    if (title) query.set('title', title);
    if (sessionUrl) query.set('sessionUrl', sessionUrl);
    return query;
  }

  function gateQuery(input = {}) {
    return appendWorkspaceRouteParams(new URLSearchParams(), input).toString();
  }

  function activityItemFromEvent(event = {}) {
    const payload = cleanObject(event.payload);
    return {
      key: payload.key || `event:${event.id}`,
      kind: payload.kind || payload.type || event.type || 'event',
      status: payload.status || 'recorded',
      id: payload.id || payload.requestId || payload.payloadId || payload.changeId || String(event.id || ''),
      requestId: payload.requestId || null,
      payloadId: payload.payloadId || null,
      projectId: payload.projectId || null,
      workspaceId: payload.workspaceId || event.workspaceId || null,
      changeId: payload.changeId || null,
      title: payload.title || payload.summary || event.type || 'Event',
      summary: payload.summary || null,
      detail: payload.detail || payload.message || null,
      error: payload.error || null,
      source: payload.source || null,
      audit: payload.audit || null,
      createdAt: payload.createdAt || event.at || null,
      createdAtIso: payload.createdAtIso || event.at || null,
      updatedAt: Date.parse(payload.updatedAt || event.at || '') || null,
      updatedAtIso: payload.updatedAtIso || event.at || null,
      history: Array.isArray(payload.history) ? payload.history : [],
      rawEvent: event
    };
  }

  function activityItemFromRecord(record = {}) {
    const source = cleanObject(record);
    const activityType = source.activityType || source.type || source.kind || 'activity';
    return {
      key: source.key || source.id || `activity:${activityType}`,
      kind: activityType,
      status: source.status || source.reportStatus || source.deliveryStatus || 'recorded',
      id: source.id || source.key || '',
      requestId: source.requestId || null,
      payloadId: source.payloadId || null,
      projectId: source.projectId || null,
      workspaceId: source.workspaceId || null,
      changeId: source.changeId || null,
      title: source.title || source.summary || activityType,
      summary: source.summary || null,
      detail: source.detail || source.message || source.reason || null,
      error: source.error || source.lastError || null,
      source: source.source || null,
      audit: source.audit || null,
      createdAt: source.createdAt || source.at || source.updatedAt || null,
      createdAtIso: source.createdAtIso || source.createdAt || source.at || source.updatedAt || null,
      updatedAt: Number(source.updatedAtMs || source.atMs || source.at || 0) || Date.parse(source.updatedAt || source.createdAt || source.at || '') || null,
      updatedAtIso: source.updatedAt || source.createdAt || source.at || null,
      history: Array.isArray(source.history) ? source.history : [],
      rawRecord: source
    };
  }

  function createExtensionServerClient(deps = {}) {
    const requestJson = requireRequestJson(deps.requestJson);

    return {
      kind: 'gate',

      async handshake(input = {}) {
        const body = cleanObject(input);
        const pairingCode = cleanId(body.pairingCode || body.code);
        if (pairingCode) {
          return callJson(requestJson, 'Gate.handshake', '/api/pair', {
            method: 'POST',
            body: {
              code: pairingCode,
              extensionId: body.extensionId || null
            }
          });
        }
        return callJson(requestJson, 'Gate.handshake', '/api/health');
      },

      async listProjects(input = {}) {
        const query = gateQuery(input);
        const response = await callJson(requestJson, 'Gate.listProjects', `/api/workspaces${query ? `?${query}` : ''}`);
        return {
          ...response,
          projects: projectListFrom(response),
          workspaces: workspaceListFrom(response)
        };
      },

      async createProject(input = {}) {
        const body = assertObject(input, 'Gate.createProject');
        const projectId = optionalString(body.projectId || body.workspaceId || body.id);
        const title = requireString(body.title || body.name || body.label || projectId, 'Gate.createProject', 'title');

        const response = await callJson(requestJson, 'Gate.createProject', '/api/workspaces', {
          method: 'POST',
          body: {
            ...body,
            id: projectId,
            name: title,
            title
          }
        });

        return {
          ...response,
          project: response.project || response.workspace || null,
          projects: projectListFrom(response),
          workspace: response.workspace || response.project || null,
          workspaces: workspaceListFrom(response)
        };
      },

      updateProject: notImplemented('updateProject'),

      async listSessionBindings() {
        const response = await callJson(requestJson, 'Gate.listSessionBindings', '/api/session-bindings');
        return {
          ...response,
          bindings: bindingListFrom(response)
        };
      },

      async resolveSession(input = {}) {
        const response = await callJson(requestJson, 'Gate.resolveSession', '/api/session-bindings/resolve', {
          method: 'POST',
          body: sessionBindingBody(input, undefined, 'Gate.resolveSession')
        });

        return {
          ...response,
          binding: response.binding || null,
          projectId: response.projectId || response.workspaceId || response.binding?.workspaceId || null,
          workspaceId: response.workspaceId || response.binding?.workspaceId || null
        };
      },

      async resolveSessionBinding(session = {}) {
        return this.resolveSession({ session });
      },

      async setSessionBinding(input = {}) {
        const body = assertObject(input, 'Gate.setSessionBinding');
        const workspaceId = cleanId(body.workspaceId || body.workspace || body.projectId || body.project);

        if (!workspaceId) {
          return callJson(requestJson, 'Gate.setSessionBinding', '/api/session-bindings/unbind', {
            method: 'POST',
            body: sessionBindingBody(body, undefined, 'Gate.setSessionBinding')
          });
        }

        return callJson(requestJson, 'Gate.setSessionBinding', '/api/session-bindings/bind', {
          method: 'POST',
          body: sessionBindingBody(body, workspaceId, 'Gate.setSessionBinding')
        });
      },

      async bindSessionToWorkspace(session = {}, workspaceId = '') {
        return this.setSessionBinding({ session, workspaceId });
      },

      async rebindSessionToWorkspace(session = {}, workspaceId = '') {
        const id = requireString(workspaceId, 'Gate.rebindSessionToWorkspace', 'workspaceId');
        return callJson(requestJson, 'Gate.rebindSessionToWorkspace', '/api/session-bindings/rebind', {
          method: 'POST',
          body: sessionBindingBody({ session }, id, 'Gate.rebindSessionToWorkspace')
        });
      },

      async unbindSession(session = {}) {
        return this.setSessionBinding({ session, workspaceId: null });
      },

      async setPrimarySession(session = {}) {
        return callJson(requestJson, 'Gate.setPrimarySession', '/api/session-bindings/set-primary', {
          method: 'POST',
          body: sessionBindingBody({ session }, undefined, 'Gate.setPrimarySession')
        });
      },

      sendUserMessage: notImplemented('sendUserMessage'),

      submitCommand: notImplemented('submitCommand'),
      retryCommand: notImplemented('retryCommand'),
      cancelCommand: notImplemented('cancelCommand'),

      async listRecords(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.listRecords');
        const kind = requireString(input.kind, 'Gate.listRecords', 'kind');
        const query = new URLSearchParams(gateQuery(route));
        query.set('kind', kind);
        return callJson(requestJson, 'Gate.listRecords', `/api/records?${query.toString()}`);
      },

      async setRecords(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.setRecords');
        const kind = requireString(input.kind, 'Gate.setRecords', 'kind');
        return callJson(requestJson, 'Gate.setRecords', '/api/records', {
          method: 'POST',
          body: {
            ...route,
            kind,
            items: Array.isArray(input.items) ? input.items : Array.isArray(input.records) ? input.records : []
          }
        });
      },

      async patchRecords(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.patchRecords');
        const kind = requireString(input.kind, 'Gate.patchRecords', 'kind');
        return callJson(requestJson, 'Gate.patchRecords', '/api/records/patch', {
          method: 'POST',
          body: {
            ...route,
            kind,
            upsert: Array.isArray(input.upsert) ? input.upsert : [],
            removeIds: Array.isArray(input.removeIds) ? input.removeIds : Array.isArray(input.deleteIds) ? input.deleteIds : []
          }
        });
      },

      async listTasks(input = {}) { return this.listRecords({ ...input, kind: 'task' }); },
      async setTasks(input = {}) { return this.setRecords({ ...input, kind: 'task' }); },
      async listIdeas(input = {}) { return this.listRecords({ ...input, kind: 'idea' }); },
      async setIdeas(input = {}) { return this.setRecords({ ...input, kind: 'idea' }); },

      createTask: notImplemented('createTask'),
      updateTask: notImplemented('updateTask'),
      archiveTask: notImplemented('archiveTask'),
      reorderTasks: notImplemented('reorderTasks'),
      createIdea: notImplemented('createIdea'),
      updateIdea: notImplemented('updateIdea'),
      archiveIdea: notImplemented('archiveIdea'),
      createQueueSnapshot: notImplemented('createQueueSnapshot'),

      async listActivity(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.listActivity');
        const query = new URLSearchParams(gateQuery(route));
        const after = input.after || input.afterEventId || 0;
        const before = input.before || input.beforeEventId || 0;
        const limit = input.limit || input.pageSize || 120;
        if (after) query.set('after', String(after));
        if (before) query.set('before', String(before));
        if (limit) query.set('limit', String(limit));
        const serialized = query.toString();
        const response = await callJson(requestJson, 'Gate.listActivity', `/api/events${serialized ? `?${serialized}` : ''}`);
        const records = Array.isArray(response.activityRecords) ? response.activityRecords : [];
        const events = Array.isArray(response.events) ? response.events : [];
        return {
          ...response,
          items: [
            ...records.map(activityItemFromRecord),
            ...events.map(activityItemFromEvent)
          ]
        };
      },

      enqueueChatItem: notImplemented('enqueueChatItem'),
      ackChatItem: notImplemented('ackChatItem'),

      async getRuntimeState(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.getRuntimeState');
        const query = gateQuery(route);
        const response = await callJson(requestJson, 'Gate.getRuntimeState', `/api/health${query ? `?${query}` : ''}`);
        return {
          ...response,
          runtime: response.runtimeState || response.runtime || null
        };
      },

      async executeTerminal(input = {}) {
        const body = assertObject(input, 'Gate.executeTerminal');
        const command = requireString(body.command || body.cmd, 'Gate.executeTerminal', 'command');
        const args = Array.isArray(body.args)
          ? body.args.map((arg) => String(arg)).filter((arg) => arg !== '')
          : Array.isArray(body.arguments)
            ? body.arguments.map((arg) => String(arg)).filter((arg) => arg !== '')
            : [];
        return callJson(requestJson, 'Gate.executeTerminal', '/api/terminal/exec', {
          method: 'POST',
          body: {
            ...body,
            command,
            args
          }
        });
      },

      subscribeRuntimeEvents: notImplemented('subscribeRuntimeEvents'),

      async sendRuntimeEvent(input = {}) {
        const route = normalizeWorkspaceRoute(input, 'Gate.sendRuntimeEvent');
        const payload = cleanObject(input.payload || input.event || input);
        return callJson(requestJson, 'Gate.sendRuntimeEvent', '/api/events', {
          method: 'POST',
          body: {
            ...route,
            type: input.type || input.kind || payload.type || payload.kind || 'activity.event',
            payload,
            source: cleanObject(input.source)
          }
        });
      },

      listArtifacts: notImplemented('listArtifacts'),
      getArtifact: notImplemented('getArtifact'),
      saveArtifact: notImplemented('saveArtifact'),
      archiveArtifact: notImplemented('archiveArtifact'),

      async previewChange(input = {}) {
        return callJson(requestJson, 'Gate.previewChange', '/api/changes/preview', {
          method: 'POST',
          body: requestBody(input)
        });
      },

      async applyChange(changeId = '', input = {}) {
        const id = requireString(changeId, 'Gate.applyChange', 'changeId');
        return callJson(requestJson, 'Gate.applyChange', `/api/changes/${encodeURIComponent(id)}/apply`, {
          method: 'POST',
          body: requestBody(input)
        });
      },

      async directEdit(input = {}) {
        return callJson(requestJson, 'Gate.directEdit', '/api/editor/edit', {
          method: 'POST',
          body: requestBody(input)
        });
      },

      async previewToken(input = {}) {
        return callJson(requestJson, 'Gate.previewToken', '/api/preview-token', {
          method: 'POST',
          body: requestBody(input)
        });
      },

      async runners() {
        return callJson(requestJson, 'Gate.runners', '/api/runners');
      },

      async agentContract(params = {}) {
        const query = new URLSearchParams();
        Object.entries(cleanObject(params)).forEach(([key, value]) => {
          if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
        });
        return callJson(requestJson, 'Gate.agentContract', `/api/agent-contract?${query.toString()}`);
      }
    };
  }

  function createGateClient(deps = {}) {
    const gate = deps.extensionServerClient || deps.extensionServer || createExtensionServerClient({ requestJson: deps.requestJson });

    return {
      ...gate,
      kind: 'gate',
      extensionServer: gate,

      async listWorkspaces(input = {}) {
        const data = await gate.listProjects(input);
        return {
          ...data,
          workspaces: workspaceListFrom(data)
        };
      },

      async createWorkspace(input = {}) {
        const data = await gate.createProject(input);
        return {
          ...data,
          workspace: data.workspace || data.project || null,
          workspaces: workspaceListFrom(data)
        };
      },

      listBindings() {
        return gate.listSessionBindings();
      }
    };
  }

  return {
    createExtensionServerClient,
    createGateClient
  };
});
