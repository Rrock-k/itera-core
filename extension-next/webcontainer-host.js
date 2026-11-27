const COMMAND_TYPE = 'ITERA_WEBCONTAINER_HOST_COMMAND_V1';
const EVENT_TYPE = 'ITERA_WEBCONTAINER_HOST_EVENT_V1';
const MAX_LOG_LINES = 120;
const PROCESS_OUTPUT_PREVIEW_CHARS = 1600;
const PROCESS_OUTPUT_CHUNK_BYTES = 96 * 1024;
const INFRASTRUCTURE_FAILURE_PATTERN = /sharedarraybuffer|crossoriginisolated|unable to create more instances/i;
const START_WATCHDOG_TIMEOUT_MS = 4 * 60_000;
const transport = globalThis.IteraBoundaryTransport;

const statusNode = document.getElementById('status');
const state = {
  api: null,
  container: null,
  bootPromise: null,
  process: null,
  command: null,
  completedCommandId: null,
  lifecycle: 'starting',
  previewUrl: null,
  previewFrame: null,
  logs: [],
  heartbeatTimer: null,
  watchdogTimer: null,
  mounted: false
};

function setStatus(value) {
  if (statusNode) statusNode.textContent = String(value || 'Browser runtime');
}

function cleanSources(value = []) {
  return (Array.isArray(value) ? value : [])
    .map((file) => ({
      path: String(file?.path || '').replace(/^\/+/, ''),
      content: String(file?.content ?? '')
    }))
    .filter((file) => file.path && !file.path.split('/').includes('..'));
}

function sourceTree(files = []) {
  const root = {};
  for (const file of cleanSources(files)) {
    const parts = file.path.split('/').filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      node[part] ||= { directory: {} };
      node = node[part].directory;
    }
    node[parts.at(-1)] = { file: { contents: file.content } };
  }
  return root;
}

