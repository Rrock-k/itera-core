'use strict';

const COMMAND_TYPE = 'ITERA_WEBCONTAINER_HOST_COMMAND_V1';
const EVENT_TYPE = 'ITERA_WEBCONTAINER_HOST_EVENT_V1';
const FRAME_COMMAND_TYPE = 'ITERA_NEXT_WEBCONTAINER_FRAME_COMMAND';
const FRAME_STATE_TYPE = 'ITERA_NEXT_WEBCONTAINER_FRAME_STATE';
const transport = globalThis.IteraBoundaryTransport;

let frame = null;
let frameOrigin = '';
let frameWorkspaceId = '';
let frameReady = false;
let pendingCommand = null;
let runtimeSession = null;
let eventRelay = Promise.resolve();
const operationOutputErrors = new Map();

function runtimeError(message, extra = {}) {
  return { ok: false, error: String(message || 'Unknown WebContainer controller error.'), ...extra };
}

function hostUrl(serverUrl = '') {
  const url = new URL('/webcontainer-host', String(serverUrl || '').replace(/\/$/, ''));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('WebContainer host URL must use HTTP or HTTPS.');
  return url;
}

function ensureFrame(serverUrl = '', workspaceId = '') {
  const url = hostUrl(serverUrl);
  const targetWorkspaceId = String(workspaceId || '').trim();
  if (frame && frameOrigin === url.origin && frameWorkspaceId === targetWorkspaceId) return frame;

  frame?.remove();
  frame = document.createElement('iframe');
  frame.hidden = true;
  frame.allow = 'cross-origin-isolated';
  frame.src = url.href;
  frameOrigin = url.origin;
  frameWorkspaceId = targetWorkspaceId;
  frameReady = false;
  pendingCommand = null;
  document.body.append(frame);
  return frame;
}

function forwardCommand(command = {}) {
  if (!frame?.contentWindow || !frameReady) {
    pendingCommand = command;
    return false;
  }
  transport.windowMessage(frame.contentWindow, {
    type: COMMAND_TYPE,
    workspaceId: command.workspaceId,
    generation: command.generation,
    commandId: command.commandId,
    action: command.action,
    runtimeConfig: command.runtimeConfig,
    sourceRevision: command.sourceRevision,
    sources: command.sources,
    operation: command.operation || null
  }, frameOrigin);
  pendingCommand = null;
  return true;
}

function relayErrorText(error) {
  return String(error?.message || error || 'Unknown canonical terminal output upload error.');
}

async function relayHostEvent(message = {}, relayMessage = {}) {
  const operationId = String(message.operationId || '').trim();
  const isOutput = Boolean(operationId && message.operationOutput);
  const isFinalOperation = Boolean(operationId && message.operationStatus && !message.operationOutput);

  if (isOutput) {
    if (operationOutputErrors.has(operationId)) return;
    try {
      await transport.runtimeMessage(relayMessage);
    } catch (error) {
      operationOutputErrors.set(operationId, relayErrorText(error));
    }
    return;
  }

  if (isFinalOperation) {
    const outputError = operationOutputErrors.get(operationId) || null;
    operationOutputErrors.delete(operationId);
    if (outputError) {
      await transport.runtimeMessage({
        ...relayMessage,
        event: {
          ...relayMessage.event,
          operationStatus: 'failed',
          operationOk: false,
          operationResult: null,
          operationError: `Canonical terminal output upload failed: ${outputError}`
        }
      });
      return;
    }
  }

  await transport.runtimeMessage(relayMessage);
}

window.addEventListener('message', (event) => {
  if (!frame?.contentWindow || event.source !== frame.contentWindow || event.origin !== frameOrigin) return;
  const message = event.data;
  if (!message || message.type !== EVENT_TYPE) return;

  if (message.state === 'host-ready') {
    frameReady = true;
    if (pendingCommand) forwardCommand(pendingCommand);
    return;
  }

  const relayMessage = {
    type: FRAME_STATE_TYPE,
    session: runtimeSession,
    event: {
      ...message,
      offscreenCrossOriginIsolated: globalThis.crossOriginIsolated === true
    }
  };
  eventRelay = eventRelay
    .then(() => relayHostEvent(message, relayMessage))
    .catch((error) => console.error('[Itera WebContainer relay]', error));
});

chrome.runtime.onMessage.addListener((message = {}, _sender, sendResponse) => {
  if (message.type !== FRAME_COMMAND_TYPE) return false;

  try {
    runtimeSession = message.session && typeof message.session === 'object'
      ? {
          providerId: String(message.session.providerId || message.session.provider || '').trim(),
          sessionKey: String(message.session.sessionKey || message.session.key || '').trim()
        }
      : null;
    if (!runtimeSession?.providerId || !runtimeSession?.sessionKey) {
      throw new Error('WebContainer controller requires provider session identity.');
    }
    const command = message.command && typeof message.command === 'object' ? message.command : {};
    const workspaceId = String(command.workspaceId || command.operation?.workspaceId || '').trim();
    if (!workspaceId) throw new Error('WebContainer controller requires workspaceId.');
    ensureFrame(message.serverUrl, workspaceId);
    forwardCommand({ ...command, workspaceId });
    sendResponse({
      ok: true,
      accepted: true,
      forwarded: frameReady,
      workspaceId,
      generation: Number(command.generation || 0) || 0,
      commandId: command.commandId || null,
      operationId: command.operation?.id || null
    });
  } catch (error) {
    sendResponse(runtimeError(error.message));
  }
  return true;
});
