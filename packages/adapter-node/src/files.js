// FilesPort на node fs. Логика портирована из engine.readDiskState,
// engine.apply (запись) и prompt-registry.buildFileTree.

import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesAny, portError } from '@itera/core';
import { resolveSafe, resolveInsideRoot, normalizeRelativePath } from './paths.js';
import { sha256, writeTextAtomic } from './fs-util.js';

const TREE_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);
const DEFAULT_DEPTH = 2;
const DEFAULT_MAX_LINES = 40;

/**
 * @param {{root: string}} options
 * @returns {import('@itera/core/ports').FilesPort}
 */
export function createNodeFilesPort({ root } = {}) {
  if (!root) throw portError('ADAPTER_ROOT_REQUIRED', 'createNodeFilesPort requires { root }.');

  return {
    async stat(relativePath) {
      const { absolutePath } = resolveSafe(root, relativePath);
      try {
        const s = await fs.lstat(absolutePath);
        const type = s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'dir' : 'file';
        return { exists: true, type, bytes: s.size, mode: s.mode & 0o777 };
      } catch (error) {
        if (error.code === 'ENOENT') return { exists: false, type: 'missing', bytes: 0, mode: 0 };
        throw error;
      }
    },

    async read(relativePath) {
      const { absolutePath } = await resolveInsideRoot(root, relativePath);
      try {
        const s = await fs.lstat(absolutePath);
        if (!s.isFile()) throw portError('NOT_A_FILE', `Target is not a regular file: ${relativePath}`);
        const buffer = await fs.readFile(absolutePath);
        if (buffer.includes(0)) throw portError('BINARY_FILE', `Binary file is not supported: ${relativePath}`);
        return {
          exists: true,
          content: buffer.toString('utf8'),
          hash: sha256(buffer),
          bytes: buffer.length,
          mode: s.mode & 0o777
        };
      } catch (error) {
        if (error.code === 'ENOENT') return { exists: false, content: '', hash: null, bytes: 0, mode: null };
        throw error;
      }
    },

    async write(relativePath, content, opts = {}) {
      const { absolutePath } = await resolveInsideRoot(root, relativePath);
      await writeTextAtomic(absolutePath, content ?? '', opts.mode || 0o644);
    },

    async delete(relativePath) {
      const { absolutePath } = await resolveInsideRoot(root, relativePath);
      await fs.rm(absolutePath, { force: true });
    },

    async list(opts = {}) {
      const startRel = opts.path ? normalizeRelativePath(opts.path) : '';
      const depth = Math.max(1, Math.min(6, Number(opts.depth) || DEFAULT_DEPTH));
      const maxLines = Math.max(1, Math.min(400, Number(opts.maxLines) || DEFAULT_MAX_LINES));
      const denied = Array.isArray(opts.denied) ? opts.denied : [];
      const absRoot = path.resolve(root);
      const startAbs = startRel ? path.resolve(absRoot, ...startRel.split('/')) : absRoot;

      const lines = [];
      const entries = [];
      let truncated = 0;
      let readFailed = false;

      async function walk(dirAbsolute, dirRelative, level) {
        let dirents;
        try {
          dirents = await fs.readdir(dirAbsolute, { withFileTypes: true });
        } catch {
          if (level === 0) readFailed = true;
          return;
        }
        dirents.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        for (const dirent of dirents) {
          const rel = dirRelative ? `${dirRelative}/${dirent.name}` : dirent.name;
          if (TREE_SKIP_NAMES.has(dirent.name)) continue;
          if (matchesAny(rel, denied) || matchesAny(dirent.name, denied)) continue;
          if (lines.length >= maxLines) {
            truncated += 1;
            continue;
          }
          const indent = '  '.repeat(level);
          if (dirent.isDirectory()) {
            lines.push(`${indent}${dirent.name}/`);
            entries.push({ path: rel, type: 'dir' });
            if (level + 1 < depth) await walk(path.join(dirAbsolute, dirent.name), rel, level + 1);
          } else {
            lines.push(`${indent}${dirent.name}`);
            entries.push({ path: rel, type: 'file' });
          }
        }
      }

      await walk(startAbs, startRel, 0);
      if (truncated > 0) lines.push(`… и ещё ${truncated}`);

      // «Не смог прочитать» и «пусто» — принципиально разные ответы: пустое дерево
      // однажды убедило агента, что живой проект новый, и он перезаписал его.
      return {
        text: lines.join('\n'),
        entries,
        empty: !readFailed && entries.length === 0,
        unavailable: readFailed,
        truncated: truncated > 0,
        depth
      };
    }
  };
}