function commandWords(value = '') {
  const words = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s]+)/g;
  let match;
  while ((match = pattern.exec(String(value || '')))) {
    words.push(String(match[1] ?? match[2] ?? match[3] ?? '').replace(/\\(["\\])/g, '$1'));
  }
  return words;
}

function appendLog(value = '') {
  const lines = String(value || '').split(/\r?\n/).filter(Boolean);
  state.logs.push(...lines);
  state.logs = state.logs.slice(-MAX_LOG_LINES);
}

function eventPayload(patch = {}) {
  const command = state.command || {};
  return {
    type: EVENT_TYPE,
    workspaceId: command.workspaceId || null,
    generation: command.generation || 0,
    commandId: command.commandId || null,
    state: patch.state || 'starting',
    previewUrl: patch.previewUrl === undefined ? state.previewUrl : patch.previewUrl,
    logs: state.logs.slice(-MAX_LOG_LINES),
    error: patch.error || null
  };
}

function emit(patch = {}) {
  transport.windowMessage(window.parent, eventPayload(patch), '*');
}

function emitOperation(operation = {}, patch = {}) {
  transport.windowMessage(window.parent, {
    type: EVENT_TYPE,
    workspaceId: operation.workspaceId || null,
    operationId: operation.id || null,
    operationStatus: patch.status || (patch.ok === false ? 'failed' : 'completed'),
    operationOk: patch.ok !== false,
    operationResult: patch.result ?? null,
    operationError: patch.error || null,
    operationCode: patch.code || null
  }, '*');
}

function emitOperationOutput(operation = {}, output = {}) {
  transport.windowMessage(window.parent, {
    type: EVENT_TYPE,
    workspaceId: operation.workspaceId || null,
    operationId: operation.id || null,
    operationOutput: output
  }, '*');
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function createProcessOutputSummary() {
  const headLimit = Math.ceil(PROCESS_OUTPUT_PREVIEW_CHARS * 0.7);
  const tailLimit = PROCESS_OUTPUT_PREVIEW_CHARS - headLimit;
  let chars = 0;
  let bytes = 0;
  let head = '';
  let tail = '';

  return {
    append(text, byteLength) {
      const value = String(text || '');
      chars += value.length;
      bytes += Math.max(0, Number(byteLength || 0) || 0);
      const headRemaining = Math.max(0, headLimit - head.length);
      if (headRemaining) head += value.slice(0, headRemaining);
      const remainder = value.slice(headRemaining);
      if (remainder && tailLimit) tail = `${tail}${remainder}`.slice(-tailLimit);
    },
    result() {
      const retainedChars = head.length + tail.length;
      const truncated = chars > retainedChars;
      const omittedChars = Math.max(0, chars - retainedChars);
      return {
        preview: truncated
          ? [head, `[... ${omittedChars} chars omitted; full output is stored in canonical Gate storage ...]`, tail]
              .filter(Boolean)
              .join('\n')
          : `${head}${tail}`,
        chars,
        bytes,
        truncated
      };
    }
  };
}

function stopHeartbeat() {
  if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
}

function startHeartbeat() {
  stopHeartbeat();
  // The heartbeat must keep running in the ready state too: Gate treats a
  // silent host as gone after WEBCONTAINER_CLIENT_TTL_MS and redelivers the
  // start command, which would restart a perfectly healthy preview.
  state.heartbeatTimer = setInterval(() => {
    emit({ state: state.lifecycle });
  }, 15_000);
}

function stopWatchdog() {
  if (state.watchdogTimer) clearTimeout(state.watchdogTimer);
  state.watchdogTimer = null;
}

function startWatchdog() {
  stopWatchdog();
  // A wedged container hangs boot/mount/spawn forever while the heartbeat
  // keeps ticking, so Gate never notices the stall. Fail loudly with a marker
  // the background recovery recognises; emit BEFORE teardown because teardown
  // of a wedged container can hang too.
  state.watchdogTimer = setTimeout(() => {
    state.watchdogTimer = null;
    if (state.lifecycle !== 'starting') return;
    const message = `WebContainer start did not reach ready within ${Math.round(START_WATCHDOG_TIMEOUT_MS / 1000)}s (WEBCONTAINER_HOST_WEDGED).`;
    stopHeartbeat();
    state.lifecycle = 'failed';
    appendLog(message);
    setStatus('Preview failed');
    emit({ state: 'failed', previewUrl: null, error: message });
    teardownContainer().catch(() => {});
  }, START_WATCHDOG_TIMEOUT_MS);
}

function ensurePreviewFrame(url = '') {
  const target = String(url || '').trim();
  if (!target) return;
  // Loading the preview inside the page that booted the container registers
  // the preview origin's service worker in this browser partition. Extension
  // preview tabs are then served by that worker; without this hidden frame a
  // cold preview origin answers with an empty CDN 404 and renders blank.
  if (state.previewFrame && state.previewFrame.src === target) return;
  state.previewFrame?.remove();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = target;
  document.body.append(frame);
  state.previewFrame = frame;
}

function removePreviewFrame() {
  state.previewFrame?.remove();
  state.previewFrame = null;
}

async function boot(workspaceId) {
  if (state.container) return state.container;
  if (state.bootPromise) return state.bootPromise;

  state.bootPromise = (async () => {
    setStatus('Loading browser runtime');
    if (globalThis.crossOriginIsolated !== true) {
      const error = new Error('WebContainer host requires cross-origin isolation.');
      error.code = 'WEBCONTAINER_CROSS_ORIGIN_ISOLATION_REQUIRED';
      throw error;
    }
    const module = await import('/vendor/webcontainer-api.bundle.mjs');
    state.api = module.WebContainer;
    setStatus('Booting browser runtime');
    const container = await state.api.boot({
      coep: 'require-corp',
      workdirName: `itera-${String(workspaceId || 'workspace').replace(/[^a-z0-9-]+/gi, '-').toLowerCase()}`
    });
    state.mounted = false;
    container.on('server-ready', (_port, url) => {
      stopWatchdog();
      state.previewUrl = String(url || '');
      state.lifecycle = 'ready';
      state.completedCommandId = state.command?.commandId || null;
      ensurePreviewFrame(state.previewUrl);
      setStatus('Preview ready');
      emit({ state: 'ready', previewUrl: state.previewUrl });
    });
    state.container = container;
    return container;
  })();

  try {
    return await state.bootPromise;
  } finally {
    state.bootPromise = null;
  }
}

async function stopProcess() {
  if (!state.process) return;
  try {
    state.process.kill?.();
  } catch {}
  state.process = null;
  state.previewUrl = null;
}

async function teardownContainer() {
  stopHeartbeat();
  stopWatchdog();
  removePreviewFrame();
  await stopProcess();
  const container = state.container;
  state.container = null;
  state.bootPromise = null;
  state.api = null;
  state.mounted = false;
  if (!container?.teardown) return;
  try {
    await container.teardown();
  } catch (error) {
    appendLog(`[teardown] ${error?.message || error}`);
  }
}

async function startRuntime(command = {}) {
  const commandId = String(command.commandId || '').trim();
  if (commandId && commandId === state.completedCommandId && state.previewUrl && state.process) {
    // Redelivery of a command this host already completed (Gate resends after
    // its freshness TTL expires). The preview is alive — re-acknowledge instead
    // of killing and restarting the running process.
    state.command = command;
    emit({ state: 'ready' });
    return;
  }

  state.command = command;
  state.completedCommandId = null;
  state.lifecycle = 'starting';
  state.logs = [];
  state.previewUrl = null;
  setStatus(command.action === 'restart' ? 'Restarting preview' : 'Starting preview');
  emit({ state: 'starting', previewUrl: null });
  startHeartbeat();
  startWatchdog();

  try {
    const container = await boot(command.workspaceId);
    await stopProcess();
    await container.mount(sourceTree(command.sources));
    state.mounted = true;

    const startCommand = String(command.runtimeConfig?.startCommand || '').trim();
    if (!startCommand) {
      throw new Error('No preview configured for this workspace — add .itera/preview.json with a "script" that starts the app.');
    }
    const words = commandWords(startCommand);
    if (!words.length) throw new Error('Runtime start command is empty.');

    const process = await container.spawn(words[0], words.slice(1));
    state.process = process;
    process.output.pipeTo(new WritableStream({
      write(chunk) {
        appendLog(chunk);
      }
    })).catch((error) => appendLog(`[output] ${error.message || error}`));

    Promise.resolve(process.exit).then((code) => {
      if (state.process !== process) return;
      state.process = null;
      if (!state.previewUrl) {
        stopHeartbeat();
        stopWatchdog();
        state.lifecycle = 'failed';
        const message = `Runtime process exited before preview became ready (${Number(code ?? -1)}).`;
        appendLog(message);
        setStatus('Preview failed');
        emit({ state: 'failed', previewUrl: null, error: message });
      }
    });
  } catch (error) {
    const message = error?.message || String(error);
    if (INFRASTRUCTURE_FAILURE_PATTERN.test(message) || error?.code === 'WEBCONTAINER_CROSS_ORIGIN_ISOLATION_REQUIRED') {
      await teardownContainer();
    } else {
      stopHeartbeat();
      await stopProcess();
    }
    stopWatchdog();
    state.lifecycle = 'failed';
    appendLog(message);
    setStatus('Preview failed');
    emit({ state: 'failed', previewUrl: null, error: message });
  }
}

async function stopRuntime(command = {}) {
  state.command = command;
  state.completedCommandId = null;
  state.lifecycle = 'stopped';
  await teardownContainer();
  setStatus('Preview stopped');
  emit({ state: 'stopped', previewUrl: null });
}

function cleanRelativePath(value = '') {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.includes('..') || normalized.includes('\0')) throw new Error('Workspace path is invalid.');
  return parts.join('/');
}

function deniedPath(relativePath = '', denied = []) {
  const path = cleanRelativePath(relativePath);
  return (Array.isArray(denied) ? denied : []).some((entry) => {
    const prefix = cleanRelativePath(entry);
    return prefix && (path === prefix || path.startsWith(`${prefix}/`));
  });
}

async function directoryEntries(container, absolutePath) {
  const values = await container.fs.readdir(absolutePath, { withFileTypes: true });
  return Promise.all((Array.isArray(values) ? values : []).map(async (entry) => {
    if (typeof entry === 'string') {
      const stat = await container.fs.stat(`${absolutePath.replace(/\/$/, '')}/${entry}`);
      return { name: entry, directory: typeof stat?.isDirectory === 'function' && stat.isDirectory() };
    }
    return {
      name: String(entry?.name || ''),
      directory: typeof entry?.isDirectory === 'function' && entry.isDirectory()
    };
  }));
}

function treeText(entries = []) {
  return entries.map((entry) => {
    const depth = String(entry.path || '').split('/').filter(Boolean).length;
    const name = String(entry.path || '').split('/').filter(Boolean).at(-1) || '';
    return `${'  '.repeat(Math.max(0, depth - 1))}${entry.type === 'directory' ? `${name}/` : name}`;
  }).join('\n');
}

async function listFiles(container, request = {}) {
  const depth = Math.max(1, Math.min(6, Number(request.depth || 2) || 2));
  const maxLines = Math.max(1, Math.min(500, Number(request.maxLines || 40) || 40));
  const denied = Array.isArray(request.denied) ? request.denied : [];
  const entries = [];
  let truncated = false;

  async function visit(relativeDir = '', currentDepth = 1) {
    if (truncated || currentDepth > depth) return;
    const absoluteDir = relativeDir ? `/${relativeDir}` : '/';
    const children = (await directoryEntries(container, absoluteDir))
      .filter((entry) => entry.name && entry.name !== '.' && entry.name !== '..')
      .sort((left, right) => left.name.localeCompare(right.name));

    for (const child of children) {
      const relativePath = cleanRelativePath(relativeDir ? `${relativeDir}/${child.name}` : child.name);
      if (deniedPath(relativePath, denied)) continue;
      if (entries.length >= maxLines) {
        truncated = true;
        return;
      }
      entries.push({ path: relativePath, type: child.directory ? 'directory' : 'file' });
      if (child.directory && currentDepth < depth) await visit(relativePath, currentDepth + 1);
      if (truncated) return;
    }
  }

  await visit('', 1);
  return {
    text: treeText(entries),
    entries,
    empty: entries.length === 0,
    unavailable: false,
    truncated,
    depth
  };
}

function missingFileError(error = null) {
  return error?.code === 'ENOENT' || /\bENOENT\b|no such file or directory/i.test(String(error?.message || error || ''));
}

async function readFile(container, request = {}) {
  const path = cleanRelativePath(request.path);
  if (!path) throw new Error('files.read requires path.');
  try {
    const content = await container.fs.readFile(`/${path}`, 'utf-8');
    const text = String(content ?? '');
    if (text.includes('\0')) {
      const error = new Error(`Workspace file is binary: ${path}.`);
      error.code = 'BINARY_FILE';
      throw error;
    }
    return {
      path,
      exists: true,
      content: text,
      bytes: new TextEncoder().encode(text).byteLength
    };
  } catch (error) {
    if (missingFileError(error)) return { path, exists: false, content: '', bytes: 0 };
    throw error;
  }
}

function bytesToBase64(bytes = new Uint8Array()) {
  let binary = '';
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function readBinaryFile(container, request = {}) {
  const path = cleanRelativePath(request.path);
  if (!path) throw new Error('files.readBinary requires path.');
  try {
    const content = await container.fs.readFile(`/${path}`);
    const bytes = content instanceof Uint8Array ? content : new Uint8Array(content || []);
    const maxBytes = Math.max(64 * 1024, Number(request.maxBytes || 4 * 1024 * 1024) || 4 * 1024 * 1024);
    if (bytes.byteLength > maxBytes) {
      const error = new Error(`Workspace file exceeds binary read limit: ${path}.`);
      error.code = 'RUNTIME_FILE_TOO_LARGE';
      throw error;
    }
    return {
      path,
      exists: true,
      contentBase64: bytesToBase64(bytes),
      bytes: bytes.byteLength
    };
  } catch (error) {
    if (missingFileError(error)) return { path, exists: false, contentBase64: '', bytes: 0 };
    throw error;
  }
}

async function writeFile(container, request = {}) {
  const path = cleanRelativePath(request.path);
  if (!path) throw new Error('files.write requires path.');
  const content = String(request.content ?? '');
  const parts = path.split('/');
  const parent = parts.slice(0, -1).join('/');
  if (parent) await container.fs.mkdir(`/${parent}`, { recursive: true });
  await container.fs.writeFile(`/${path}`, content);
  return {
    path,
    exists: true,
    bytes: new TextEncoder().encode(content).byteLength
  };
}

async function deleteFile(container, request = {}) {
  const path = cleanRelativePath(request.path);
  if (!path) throw new Error('files.delete requires path.');
  await container.fs.rm(`/${path}`, { force: true, recursive: false });
  return { path, exists: false, deleted: true };
}

async function executeProcess(container, request = {}, operation = {}) {
  const command = String(request.command || '').trim();
  if (!command) throw new Error('process.exec requires command.');
  const executionId = String(request.executionId || '').trim();
  if (!executionId) throw new Error('process.exec requires executionId.');

  const args = Array.isArray(request.args) ? request.args.map((value) => String(value)) : [];
  const cwd = request.cwd ? cleanRelativePath(request.cwd) : '';
  const timeoutMs = Math.max(1_000, Number(request.timeoutMs || 120_000) || 120_000);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const summary = createProcessOutputSummary();
  const encoder = new TextEncoder();
  let stdoutOffset = 0;
  let timedOut = false;

  emitOperationOutput(operation, { executionId, reset: true });
  const process = await container.spawn(command, args, cwd ? { cwd: `/${cwd}` } : {});
  const outputPromise = process.output.pipeTo(new WritableStream({
    write(chunk) {
      const text = String(chunk ?? '');
      const bytes = encoder.encode(text);
      summary.append(text, bytes.length);
      for (let offset = 0; offset < bytes.length; offset += PROCESS_OUTPUT_CHUNK_BYTES) {
        const part = bytes.subarray(offset, offset + PROCESS_OUTPUT_CHUNK_BYTES);
        emitOperationOutput(operation, {
          executionId,
          stream: 'stdout',
          offset: stdoutOffset,
          contentBase64: bytesToBase64(part)
        });
        stdoutOffset += part.length;
      }
    }
  }));

  if (request.stdin !== null && request.stdin !== undefined && process.input?.getWriter) {
    const writer = process.input.getWriter();
    try {
      await writer.write(String(request.stdin));
      await writer.close();
    } finally {
      writer.releaseLock?.();
    }
  }

  let timeoutId = null;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      try { process.kill?.(); } catch {}
      resolve(-1);
    }, timeoutMs);
  });
  const code = await Promise.race([
    Promise.resolve(process.exit).then((value) => Number(value ?? -1)),
    timeout
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  await outputPromise;

  const output = summary.result();
  const finishedAtMs = Date.now();
  return {
    requestId: String(request.requestId || '').trim() || null,
    executionId,
    state: timedOut ? 'failed' : 'completed',
    code: Number(code ?? -1),
    timedOut,
    stdoutPreview: output.preview,
    stderrPreview: '',
    stdoutChars: output.chars,
    stderrChars: 0,
    stdoutBytes: output.bytes,
    stderrBytes: 0,
    stdoutTruncated: output.truncated,
    stderrTruncated: false,
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - startedAtMs)
  };
}

async function ensureWorkspaceMounted(container, sources = []) {
  if (state.mounted) return;
  const files = cleanSources(sources);
  if (!files.length) return;
  await container.mount(sourceTree(files));
  state.mounted = true;
}

async function executeWorkspaceOperation(operation = {}, workspaceId = '', sources = []) {
  if (!operation?.id || !operation?.type) return;
  const target = { ...operation, workspaceId: operation.workspaceId || workspaceId };
  try {
    const container = await boot(target.workspaceId);
    // Operations can reach a freshly booted container before any start command
    // mounts the workspace — hydrate from the claim-delivered sources first, or
    // files.read/process.exec would run against an empty filesystem.
    await ensureWorkspaceMounted(container, sources);
    let result;
    if (target.type === 'files.list') result = await listFiles(container, target.request || {});
    else if (target.type === 'files.read') result = await readFile(container, target.request || {});
    else if (target.type === 'files.readBinary') result = await readBinaryFile(container, target.request || {});
    else if (target.type === 'files.write') result = await writeFile(container, target.request || {});
    else if (target.type === 'files.delete') result = await deleteFile(container, target.request || {});
    else if (target.type === 'process.exec') result = await executeProcess(container, target.request || {}, target);
    else {
      const error = new Error(`Unsupported workspace operation: ${target.type}.`);
      error.code = 'RUNTIME_OPERATION_UNSUPPORTED';
      throw error;
    }
    emitOperation(target, { ok: true, status: 'completed', result });
  } catch (error) {
    emitOperation(target, {
      ok: false,
      status: 'failed',
      code: error?.code || 'WEBCONTAINER_OPERATION_FAILED',
      error: error?.message || String(error)
    });
  }
}

window.addEventListener('pagehide', () => {
  const container = state.container;
  state.container = null;
  try {
    container?.teardown?.();
  } catch {}
});

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  if (!String(event.origin || '').startsWith('chrome-extension://')) return;
  const message = event.data;
  if (!message || message.type !== COMMAND_TYPE) return;

  const action = String(message.action || '').toLowerCase();
  if (action === 'stop') stopRuntime(message);
  else if (action === 'start' || action === 'restart') startRuntime(message);
  if (message.operation) executeWorkspaceOperation(message.operation, message.workspaceId, message.sources);
});

transport.windowMessage(window.parent, { type: EVENT_TYPE, state: 'host-ready' }, '*');
