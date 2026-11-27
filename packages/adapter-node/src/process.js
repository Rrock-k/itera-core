// ProcessPort на node child_process. exec — разовая команда «запусти и верни
// результат»; terminal — стримящая сессия (dev-сервер, длинные процессы).
//
// Без pty (node-pty — нативный аддон, а он не работает в WebContainer): terminal
// работает через pipe'ы, не через tty. Это держит паритет между адаптерами и
// достаточно для dev-серверов. Поэтому resize в этой реализации нет (он опционален).

import { spawn } from 'node:child_process';
import path from 'node:path';
import { portError } from '@itera/core';
import { resolveSafe } from './paths.js';

const DEFAULT_TIMEOUT_MS = 120000;

function resolveCwd(root, cwd) {
  if (!cwd) return path.resolve(root);
  return resolveSafe(root, cwd).absolutePath;
}

/**
 * @param {{root: string}} options
 * @returns {import('@itera/core/ports').ProcessPort}
 */
export function createNodeProcessPort({ root } = {}) {
  if (!root) throw portError('ADAPTER_ROOT_REQUIRED', 'createNodeProcessPort requires { root }.');

  return {
    exec(command, args = [], opts = {}) {
      return new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(command, args, {
            cwd: resolveCwd(root, opts.cwd),
            env: { ...process.env, ...(opts.env || {}) }
          });
        } catch (error) {
          reject(error);
          return;
        }

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs);

        child.stdout?.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code: timedOut ? -1 : code ?? -1, stdout, stderr, timedOut });
        });

        if (opts.stdin != null) {
          child.stdin?.write(opts.stdin);
          child.stdin?.end();
        }
      });
    },

    async terminal(command, args = [], opts = {}) {
      const child = spawn(command, args, {
        cwd: resolveCwd(root, opts.cwd),
        env: { ...process.env, ...(opts.env || {}) }
      });
      return {
        pid: child.pid,
        write(chunk) {
          child.stdin?.write(chunk);
        },
        onData(callback) {
          child.stdout?.on('data', (chunk) => callback(chunk.toString('utf8')));
          child.stderr?.on('data', (chunk) => callback(chunk.toString('utf8')));
        },
        onExit(callback) {
          child.on('close', (code) => callback({ code: code ?? -1 }));
        },
        kill(signal) {
          child.kill(signal || 'SIGTERM');
        }
      };
    }
  };
}
