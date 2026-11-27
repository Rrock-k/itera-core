import { normalizeRelativePath, portError } from '@itera/core';
import { isMissingError, joinWebPath, normalizeRoot } from './paths.js';

function unavailable(reason = 'isomorphic-git-unavailable') {
  return {
    async info() {
      return { ok: false, reason };
    },
    async snapshot() {
      return { ok: false, reason };
    },
    async preflight(paths = []) {
      return { ok: false, reason, paths };
    },
    async commit() {
      return { ok: false, reason };
    },
    async publish() {
      return { ok: false, reason };
    },
    async listTracked() {
      return [];
    }
  };
}

function clean(value, max = 2000) {
  return String(value || '').replace(/\0/g, '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

async function fsStat(fs, path) {
  if (typeof fs?.promises?.stat === 'function') return fs.promises.stat(path);
  if (typeof fs?.stat === 'function') return fs.stat(path);
  throw portError('WEBCONTAINER_GIT_FS_REQUIRED', 'A stat-capable fs adapter is required for isomorphic-git.');
}

async function pathExists(fs, dir, relativePath) {
  try {
    await fsStat(fs, joinWebPath(dir, relativePath));
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

function authorFromOptions(author = {}) {
  return {
    name: String(author.name || 'Itera WebContainer').trim(),
    email: String(author.email || 'webcontainer@itera.local').trim()
  };
}

function summarizeMatrix(matrix = []) {
  return matrix
    .filter((row) => row[1] !== row[2] || row[1] !== row[3])
    .map(([filepath, head, workdir, stage]) => `${filepath} ${head}${workdir}${stage}`)
    .join('\n');
}

async function statusMatrix(git, fs, dir, paths) {
  if (typeof git.statusMatrix !== 'function') return [];
  return git.statusMatrix({ fs, dir, filepaths: paths });
}

/**
 * @param {{git?: Object, fs?: Object, dir?: string, author?: {name?: string, email?: string}}} options
 * @returns {import('@itera/core/ports').GitPort}
 */
export function createWebContainerGitPort({ git = null, fs = null, dir = '/', author = {} } = {}) {
  if (!git || !fs) return unavailable('isomorphic-git-unavailable');

  const repoDir = normalizeRoot(dir);
  const commitAuthor = authorFromOptions(author);

  async function info() {
    try {
      if (typeof git.resolveRef === 'function') await git.resolveRef({ fs, dir: repoDir, ref: 'HEAD' });
      else if (typeof git.listFiles === 'function') await git.listFiles({ fs, dir: repoDir });
      else throw new Error('isomorphic-git API missing resolveRef/listFiles');
      return { ok: true, repoRoot: repoDir, prefix: '' };
    } catch {
      return { ok: false, reason: 'git-unavailable-or-not-a-repository' };
    }
  }

  return {
    info,

    async snapshot() {
      const gitInfo = await info();
      if (!gitInfo.ok) return gitInfo;
      try {
        const head = typeof git.resolveRef === 'function'
          ? await git.resolveRef({ fs, dir: repoDir, ref: 'HEAD' })
          : '';
        const matrix = await statusMatrix(git, fs, repoDir, []);
        const fingerprint = JSON.stringify(matrix);
        return {
          ok: true,
          head: clean(head, 80),
          branch: '',
          fingerprint,
          dirty: matrix.some((row) => row[1] !== row[2] || row[1] !== row[3]),
          paths: matrix.filter((row) => row[1] !== row[2] || row[1] !== row[3]).map((row) => row[0]).sort()
        };
      } catch (error) {
        return { ok: false, reason: 'git-snapshot-failed', error: clean(error.message) };
      }
    },

    async preflight(paths = []) {
      const normalized = paths.map((item) => normalizeRelativePath(item));
      const gitInfo = await info();
      if (!gitInfo.ok) return { ok: false, reason: gitInfo.reason, paths: normalized };
      if (!commitAuthor.name || !commitAuthor.email) return { ok: false, reason: 'git-identity-missing', paths: normalized };
      if (!normalized.length) return { ok: true, paths: [] };

      const matrix = await statusMatrix(git, fs, repoDir, normalized);
      const staged = matrix
        .filter(([, head, , stage]) => stage !== head && stage !== 0)
        .map(([filepath]) => filepath);
      if (staged.length) return { ok: false, reason: 'staged-targets', paths: staged };
      return { ok: true, paths: normalized };
    },

    async commit(paths = [], message = '') {
      const normalized = paths.map((item) => normalizeRelativePath(item));
      if (!normalized.length) return { ok: true, reason: 'no-target-files' };

      try {
        for (const filepath of normalized) {
          if (await pathExists(fs, repoDir, filepath)) {
            await git.add({ fs, dir: repoDir, filepath });
          } else if (typeof git.remove === 'function') {
            await git.remove({ fs, dir: repoDir, filepath });
          }
        }

        const matrix = await statusMatrix(git, fs, repoDir, normalized);
        const status = summarizeMatrix(matrix);
        if (matrix.length && !status) return { ok: true, reason: 'no-git-diff-after-apply' };

        const oid = await git.commit({
          fs,
          dir: repoDir,
          message: String(message || 'itera: apply change'),
          author: commitAuthor
        });
        return { ok: true, commit: clean(oid, 80).slice(0, 12), status };
      } catch (error) {
        return { ok: false, reason: 'git-commit-failed', error: clean(error.message) };
      }
    },

    async publish() {
      return { ok: false, reason: 'webcontainer-git-publish-unavailable' };
    },

    async listTracked() {
      try {
        if (typeof git.listFiles !== 'function') return [];
        const files = await git.listFiles({ fs, dir: repoDir });
        return files.map((item) => normalizeRelativePath(item)).sort();
      } catch {
        return [];
      }
    }
  };
}

function webFsPath(root, inputPath) {
  const raw = String(inputPath || '.').replace(/\\/g, '/');
  if (raw.startsWith('/')) return normalizeRoot(raw);
  return joinWebPath(root, raw === '.' ? '' : raw);
}

/**
 * Creates the minimal Node-like fs facade isomorphic-git expects while still
 * reading and writing the WebContainer virtual filesystem.
 */
export function createIsoGitFsFromWebContainerFs(webFs, { root = '/' } = {}) {
  const base = normalizeRoot(root);
  const promises = {
    readFile: (path, options) => webFs.readFile(webFsPath(base, path), options),
    writeFile: async (path, data) => {
      const target = webFsPath(base, path);
      const parent = target.slice(0, target.lastIndexOf('/')) || '/';
      if (parent !== '/') await webFs.mkdir(parent, { recursive: true });
      return webFs.writeFile(target, data);
    },
    mkdir: (path, options) => webFs.mkdir(webFsPath(base, path), options),
    readdir: (path, options) => webFs.readdir(webFsPath(base, path), options),
    stat: (path) => webFs.stat(webFsPath(base, path)),
    lstat: (path) => webFs.stat(webFsPath(base, path)),
    rm: (path, options) => webFs.rm(webFsPath(base, path), options),
    unlink: (path) => webFs.rm(webFsPath(base, path), { force: false }),
    rmdir: (path) => webFs.rm(webFsPath(base, path), { force: false, recursive: false }),
    rename: (oldPath, newPath) => {
      if (typeof webFs.rename !== 'function') throw portError('WEBCONTAINER_RENAME_UNAVAILABLE', 'WebContainer fs.rename is required by isomorphic-git.');
      return webFs.rename(webFsPath(base, oldPath), webFsPath(base, newPath));
    },
    readlink: () => {
      throw portError('SYMLINK_BLOCKED', 'Symlinks are not supported by the Itera WebContainer git fs facade.');
    },
    symlink: () => {
      throw portError('SYMLINK_BLOCKED', 'Symlinks are not supported by the Itera WebContainer git fs facade.');
    }
  };

  return { promises, ...promises };
}
