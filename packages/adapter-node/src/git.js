// GitPort на системном git (execFile). Порт не знает про command lifecycle:
// он только читает фактическое состояние, коммитит указанные пути и публикует
// текущую ветку с проверкой SHA на origin.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { portError } from '@itera/core';

const DEFAULT_TIMEOUT_MS = 15_000;
const COMMIT_TIMEOUT_MS = 60_000;
const PUBLISH_TIMEOUT_MS = 120_000;

function clean(value, max = 2000) {
  return String(value || '').replace(/\0/g, '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function nullSeparated(value = '') {
  return String(value || '').split('\0').map((item) => item.trim()).filter(Boolean);
}

function runGit(cwd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer || 1024 * 1024,
        env: opts.env || process.env
      },
      (error, stdout, stderr) => {
        const result = {
          ok: !error,
          code: error && Number.isInteger(error.code) ? error.code : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          args
        };
        if (error) {
          const gitError = new Error(clean(stderr || stdout || error.message) || 'Git command failed.');
          gitError.code = error.code || 'GIT_COMMAND_FAILED';
          gitError.git = result;
          reject(gitError);
          return;
        }
        resolve(result);
      }
    );
  });
}

async function workspacePathFingerprint(cwd, relativePath) {
  const absolutePath = path.resolve(cwd, relativePath);
  const relation = path.relative(cwd, absolutePath);
  if (relation.startsWith('..') || path.isAbsolute(relation)) throw new Error(`Git path escapes workspace: ${relativePath}`);
  try {
    const stat = await fs.lstat(absolutePath);
    const hash = createHash('sha256');
    hash.update(stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file');
    hash.update('\0');
    hash.update(String(stat.mode & 0o777));
    hash.update('\0');
    if (stat.isSymbolicLink()) hash.update(await fs.readlink(absolutePath));
    else if (stat.isFile()) hash.update(await fs.readFile(absolutePath));
    return hash.digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return 'deleted';
    throw error;
  }
}

function publishEnv(remoteUrl = '') {
  const token = String(process.env.ITERA_GIT_TOKEN || '').trim();
  if (!token || !/^https:\/\/github\.com\//i.test(String(remoteUrl || ''))) {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  }

  const authorization = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`
  };
}

/**
 * @param {{root: string}} options
 * @returns {import('@itera/core/ports').GitPort}
 */
export function createNodeGitPort({ root } = {}) {
  if (!root) throw portError('ADAPTER_ROOT_REQUIRED', 'createNodeGitPort requires { root }.');
  const cwd = path.resolve(root);

  async function info() {
    try {
      const inside = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
      if (clean(inside.stdout) !== 'true') return { ok: false, reason: 'not-a-git-worktree' };
      const top = await runGit(cwd, ['rev-parse', '--show-toplevel']);
      const repoRoot = path.resolve(clean(top.stdout));
      const prefixOut = await runGit(cwd, ['rev-parse', '--show-prefix']);
      return { ok: true, repoRoot, prefix: clean(prefixOut.stdout).replace(/\/+$/, '') };
    } catch {
      return { ok: false, reason: 'git-unavailable-or-not-a-repository' };
    }
  }

  async function snapshot() {
    try {
      const gitInfo = await info();
      if (!gitInfo.ok) return { ok: false, reason: gitInfo.reason };

      const [head, branch, status, trackedDiff, untracked] = await Promise.all([
        runGit(cwd, ['rev-parse', 'HEAD']),
        runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ({ stdout: '' })),
        runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBuffer: 16 * 1024 * 1024 }),
        runGit(cwd, ['diff', '--binary', '--no-ext-diff', 'HEAD', '--'], { maxBuffer: 32 * 1024 * 1024 }),
        runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { maxBuffer: 16 * 1024 * 1024 })
      ]);
      const untrackedPaths = nullSeparated(untracked.stdout);
      const paths = [...new Set([
        ...nullSeparated((await runGit(cwd, ['diff', '--name-only', '-z', 'HEAD', '--'], { maxBuffer: 16 * 1024 * 1024 })).stdout),
        ...untrackedPaths
      ])].sort();
      const entries = {};
      for (const relativePath of paths) entries[relativePath] = await workspacePathFingerprint(cwd, relativePath);
      const fingerprint = createHash('sha256')
        .update(status.stdout)
        .update('\0')
        .update(trackedDiff.stdout)
        .update('\0')
        .update(JSON.stringify(entries))
        .digest('hex');

      return {
        ok: true,
        head: clean(head.stdout, 80),
        branch: clean(branch.stdout, 240),
        fingerprint,
        dirty: status.stdout.length > 0,
        paths,
        entries
      };
    } catch (error) {
      return { ok: false, reason: 'git-snapshot-failed', error: clean(error.message) };
    }
  }

  async function preflight(paths = []) {
    const gitInfo = await info();
    if (!gitInfo.ok) return { ok: false, reason: gitInfo.reason };
    if (!paths.length) return { ok: true, paths: [] };

    const userName = await runGit(cwd, ['config', '--get', 'user.name']).then((result) => clean(result.stdout, 200)).catch(() => '');
    const userEmail = await runGit(cwd, ['config', '--get', 'user.email']).then((result) => clean(result.stdout, 200)).catch(() => '');
    if (!userName || !userEmail) return { ok: false, reason: 'git-identity-missing', paths };

    let staged;
    try {
      staged = await runGit(cwd, ['diff', '--cached', '--name-only', '--', ...paths]);
    } catch {
      return { ok: false, reason: 'git-preflight-failed', paths };
    }
    const stagedTargets = clean(staged.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
    if (stagedTargets.length) return { ok: false, reason: 'staged-targets', paths: stagedTargets };
    return { ok: true, paths };
  }

  async function commit(paths = [], message = '') {
    if (!paths.length) return { ok: true, reason: 'no-target-files' };
    try {
      await runGit(cwd, ['add', '--all', '--', ...paths], { timeoutMs: COMMIT_TIMEOUT_MS });
      const status = await runGit(cwd, ['status', '--porcelain=v1', '--', ...paths]);
      const statusLines = clean(status.stdout).split('\n').map((line) => line.trimEnd()).filter(Boolean);
      if (!statusLines.length) return { ok: true, reason: 'no-git-diff-after-apply' };

      await runGit(cwd, ['commit', '--only', '--message', message || 'itera: apply change', '--', ...paths], {
        timeoutMs: COMMIT_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024
      });
      const rev = await runGit(cwd, ['rev-parse', '--short=12', 'HEAD']);
      return { ok: true, commit: clean(rev.stdout, 80), status: statusLines.join('\n') };
    } catch (error) {
      await runGit(cwd, ['reset', '--mixed', '--', ...paths]).catch(() => null);
      return { ok: false, reason: 'git-commit-failed', error: clean(error.message) };
    }
  }

  async function publish() {
    try {
      const current = await snapshot();
      if (!current.ok) return current;
      if (!current.branch) return { ok: false, reason: 'git-detached-head' };

      const remoteResult = await runGit(cwd, ['remote', 'get-url', 'origin']);
      const remoteUrl = clean(remoteResult.stdout);
      if (!remoteUrl) return { ok: false, reason: 'git-origin-missing' };

      const ref = `refs/heads/${current.branch}`;
      const env = publishEnv(remoteUrl);
      await runGit(cwd, ['push', 'origin', `HEAD:${ref}`], {
        timeoutMs: PUBLISH_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env
      });
      const remote = await runGit(cwd, ['ls-remote', '--heads', 'origin', ref], {
        timeoutMs: PUBLISH_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env
      });
      const remoteCommit = String(remote.stdout || '').trim().split(/\s+/, 1)[0] || '';
      if (!remoteCommit) return { ok: false, reason: 'git-remote-branch-missing', branch: current.branch };
      if (remoteCommit !== current.head) {
        return {
          ok: false,
          reason: 'git-remote-sha-mismatch',
          commit: current.head,
          remoteCommit,
          branch: current.branch,
          remote: 'origin'
        };
      }
      return {
        ok: true,
        commit: current.head,
        remoteCommit,
        branch: current.branch,
        remote: 'origin'
      };
    } catch (error) {
      return { ok: false, reason: 'git-publish-failed', error: clean(error.message) };
    }
  }

  async function listTracked() {
    try {
      const result = await runGit(cwd, ['ls-files', '-co', '--exclude-standard'], { maxBuffer: 4 * 1024 * 1024 });
      return clean(result.stdout, 4_000_000).split('\n').map((line) => line.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  return { info, snapshot, preflight, commit, publish, listTracked };
}
