import {
  matchesAny,
  normalizeRelativePath,
  portError,
  sha256,
  utf8ByteLength
} from '@itera/core';
import {
  isMissingError,
  joinWebPath,
  normalizeOptionalRelativePath,
  normalizeRoot,
  parentPath,
  toWebPath
} from './paths.js';

const TREE_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);
const DEFAULT_DEPTH = 2;
const DEFAULT_MAX_LINES = 40;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

function assertWebFs(fs) {
  for (const method of ['stat', 'readFile', 'writeFile', 'mkdir', 'rm', 'readdir']) {
    if (typeof fs?.[method] !== 'function') {
      throw portError('WEBCONTAINER_FS_METHOD_MISSING', `WebContainer fs.${method} is required.`);
    }
  }
}

function statType(stat) {
  if (typeof stat?.isSymbolicLink === 'function' && stat.isSymbolicLink()) return 'symlink';
  if (typeof stat?.isDirectory === 'function' && stat.isDirectory()) return 'dir';
  if (typeof stat?.isFile === 'function' && stat.isFile()) return 'file';
  if (stat?.type === 'symlink') return 'symlink';
  if (stat?.type === 'dir' || stat?.type === 'directory') return 'dir';
  return 'file';
}

function statBytes(stat) {
  const size = Number(stat?.size ?? stat?.byteLength ?? 0);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

function statMode(stat, fallback = 0o644) {
  const mode = Number(stat?.mode);
  return Number.isInteger(mode) ? mode & 0o777 : fallback;
}

function bytesAndText(raw) {
  if (typeof raw === 'string') {
    return { bytes: encoder.encode(raw), text: raw };
  }
  if (raw instanceof Uint8Array) {
    return { bytes: raw, text: decoder.decode(raw) };
  }
  if (typeof ArrayBuffer !== 'undefined' && raw instanceof ArrayBuffer) {
    const bytes = new Uint8Array(raw);
    return { bytes, text: decoder.decode(bytes) };
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(raw)) {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return { bytes, text: decoder.decode(bytes) };
  }
  const text = String(raw ?? '');
  return { bytes: encoder.encode(text), text };
}

function hasNul(bytes) {
  for (const byte of bytes) {
    if (byte === 0) return true;
  }
  return false;
}

async function readFileBytes(fs, webPath) {
  const raw = await fs.readFile(webPath);
  return bytesAndText(raw);
}

async function ensureParent(fs, webPath) {
  const dir = parentPath(webPath);
  if (dir !== '/') await fs.mkdir(dir, { recursive: true });
}

async function writeText(fs, webPath, content) {
  await ensureParent(fs, webPath);
  if (typeof fs.rename === 'function') {
    const tmp = `${webPath}.itera-tmp-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
    try {
      await fs.writeFile(tmp, String(content ?? ''));
      await fs.rename(tmp, webPath);
      return;
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => null);
      throw error;
    }
  }
  await fs.writeFile(webPath, String(content ?? ''));
}

async function dirEntries(fs, webPath) {
  const raw = await fs.readdir(webPath, { withFileTypes: true });
  return raw.map((entry) => {
    if (typeof entry === 'string') return { name: entry };
    return entry;
  });
}

function entryName(entry) {
  return String(entry?.name || entry || '');
}

async function entryType(fs, webPath, entry) {
  if (typeof entry?.isDirectory === 'function' && entry.isDirectory()) return 'dir';
  if (typeof entry?.isFile === 'function' && entry.isFile()) return 'file';
  const stat = await fs.stat(webPath);
  return statType(stat) === 'dir' ? 'dir' : 'file';
}

/**
 * @param {{fs: Object, root?: string}} options
 * @returns {import('@itera/core/ports').FilesPort}
 */
export function createWebContainerFilesPort({ fs, root = '/' } = {}) {
  assertWebFs(fs);
  const workspaceRoot = normalizeRoot(root);

  return {
    async stat(relativePath) {
      const webPath = toWebPath(workspaceRoot, relativePath);
      try {
        const stat = await fs.stat(webPath);
        const type = statType(stat);
        return {
          exists: true,
          type,
          bytes: statBytes(stat),
          mode: statMode(stat, type === 'dir' ? 0o755 : 0o644)
        };
      } catch (error) {
        if (isMissingError(error)) return { exists: false, type: 'missing', bytes: 0, mode: 0 };
        throw error;
      }
    },

    async read(relativePath) {
      const normalized = normalizeRelativePath(relativePath);
      const webPath = joinWebPath(workspaceRoot, normalized);
      try {
        const stat = await fs.stat(webPath);
        const type = statType(stat);
        if (type === 'symlink') throw portError('SYMLINK_BLOCKED', `Symlink is not supported in WebContainer FS: ${normalized}`);
        if (type !== 'file') throw portError('NOT_A_FILE', `Target is not a regular file: ${normalized}`);

        const { bytes, text } = await readFileBytes(fs, webPath);
        if (hasNul(bytes)) throw portError('BINARY_FILE', `Binary file is not supported: ${normalized}`);
        return {
          exists: true,
          content: text,
          hash: sha256(bytes),
          bytes: bytes.byteLength,
          mode: statMode(stat)
        };
      } catch (error) {
        if (isMissingError(error)) return { exists: false, content: '', hash: null, bytes: 0, mode: null };
        throw error;
      }
    },

    async write(relativePath, content) {
      const webPath = toWebPath(workspaceRoot, relativePath);
      await writeText(fs, webPath, content);
    },

    async delete(relativePath) {
      const webPath = toWebPath(workspaceRoot, relativePath);
      await fs.rm(webPath, { force: true, recursive: true });
    },

    async list(opts = {}) {
      const startRel = normalizeOptionalRelativePath(opts.path || '');
      const startPath = joinWebPath(workspaceRoot, startRel);
      const depth = Math.max(1, Math.min(6, Number(opts.depth) || DEFAULT_DEPTH));
      const maxLines = Math.max(1, Math.min(400, Number(opts.maxLines) || DEFAULT_MAX_LINES));
      const denied = Array.isArray(opts.denied) ? opts.denied : [];

      const lines = [];
      const entries = [];
      let truncated = 0;
      let readFailed = false;

      async function walk(webDir, relativeDir, level) {
        let children;
        try {
          children = await dirEntries(fs, webDir);
        } catch {
          if (level === 0) readFailed = true;
          return;
        }

        children.sort((a, b) => entryName(a).localeCompare(entryName(b)));
        for (const entry of children) {
          const name = entryName(entry);
          if (!name || TREE_SKIP_NAMES.has(name)) continue;
          const rel = relativeDir ? `${relativeDir}/${name}` : name;
          if (matchesAny(rel, denied) || matchesAny(name, denied)) continue;
          if (lines.length >= maxLines) {
            truncated += 1;
            continue;
          }

          const childWebPath = joinWebPath(workspaceRoot, rel);
          const type = await entryType(fs, childWebPath, entry);
          const indent = '  '.repeat(level);
          if (type === 'dir') {
            lines.push(`${indent}${name}/`);
            entries.push({ path: rel, type: 'dir' });
            if (level + 1 < depth) await walk(childWebPath, rel, level + 1);
          } else {
            let bytes;
            try {
              bytes = statBytes(await fs.stat(childWebPath));
            } catch {
              bytes = utf8ByteLength(name);
            }
            lines.push(`${indent}${name}`);
            entries.push({ path: rel, type: 'file', bytes });
          }
        }
      }

      await walk(startPath, startRel, 0);
      if (truncated > 0) lines.push(`... and ${truncated} more`);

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
