import { portError } from '@itera/core';
import { joinWebPath, normalizeRoot } from './paths.js';

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_BUFFERED_CHUNKS = 256;

function assertContainer(container) {
  if (!container || typeof container.spawn !== 'function') {
    throw portError('WEBCONTAINER_SPAWN_REQUIRED', 'WebContainer container.spawn is required.');
  }
}

function cleanArgs(args = []) {
  return Array.isArray(args) ? args.map((arg) => String(arg)) : [];
}

function spawnOptions(root, opts = {}) {
  return {
    ...(opts.cwd ? { cwd: joinWebPath(root, opts.cwd) } : {}),
    ...(opts.env ? { env: Object.fromEntries(Object.entries(opts.env).map(([key, value]) => [key, String(value)])) } : {}),
    terminal: opts.terminal || { cols: 88, rows: 24 }
  };
}

function streamProcessOutput(process, onChunk) {
  if (!process?.output || typeof process.output.pipeTo !== 'function') return Promise.resolve();
  return process.output.pipeTo(new WritableStream({
    write(data) {
      onChunk(String(data ?? ''));
    }
  }));
}

async function writeStdin(process, stdin) {
  if (stdin == null || !process?.input || typeof process.input.getWriter !== 'function') return;
  const writer = process.input.getWriter();
  try {
    await writer.write(String(stdin));
    await writer.close();
  } finally {
    writer.releaseLock?.();
  }
}

/**
 * @param {{container: Object, root?: string}} options
 * @returns {import('@itera/core/ports').ProcessPort}
 */
export function createWebContainerProcessPort({ container, root = '/' } = {}) {
  assertContainer(container);
  const workspaceRoot = normalizeRoot(root);

  return {
    async exec(command, args = [], opts = {}) {
      const cmd = String(command || '').trim();
      if (!cmd) throw portError('PROCESS_COMMAND_REQUIRED', 'Process command is required.');

      const process = await container.spawn(cmd, cleanArgs(args), spawnOptions(workspaceRoot, opts));
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const outputClosed = streamProcessOutput(process, (chunk) => {
        stdout += chunk;
      }).catch((error) => {
        stderr += `${error.message || error}\n`;
      });

      await writeStdin(process, opts.stdin);

      const timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
      let timeoutId;
      const timeout = new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          process.kill?.();
          resolve(-1);
        }, timeoutMs);
      });

      const code = await Promise.race([Promise.resolve(process.exit), timeout]);
      clearTimeout(timeoutId);
      await outputClosed.catch(() => null);

      return { code: timedOut ? -1 : Number(code ?? -1), stdout, stderr, timedOut };
    },

    async terminal(command, args = [], opts = {}) {
      const cmd = String(command || '').trim();
      if (!cmd) throw portError('PROCESS_COMMAND_REQUIRED', 'Process command is required.');

      const process = await container.spawn(cmd, cleanArgs(args), spawnOptions(workspaceRoot, opts));
      const dataCallbacks = new Set();
      const exitCallbacks = new Set();
      const bufferedOutput = [];
      let exited = null;

      function bufferChunk(chunk) {
        bufferedOutput.push(chunk);
        if (bufferedOutput.length > MAX_BUFFERED_CHUNKS) bufferedOutput.shift();
      }

      streamProcessOutput(process, (chunk) => {
        if (!dataCallbacks.size) bufferChunk(chunk);
        for (const callback of dataCallbacks) callback(chunk);
      }).catch((error) => {
        const chunk = `${error.message || error}\n`;
        if (!dataCallbacks.size) bufferChunk(chunk);
        for (const callback of dataCallbacks) callback(chunk);
      });

      Promise.resolve(process.exit).then((code) => {
        exited = { code: Number(code ?? -1) };
        for (const callback of exitCallbacks) callback(exited);
      });

      return {
        pid: process.pid,
        write(chunk) {
          if (!process?.input || typeof process.input.getWriter !== 'function') return;
          const writer = process.input.getWriter();
          writer.write(String(chunk ?? '')).finally(() => writer.releaseLock?.());
        },
        onData(callback) {
          if (typeof callback !== 'function') return;
          dataCallbacks.add(callback);
          while (bufferedOutput.length) callback(bufferedOutput.shift());
        },
        onExit(callback) {
          if (typeof callback !== 'function') return;
          if (exited) callback(exited);
          else exitCallbacks.add(callback);
        },
        kill(signal) {
          process.kill?.(signal);
        }
      };
    }
  };
}
