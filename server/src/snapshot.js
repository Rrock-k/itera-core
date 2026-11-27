'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { globalAgentContract } = require('./agent-global-contract');
const { matchesAny } = require('./glob');
const { normalizeRelativePath } = require('./security');
const { HttpError, sha256 } = require('./util');

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SNAPSHOT_FILES = 2000;
const DEFAULT_MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

const ALWAYS_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
]);

const ALWAYS_EXCLUDED_FILES = new Set([
  '.DS_Store',
]);

const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..*)?|id_rsa|id_dsa|id_ecdsa|id_ed25519)$/i;
const SENSITIVE_EXTENSION_RE = /\.(?:pem|key|p12|pfx|crt|cer|der|kdbx)$/i;
const SENSITIVE_PATH_RE = /(?:^|\/)(?:secrets?|credentials?|private-keys?)(?:\/|$)/i;

function cleanText(value, max = 4000) {
  return String(value || '')
    .replace(/\0/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);
}

function runGit(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeoutMs || DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer || 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const result = {
          ok: !error,
          args,
          cwd,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        };

        if (error) {
          const gitError = new Error(cleanText(stderr || stdout || error.message) || 'Git command failed.');
          gitError.code = error.code || 'GIT_COMMAND_FAILED';
          gitError.git = result;
          reject(gitError);
          return;
        }

        resolve(result);
      },
    );
  });
}

function toPosixPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/g, '');
}

function snapshotIncludeValues(request = {}) {
  const input = request.include || request.includes || [];
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,\n]+/)
      : [];
  return raw
    .map((item) => String(item || '').trim().replace(/\s+/g, '_').toLowerCase())
    .filter(Boolean);
}

function requestIncludesSnapshot(request = {}) {
  const values = new Set(snapshotIncludeValues(request));
  return (
    values.has('snapshot') ||
    values.has('project_snapshot') ||
    values.has('project-snapshot') ||
    values.has('snapshot_zip') ||
    values.has('snapshot-zip') ||
    values.has('zip_snapshot') ||
    values.has('zip-snapshot') ||
    values.has('project_zip') ||
    values.has('project-zip') ||
    values.has('full_project') ||
    values.has('full-project') ||
    values.has('project_archive') ||
    values.has('project-archive')
  );
}

async function resolveGitInfo(projectRoot) {
  const root = path.resolve(projectRoot || '.');

  try {
    const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (cleanText(inside.stdout) !== 'true') {
      return { ok: false, reason: 'not-a-git-worktree', projectRoot: root };
    }

    const topLevel = await runGit(root, ['rev-parse', '--show-toplevel']);
    const repoRoot = path.resolve(cleanText(topLevel.stdout));
    const projectPrefix = toPosixPath(path.relative(repoRoot, root));

    if (projectPrefix.startsWith('..') || path.isAbsolute(projectPrefix)) {
      return {
        ok: false,
        reason: 'project-root-outside-git-repo',
        projectRoot: root,
        repoRoot,
        projectPrefix,
      };
    }

    return {
      ok: true,
      projectRoot: root,
      repoRoot,
      projectPrefix: projectPrefix === '.' ? '' : projectPrefix,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error.code === 'ENOENT' ? 'git-binary-not-found' : 'git-unavailable-or-not-a-repository',
      projectRoot: root,
      error: cleanText(error.message),
      stderr: cleanText(error.git?.stderr || ''),
      stdout: cleanText(error.git?.stdout || ''),
    };
  }
}

function repoPathToProjectRelative(repoPath, projectPrefix) {
  const safeRepoPath = toPosixPath(repoPath);
  const safePrefix = toPosixPath(projectPrefix);

  if (!safePrefix) return safeRepoPath;
  if (safeRepoPath === safePrefix) return '';
  if (!safeRepoPath.startsWith(`${safePrefix}/`)) return null;
  return safeRepoPath.slice(safePrefix.length + 1);
}

async function gitSnapshotPaths(project) {
  const git = await resolveGitInfo(project.root);

  if (!git.ok) {
    return {
      ok: false,
      source: 'git-unavailable',
      git,
      paths: [],
      command: null,
    };
  }

  const pathspec = git.projectPrefix ? git.projectPrefix : '.';
  const result = await runGit(git.repoRoot, ['ls-files', '-co', '--exclude-standard', '--', pathspec], {
    maxBuffer: 16 * 1024 * 1024,
  });

  const seen = new Set();
  const paths = [];

  for (const line of result.stdout.split('\n')) {
    const repoPath = line.trim();
    if (!repoPath) continue;

    const relativePath = repoPathToProjectRelative(repoPath, git.projectPrefix);
    if (!relativePath) continue;

    let normalized;
    try {
      normalized = normalizeRelativePath(relativePath);
    } catch {
      continue;
    }

    if (isAlwaysExcludedPath(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }

  paths.sort((left, right) => left.localeCompare(right));

  return {
    ok: true,
    source: 'git-ls-files',
    git,
    paths,
    command: {
      cwd: git.repoRoot,
      args: ['git', 'ls-files', '-co', '--exclude-standard', '--', pathspec],
    },
  };
}

function escapeRegex(value) {
  return String(value || '').replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function segmentGlobToRegex(pattern) {
  let output = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*') output += '[^/]*';
    else if (char === '?') output += '[^/]';
    else output += escapeRegex(char);
  }
  return output;
}

function pathGlobToRegex(pattern) {
  const parts = toPosixPath(pattern).split('/').filter(Boolean);
  const source = parts.map((part) => {
    if (part === '**') return '(?:[^/]+/)*';
    return `${segmentGlobToRegex(part)}/?`;
  }).join('');
  return new RegExp(`^${source.replace(/\\\/?$/, '')}(?:/.*)?$`);
}

function parseGitignoreLine(line, baseDir) {
  let value = String(line || '').trim();
  if (!value || value.startsWith('#')) return null;

  let negated = false;
  if (value.startsWith('!')) {
    negated = true;
    value = value.slice(1).trim();
  }

  if (!value) return null;

  const directoryOnly = value.endsWith('/');
  value = value.replace(/\/+$/g, '');
  const anchored = value.startsWith('/');
  value = value.replace(/^\/+/, '');
  if (!value) return null;

  const base = toPosixPath(baseDir);
  const hasSlash = value.includes('/');
  const fullPattern = base ? `${base}/${value}` : value;
  const regex = hasSlash || anchored || base
    ? pathGlobToRegex(fullPattern)
    : new RegExp(`(^|/)${segmentGlobToRegex(value)}(?:/|$)`);

  return {
    negated,
    directoryOnly,
    pattern: value,
    base,
    regex,
  };
}

async function readGitignoreRules(root, relativeDir) {
  const rules = [];
  const filePath = path.join(root, relativeDir || '', '.gitignore');

  try {
    const text = await fs.readFile(filePath, 'utf8');
    for (const line of text.split('\n')) {
      const rule = parseGitignoreLine(line, relativeDir);
      if (rule) rules.push(rule);
    }
  } catch {
    // Missing .gitignore files are normal.
  }

  return rules;
}

function isAlwaysExcludedPath(relativePath) {
  const safePath = toPosixPath(relativePath);
  if (!safePath) return true;

  const parts = safePath.split('/').filter(Boolean);
  if (!parts.length) return true;

  if (parts.some((part) => ALWAYS_EXCLUDED_DIRS.has(part))) return true;
  if (ALWAYS_EXCLUDED_FILES.has(parts[parts.length - 1])) return true;
  if (SENSITIVE_BASENAME_RE.test(parts[parts.length - 1])) return true;
  if (SENSITIVE_EXTENSION_RE.test(parts[parts.length - 1])) return true;
  if (SENSITIVE_PATH_RE.test(safePath)) return true;

  return false;
}

function isAllowedByProjectPolicy(project, relativePath) {
  const safePath = toPosixPath(relativePath);
  if (!safePath) return false;

  if (typeof project?.isAllowedPath === 'function') return project.isAllowedPath(safePath);

  const allowed = Array.isArray(project?.allowed) && project.allowed.length ? project.allowed : ['**/*'];
  const denied = Array.isArray(project?.denied) ? project.denied : [];
  return matchesAny(safePath, allowed) && !matchesAny(safePath, denied);
}

function isIgnoredByRules(relativePath, isDirectory, rules) {
  const safePath = toPosixPath(relativePath);
  let ignored = false;

  for (const rule of rules || []) {
    if (rule.directoryOnly && !isDirectory) continue;
    if (rule.regex.test(safePath)) ignored = !rule.negated;
  }

  return ignored;
}

async function walkSnapshotPaths(project, gitInfo) {
  const root = path.resolve(project.root);
  const seen = new Set();
  const paths = [];
  const skipped = [];

  async function walk(relativeDir, inheritedRules) {
    const dirRules = await readGitignoreRules(root, relativeDir);
    const rules = inheritedRules.concat(dirRules);
    const absoluteDir = path.join(root, relativeDir || '');
    let entries;

    try {
      entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      skipped.push({ path: toPosixPath(relativeDir || '.'), reason: error.code || 'read-dir-failed' });
      return;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const relativePath = toPosixPath(path.join(relativeDir || '', entry.name));
      const isDirectory = entry.isDirectory();

      if (isAlwaysExcludedPath(relativePath)) {
        skipped.push({ path: relativePath, reason: 'safety-excluded' });
        continue;
      }

      if (isIgnoredByRules(relativePath, isDirectory, rules)) {
        skipped.push({ path: relativePath, reason: 'gitignore' });
        continue;
      }

      if (entry.isSymbolicLink()) {
        skipped.push({ path: relativePath, reason: 'symlink' });
        continue;
      }

      if (isDirectory) {
        await walk(relativePath, rules);
        continue;
      }

      if (!entry.isFile()) {
        skipped.push({ path: relativePath, reason: 'not-file' });
        continue;
      }

      let normalized;
      try {
        normalized = normalizeRelativePath(relativePath);
      } catch {
        skipped.push({ path: relativePath, reason: 'invalid-path' });
        continue;
      }

      if (seen.has(normalized)) continue;
      seen.add(normalized);
      paths.push(normalized);
    }
  }

  await walk('', []);
  paths.sort((left, right) => left.localeCompare(right));

  return {
    ok: true,
    source: 'filesystem-gitignore-fallback',
    git: gitInfo || null,
    paths,
    skipped,
    command: {
      cwd: root,
      args: ['filesystem-walk', 'honor-root-and-nested-.gitignore'],
    },
  };
}

async function selectSnapshotPaths(project, request = {}) {
  const gitSelection = await gitSnapshotPaths(project).catch((error) => ({
    ok: false,
    source: 'git-error',
    git: {
      ok: false,
      reason: 'git-command-failed',
      projectRoot: path.resolve(project.root),
      error: cleanText(error.message),
      stderr: cleanText(error.git?.stderr || ''),
      stdout: cleanText(error.git?.stdout || ''),
    },
    paths: [],
    command: null,
  }));

  if (gitSelection.ok) return gitSelection;

  if (request.requireGitSnapshot === true || request.requireGit === true) {
    throw new HttpError(
      409,
      `Cannot build git snapshot for ${project.id}: ${gitSelection.git?.reason || gitSelection.source}.`,
      gitSelection.git || gitSelection,
      'SNAPSHOT_GIT_UNAVAILABLE',
    );
  }

  return walkSnapshotPaths(project, gitSelection.git || null);
}

function guessLanguageFromPath(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  return ({
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.jsx': 'javascript',
    '.html': 'html',
    '.css': 'css',
    '.json': 'json',
    '.md': 'markdown',
    '.txt': 'text',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.toml': 'toml',
    '.lock': 'lockfile',
    '.gitignore': 'gitignore',
  })[extension] || 'text';
}

function isLikelyTextBuffer(buffer) {
  if (!buffer || !buffer.length) return true;
  if (buffer.includes(0)) return false;
  return true;
}

function resolveSnapshotAbsolutePath(project, relativePath) {
  const root = path.resolve(project.root);
  const normalized = normalizeRelativePath(relativePath);
  const absolutePath = path.resolve(root, normalized);
  const relative = path.relative(root, absolutePath);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new HttpError(403, `Snapshot path escapes project root: ${relativePath}`, undefined, 'SNAPSHOT_PATH_FORBIDDEN');
  }

  return { normalized, absolutePath };
}

async function readSnapshotFile(project, relativePath, limits) {
  const normalized = normalizeRelativePath(relativePath);

  if (isAlwaysExcludedPath(normalized)) {
    return {
      path: normalized,
      ok: false,
      skipped: true,
      reason: 'safety-excluded',
      language: guessLanguageFromPath(normalized),
      chars: 0,
      lines: 0,
      bytes: 0,
      sha256: null,
    };
  }

  const { absolutePath } = resolveSnapshotAbsolutePath(project, normalized);

  try {
    const stat = await fs.lstat(absolutePath);

    if (stat.isSymbolicLink()) {
      return {
        path: normalized,
        ok: false,
        skipped: true,
        reason: 'symlink',
        language: guessLanguageFromPath(normalized),
        chars: 0,
        lines: 0,
        bytes: 0,
        sha256: null,
      };
    }

    if (!stat.isFile()) {
      return {
        path: normalized,
        ok: false,
        skipped: true,
        reason: 'not-file',
        language: guessLanguageFromPath(normalized),
        chars: 0,
        lines: 0,
        bytes: 0,
        sha256: null,
      };
    }

    if (stat.size > limits.maxFileBytes) {
      return {
        path: normalized,
        ok: false,
        skipped: true,
        reason: 'file-too-large',
        language: guessLanguageFromPath(normalized),
        chars: 0,
        lines: 0,
        bytes: stat.size,
        sha256: null,
      };
    }

    const buffer = await fs.readFile(absolutePath);

    if (!isLikelyTextBuffer(buffer)) {
      return {
        path: normalized,
        ok: false,
        skipped: true,
        reason: 'binary',
        language: guessLanguageFromPath(normalized),
        chars: 0,
        lines: 0,
        bytes: buffer.length,
        sha256: sha256(buffer),
      };
    }

    const text = buffer.toString('utf8');

    return {
      path: normalized,
      ok: true,
      skipped: false,
      language: guessLanguageFromPath(normalized),
      chars: text.length,
      lines: text ? text.split('\n').length : 0,
      bytes: buffer.length,
      sha256: sha256(buffer),
      text,
    };
  } catch (error) {
    return {
      path: normalized,
      ok: false,
      skipped: true,
      reason: error.code || 'read-failed',
      error: error.message,
      language: guessLanguageFromPath(normalized),
      chars: 0,
      lines: 0,
      bytes: 0,
      sha256: null,
    };
  }
}

function treeNode() {
  return { dirs: new Map(), files: [] };
}

function renderProjectTree(paths) {
  const root = treeNode();
  const safePaths = Array.from(new Set(paths || [])).sort((left, right) => left.localeCompare(right));

  for (const filePath of safePaths) {
    const parts = toPosixPath(filePath).split('/').filter(Boolean);
    let node = root;

    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      const last = index === parts.length - 1;

      if (last) {
        if (!node.files.includes(part)) node.files.push(part);
      } else {
        if (!node.dirs.has(part)) node.dirs.set(part, treeNode());
        node = node.dirs.get(part);
      }
    }
  }

  const lines = ['.'];

  function renderNode(node, prefix) {
    const dirs = Array.from(node.dirs.entries()).sort((left, right) => left[0].localeCompare(right[0]));
    const files = node.files.slice().sort((left, right) => left.localeCompare(right));
    const entries = dirs
      .map(([name, child]) => ({ type: 'dir', name, child }))
      .concat(files.map((name) => ({ type: 'file', name })));

    entries.forEach((entry, index) => {
      const last = index === entries.length - 1;
      lines.push(`${prefix}${last ? '└── ' : '├── '}${entry.name}${entry.type === 'dir' ? '/' : ''}`);
      if (entry.type === 'dir') renderNode(entry.child, `${prefix}${last ? '    ' : '│   '}`);
    });
  }

  renderNode(root, '');
  return lines.join('\n');
}

function contextFileSymbols(file) {
  if (!file?.ok) return [];
  const lowerPath = String(file.path || '').toLowerCase();
  const text = String(file.text || '');
  const symbols = [];
  const seen = new Set();

  function add(kind, name, line) {
    const safeName = String(name || '').trim();
    if (!safeName || seen.has(`${kind}:${safeName}`)) return;
    seen.add(`${kind}:${safeName}`);
    symbols.push({ kind, name: safeName, line: line || null });
  }

  if (lowerPath.endsWith('.js') || lowerPath.endsWith('.mjs') || lowerPath.endsWith('.cjs') || lowerPath.endsWith('.ts') || lowerPath.endsWith('.tsx')) {
    const patterns = [
      { kind: 'function', regex: /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm },
      { kind: 'class', regex: /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)\b/gm },
      { kind: 'const-function', regex: /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/gm },
    ];

    for (const pattern of patterns) {
      let match;
      while ((match = pattern.regex.exec(text)) && symbols.length < 120) {
        add(pattern.kind, match[1], text.slice(0, match.index).split('\n').length);
      }
    }
  }

  if (lowerPath.endsWith('.css')) {
    const regex = /^([.#][A-Za-z0-9_-]+)[\s,{]/gm;
    let match;
    while ((match = regex.exec(text)) && symbols.length < 120) {
      add('selector', match[1], text.slice(0, match.index).split('\n').length);
    }
  }

  return symbols.slice(0, 80);
}

function fileManifest(files) {
  return files.map((file) => {
    const symbols = (file.symbols || []).slice(0, 12).map((symbol) => `${symbol.name}@${symbol.line || '?'}`).join(', ');
    return [
      `- ${file.path}`,
      `lang=${file.language || 'text'}`,
      `lines=${file.lines || 0}`,
      `chars=${file.chars || 0}`,
      `bytes=${file.bytes || 0}`,
      file.sha256 ? `sha256=${file.sha256}` : '',
      symbols ? `symbols=${symbols}` : '',
    ].filter(Boolean).join(' | ');
  });
}

function entrypoints(paths) {
  return paths.filter((filePath) => /(^|\/)(package\.json|manifest\.json|README\.md|AGENTS\.md|src\/main\.[jt]sx?|src\/index\.[jt]sx?|src\/server\.[jt]s|src\/app\.[jt]sx?|main\.[jt]sx?|index\.[jt]sx?|App\.[jt]sx?)$/i.test(filePath));
}

function agentInstructionText(files) {
  return files
    .filter((file) => file.ok && /(^|\/)(AGENTS\.md|\.agents\.md|\.agent\.md)$/i.test(file.path || ''))
    .map((file) => `SOURCE ${file.path}\n${String(file.text || '').trim()}`)
    .filter(Boolean)
    .join('\n\n---\n\n');
}

function readmeExcerpt(files) {
  const file = files.find((item) => item.ok && /(^|\/)README\.md$/i.test(item.path || ''));
  return file ? String(file.text || '').slice(0, 6000) : '';
}

function snapshotReaderPyText() {
  return [
    '#!/usr/bin/env python3',
    'import argparse, json, pathlib, re, zipfile',
    '',
    'def text_file(z, name):',
    '    try:',
    '        return z.read(name).decode("utf-8")',
    '    except Exception:',
    '        return None',
    '',
    'def main():',
    '    parser = argparse.ArgumentParser(description="Inspect an itera project snapshot without extra context requests.")',
    '    parser.add_argument("zip_path")',
    '    parser.add_argument("command", choices=["info", "list", "find", "grep", "cat", "lines", "extract"])',
    '    parser.add_argument("args", nargs="*")',
    '    ns = parser.parse_args()',
    '    with zipfile.ZipFile(ns.zip_path) as z:',
    '        names = z.namelist()',
    '        if ns.command == "info":',
    '            manifest = json.loads(z.read("index.json").decode("utf-8"))',
    '            print(json.dumps({',
    '                "projectId": manifest.get("projectId"),',
    '                "requestId": manifest.get("requestId"),',
    '                "generatedAt": manifest.get("generatedAt"),',
    '                "fileCount": len(manifest.get("files", [])),',
    '                "skippedCount": len(manifest.get("skippedFiles", [])),',
    '            }, indent=2))',
    '        elif ns.command == "list":',
    '            pattern = re.compile(ns.args[0], re.I) if ns.args else None',
    '            print("\\n".join(name for name in names if not pattern or pattern.search(name)))',
    '        elif ns.command == "find":',
    '            needle = ns.args[0].lower()',
    '            print("\\n".join(name for name in names if needle in name.lower()))',
    '        elif ns.command == "grep":',
    '            rx = re.compile(ns.args[0])',
    '            path_rx = re.compile(ns.args[1], re.I) if len(ns.args) > 1 else None',
    '            for name in names:',
    '                if path_rx and not path_rx.search(name):',
    '                    continue',
    '                text = text_file(z, name)',
    '                if text is None:',
    '                    continue',
    '                for line_no, line in enumerate(text.splitlines(), 1):',
    '                    if rx.search(line):',
    '                        print(f"{name}:{line_no}: {line}")',
    '        elif ns.command == "cat":',
    '            print(z.read(ns.args[0]).decode("utf-8"))',
    '        elif ns.command == "lines":',
    '            name, start, end = ns.args[0], int(ns.args[1]), int(ns.args[2])',
    '            text = z.read(name).decode("utf-8").splitlines()',
    '            for line_no in range(start, min(end, len(text)) + 1):',
    '                print(f"{line_no:04d}: {text[line_no-1]}")',
    '        elif ns.command == "extract":',
    '            target = pathlib.Path(ns.args[0] if ns.args else pathlib.Path(ns.zip_path).stem)',
    '            target.mkdir(parents=True, exist_ok=True)',
    '            z.extractall(target)',
    '            print(target.resolve())',
    '',
    'if __name__ == "__main__":',
    '    main()',
    '',
  ].join('\n');
}

const ZIP_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = ZIP_CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  return {
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
  };
}

function makeStoredZip(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(toPosixPath(entry.name || 'file.txt'), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const checksum = crc32(data);
    const { dosDate, dosTime } = zipDosDateTime(entry.date || new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function safeFilePart(value, fallback = 'snapshot') {
  return String(value || fallback)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || fallback;
}

function snapshotBaseName(projectId, requestId) {
  return `itera-snapshot-${safeFilePart(projectId, 'project')}-${safeFilePart(requestId, 'request')}`;
}

function snapshotWorkflowText(projectId, requestId) {
  const zipName = `${snapshotBaseName(projectId, requestId)}.zip`;
  return [
    '# Snapshot-first workflow',
    '',
    `Archive: ${zipName}`,
    '',
    '1. Treat this ZIP as the baseline source tree for the current work slice.',
    '2. Inspect or extract it immediately. Search locally before requesting more context.',
    '3. Plan the whole next change slice from the snapshot instead of discovering one file at a time.',
    '4. Do not request a file already present in the snapshot unless it changed after snapshot generation or an exact fresh edit anchor is required.',
    '5. Keep a small dirty-file set for files changed after the snapshot; refresh only those files.',
    '6. Snapshot replaces discovery reads, not runtime verification. Batch syntax checks, tests, logs, and API probes into as few terminal calls as practical.',
    '',
    'Quick commands:',
    `- python tools/reader.py ${zipName} info`,
    `- python tools/reader.py ${zipName} find server.js`,
    `- python tools/reader.py ${zipName} grep "processV2QueuedCommand" "server/src"`,
    `- python tools/reader.py ${zipName} lines files/server/src/server.js 1180 1260`,
    `- python tools/reader.py ${zipName} extract ./snapshot-work`,
    '',
    'Use focused context only for deltas. Use terminal for execution, not repeated source discovery.',
  ].join('\n');
}

function buildIndexText({ requestId, project, generatedAt, selection, files, skipped, limits, globalAgentContract: globalAgentContractInfo }) {
  const okFiles = files.filter((file) => file.ok);
  const okPaths = okFiles.map((file) => file.path);
  const skippedLines = skipped.map((file) => `- ${file.path} | reason=${file.reason || file.code || 'skipped'} | bytes=${file.bytes || 0}`);
  const entrypointPaths = entrypoints(okPaths);
  const instructions = agentInstructionText(okFiles);
  const readme = readmeExcerpt(okFiles);

  const lines = [];
  lines.push('PROJECT_SNAPSHOT_INDEX_V1');
  lines.push('');
  lines.push(`project: ${project.id}`);
  lines.push(`requestId: ${requestId}`);
  lines.push(`generatedAt: ${generatedAt}`);
  lines.push(`snapshotZip: ${snapshotBaseName(project.id, requestId)}.zip`);
  lines.push(`source: ${selection.source}`);
  lines.push(`fileCount: ${okFiles.length}`);
  lines.push(`skippedCount: ${skipped.length}`);
  lines.push(`totalBytes: ${okFiles.reduce((sum, file) => sum + (file.bytes || 0), 0)}`);
  lines.push('');
  lines.push('SOURCE_SELECTION');
  if (selection.source === 'git-ls-files') {
    lines.push('- Files are selected by git, not by a hardcoded project file list.');
    lines.push(`- Command: ${selection.command.args.join(' ')}`);
    lines.push(`- Repo root: ${selection.git.repoRoot}`);
    lines.push(`- Project root: ${selection.git.projectRoot}`);
    lines.push(`- Project prefix: ${selection.git.projectPrefix || '.'}`);
  } else if (selection.source === 'runtime-files-port') {
    lines.push('- Files are selected and read by the workspace runtime owner through the canonical FilesPort.');
    lines.push(`- Runtime target: ${selection.runtimeTarget || project.runtimeTarget || 'unknown'}`);
    lines.push(`- Operation: ${selection.command?.args?.join(' ') || 'files.list + files.read'}`);
    lines.push('- Gate host filesystem paths are not used.');
  } else {
    lines.push('- Git was unavailable or this project root is not inside a git worktree.');
    lines.push('- Files are selected by recursive filesystem walk with root/nested .gitignore rules plus safety filters.');
    lines.push(`- Git reason: ${selection.git?.reason || 'unknown'}`);
    if (selection.git?.error) lines.push(`- Git error: ${selection.git.error}`);
    lines.push(`- Project root: ${selection.git?.projectRoot || path.resolve(project.root)}`);
  }
  lines.push('');
  lines.push('SAFETY_LIMITS');
  lines.push(JSON.stringify(limits, null, 2));
  lines.push('');
  lines.push('HOW_TO_USE');
  lines.push(snapshotWorkflowText(project.id, requestId));
  lines.push('- Use this index for quick orientation and file_search anchors.');
  lines.push('- Do not rely on chat preview if the ZIP attachment is present.');
  lines.push('');
  if (globalAgentContractInfo?.text) {
    lines.push('GLOBAL_AGENT_CONTRACT');
    lines.push(`source: ${globalAgentContractInfo.source || 'server/src/agent-global-contract.js'}`);
    lines.push('<<<BEGIN:server/src/agent-global-contract.js>>>');
    lines.push(globalAgentContractInfo.text);
    lines.push('<<<END:server/src/agent-global-contract.js>>>');
    lines.push('');
  }


  if (instructions) {
    lines.push('AGENT_INSTRUCTIONS');
    lines.push('<<<BEGIN:AGENTS.md>>>');
    lines.push(instructions);
    lines.push('<<<END:AGENTS.md>>>');
    lines.push('');
  }

  if (readme) {
    lines.push('README_EXCERPT');
    lines.push('<<<BEGIN:README.md>>>');
    lines.push(readme);
    lines.push('<<<END:README.md>>>');
    lines.push('');
  }

  lines.push('PROJECT_TREE');
  lines.push(renderProjectTree(okPaths));
  lines.push('');
  lines.push('ENTRYPOINTS');
  if (entrypointPaths.length) entrypointPaths.forEach((filePath) => lines.push(`- ${filePath}`));
  else lines.push('- none detected');
  lines.push('');
  lines.push('FILE_MANIFEST');
  lines.push(...fileManifest(okFiles));
  lines.push('');

  if (skippedLines.length) {
    lines.push('SKIPPED_FILES');
    lines.push(...skippedLines.slice(0, 400));
    if (skippedLines.length > 400) lines.push(`- ... ${skippedLines.length - 400} more skipped files`);
    lines.push('');
  }

  lines.push('END_PROJECT_SNAPSHOT_INDEX');
  return lines.join('\n');
}

async function collectProjectSnapshotFiles(registry, request = {}) {
  const projectId = String(request.projectId || request.project || '').trim();
  if (!projectId) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');

  const project = registry.get(projectId);
  const requestId = String(request.id || request.requestId || `snapshot-${Date.now()}`);
  const generatedAt = new Date().toISOString();
  const globalAgentContractInfo = globalAgentContract();

  const selection = await selectSnapshotPaths(project, request);
  const limits = {
    maxFiles: Math.max(1, Math.min(Number(request.maxSnapshotFiles || DEFAULT_MAX_SNAPSHOT_FILES), 10_000)),
    maxFileBytes: Math.max(1024, Math.min(Number(request.maxSnapshotFileBytes || project.maxFileBytes || DEFAULT_MAX_FILE_BYTES), 20 * 1024 * 1024)),
    maxSnapshotBytes: Math.max(1024, Math.min(Number(request.maxSnapshotBytes || DEFAULT_MAX_SNAPSHOT_BYTES), 80 * 1024 * 1024)),
  };

  const files = [];
  const skipped = Array.isArray(selection.skipped) ? selection.skipped.slice() : [];
  let totalBytes = 0;

  for (const relativePath of selection.paths) {
    if (!isAllowedByProjectPolicy(project, relativePath)) {
      skipped.push({
        path: relativePath,
        ok: false,
        skipped: true,
        reason: 'path-policy-denied',
        bytes: 0,
      });
      continue;
    }

    if (files.length >= limits.maxFiles) {
      skipped.push({
        path: relativePath,
        ok: false,
        skipped: true,
        reason: 'snapshot-file-count-limit',
        bytes: 0,
      });
      continue;
    }

    const file = await readSnapshotFile(project, relativePath, limits);

    if (!file.ok) {
      skipped.push(file);
      continue;
    }

    if (totalBytes + file.bytes > limits.maxSnapshotBytes) {
      skipped.push({
        ...file,
        ok: false,
        skipped: true,
        text: undefined,
        reason: 'snapshot-total-size-limit',
      });
      continue;
    }

    file.symbols = contextFileSymbols(file);
    files.push(file);
    totalBytes += file.bytes;
  }

  const indexFiles = files.map((file) => ({
    path: file.path,
    ok: true,
    language: file.language,
    chars: file.chars,
    lines: file.lines,
    bytes: file.bytes,
    sha256: file.sha256,
    symbols: file.symbols || [],
  }));

  const skippedFiles = skipped.map((file) => ({
    path: file.path,
    ok: false,
    skipped: true,
    reason: file.reason || file.code || 'skipped',
    language: file.language || guessLanguageFromPath(file.path),
    chars: 0,
    lines: 0,
    bytes: file.bytes || 0,
    sha256: file.sha256 || null,
    error: file.error || null,
  }));

  return {
    project,
    requestId,
    generatedAt,
    globalAgentContractInfo,
    selection,
    limits,
    files,
    indexFiles,
    skippedFiles,
    totalBytes,
  };
}

async function collectProjectSnapshotFilesFromFilesPort(project, filesPort, request = {}) {
  if (!project?.id) throw new HttpError(400, 'projectId is required.', undefined, 'PROJECT_REQUIRED');
  if (!filesPort || typeof filesPort.list !== 'function' || typeof filesPort.read !== 'function') {
    throw new HttpError(500, 'Snapshot FilesPort is not configured.', undefined, 'SNAPSHOT_FILES_PORT_MISSING');
  }

  const requestId = String(request.id || request.requestId || `snapshot-${Date.now()}`);
  const generatedAt = new Date().toISOString();
  const globalAgentContractInfo = globalAgentContract();
  const limits = {
    maxFiles: Math.max(1, Math.min(Number(request.maxSnapshotFiles || DEFAULT_MAX_SNAPSHOT_FILES), 10_000)),
    maxFileBytes: Math.max(1024, Math.min(Number(request.maxSnapshotFileBytes || project.maxFileBytes || DEFAULT_MAX_FILE_BYTES), 20 * 1024 * 1024)),
    maxSnapshotBytes: Math.max(1024, Math.min(Number(request.maxSnapshotBytes || DEFAULT_MAX_SNAPSHOT_BYTES), 80 * 1024 * 1024)),
  };
  const tree = await filesPort.list({
    depth: 6,
    maxLines: limits.maxFiles + 1,
    denied: Array.isArray(project.denied) ? project.denied : []
  });

  if (tree?.unavailable === true) {
    throw new HttpError(
      502,
      `Workspace runtime could not list snapshot files for ${project.id}.`,
      { projectId: project.id, runtimeTarget: project.runtimeTarget || request.runtimeTarget || null },
      'SNAPSHOT_RUNTIME_UNAVAILABLE'
    );
  }
  if (tree?.truncated === true) {
    throw new HttpError(
      413,
      `Workspace snapshot exceeds ${limits.maxFiles} files.`,
      { projectId: project.id, maxFiles: limits.maxFiles },
      'SNAPSHOT_FILE_COUNT_LIMIT'
    );
  }

  const selectionPaths = [...new Set((Array.isArray(tree?.entries) ? tree.entries : [])
    .filter((entry) => entry?.type === 'file')
    .map((entry) => String(entry.path || ''))
    .filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  if (selectionPaths.length > limits.maxFiles) {
    throw new HttpError(
      413,
      `Workspace snapshot exceeds ${limits.maxFiles} files.`,
      { projectId: project.id, maxFiles: limits.maxFiles, fileCount: selectionPaths.length },
      'SNAPSHOT_FILE_COUNT_LIMIT'
    );
  }

  const selection = {
    ok: true,
    source: 'runtime-files-port',
    runtimeTarget: String(request.runtimeTarget || project.runtimeTarget || '').trim() || null,
    git: null,
    paths: selectionPaths,
    skipped: [],
    command: { args: ['files.list', 'files.read'], depth: 6 }
  };
  const files = [];
  const skipped = [];
  let totalBytes = 0;

  for (const relativePath of selectionPaths) {
    const normalized = normalizeRelativePath(relativePath);
    if (isAlwaysExcludedPath(normalized)) {
      skipped.push({ path: normalized, reason: 'safety-excluded', bytes: 0 });
      continue;
    }
    if (!isAllowedByProjectPolicy(project, normalized)) {
      skipped.push({ path: normalized, reason: 'path-policy-denied', bytes: 0 });
      continue;
    }

    let source;
    try {
      source = await filesPort.read(normalized);
    } catch (error) {
      skipped.push({
        path: normalized,
        reason: error.code === 'BINARY_FILE' ? 'binary' : error.code || 'read-failed',
        error: error.message || String(error),
        bytes: 0
      });
      continue;
    }
    if (source?.exists !== true) {
      skipped.push({ path: normalized, reason: 'not-found', bytes: 0 });
      continue;
    }

    const text = String(source.content || '');
    const bytes = Number(source.bytes || Buffer.byteLength(text, 'utf8')) || 0;
    if (bytes > limits.maxFileBytes) {
      skipped.push({ path: normalized, reason: 'file-too-large', bytes });
      continue;
    }
    if (text.includes('\0')) {
      skipped.push({ path: normalized, reason: 'binary', bytes, sha256: source.hash || null });
      continue;
    }
    if (totalBytes + bytes > limits.maxSnapshotBytes) {
      skipped.push({ path: normalized, reason: 'snapshot-total-size-limit', bytes });
      continue;
    }

    const file = {
      path: normalized,
      ok: true,
      skipped: false,
      language: guessLanguageFromPath(normalized),
      chars: text.length,
      lines: text ? text.split('\n').length : 0,
      bytes,
      sha256: source.hash || sha256(Buffer.from(text, 'utf8')),
      text
    };
    file.symbols = contextFileSymbols(file);
    files.push(file);
    totalBytes += bytes;
  }

  const indexFiles = files.map((file) => ({
    path: file.path,
    ok: true,
    language: file.language,
    chars: file.chars,
    lines: file.lines,
    bytes: file.bytes,
    sha256: file.sha256,
    symbols: file.symbols || []
  }));
  const skippedFiles = skipped.map((file) => ({
    path: file.path,
    ok: false,
    skipped: true,
    reason: file.reason || file.code || 'skipped',
    language: file.language || guessLanguageFromPath(file.path),
    chars: 0,
    lines: 0,
    bytes: file.bytes || 0,
    sha256: file.sha256 || null,
    error: file.error || null
  }));

  return {
    project,
    requestId,
    generatedAt,
    globalAgentContractInfo,
    selection,
    limits,
    files,
    indexFiles,
    skippedFiles,
    totalBytes
  };
}

async function buildProjectSnapshotFromCollection(collection) {
  const {
    project,
    requestId,
    generatedAt,
    globalAgentContractInfo,
    selection,
    limits,
    files,
    indexFiles,
    skippedFiles,
    totalBytes,
  } = collection;

  const baseName = snapshotBaseName(project.id, requestId);
  const indexText = buildIndexText({
    requestId,
    project,
    generatedAt,
    selection,
    files,
    globalAgentContract: globalAgentContractInfo,
    skipped: skippedFiles,
    limits,
  });

  const manifest = {
    schema: 'itera.snapshot.v1',
    source: selection.source,
    requestId,
    projectId: project.id,
    projectLabel: project.label,
    generatedAt,
    selection: {
      source: selection.source,
      git: selection.git || null,
      command: selection.command || null,
    },
    limits,
    files: indexFiles,
    skippedFiles,
    globalAgentContract: {
      ok: globalAgentContractInfo.ok === true,
      source: globalAgentContractInfo.source || 'server/src/agent-global-contract.js',
      chars: globalAgentContractInfo.chars || 0,
      warning: globalAgentContractInfo.warning || null,
    },
  };

  const zipEntries = [
    { name: 'README_FOR_LLM.md', data: indexText },
    { name: 'SNAPSHOT_WORKFLOW.md', data: snapshotWorkflowText(project.id, requestId) },
    { name: 'snapshot-index.txt', data: indexText },
    { name: 'index.json', data: JSON.stringify(manifest, null, 2) },
    { name: 'tools/reader.py', data: snapshotReaderPyText() },
  ];

  for (const file of files) {
    zipEntries.push({ name: `files/${file.path}`, data: file.text || '' });
  }

  const zipBuffer = makeStoredZip(zipEntries);

  return {
    ok: true,
    requestId,
    projectId: project.id,
    projectLabel: project.label,
    generatedAt,
    requestedPaths: selection.paths,
    files: indexFiles,
    skippedFiles,
    responseText: indexText,
    attachments: [
      {
        fileName: `${baseName}.zip`,
        mimeType: 'application/zip',
        encoding: 'base64',
        contentBase64: zipBuffer.toString('base64'),
        size: zipBuffer.length,
      },
      {
        fileName: `${baseName}-index.txt`,
        mimeType: 'text/plain;charset=utf-8',
        encoding: 'text',
        content: indexText,
        size: Buffer.byteLength(indexText, 'utf8'),
      },
    ],
    snapshot: {
      schema: 'itera.snapshot.v1',
      source: selection.source,
      zipFileName: `${baseName}.zip`,
      indexFileName: `${baseName}-index.txt`,
      zipBytes: zipBuffer.length,
      fileCount: files.length,
      skippedCount: skippedFiles.length,
      totalBytes,
      git: selection.git || null,
      command: selection.command || null,
    },
  };
}

async function buildProjectSnapshot(registry, request = {}) {
  return buildProjectSnapshotFromCollection(await collectProjectSnapshotFiles(registry, request));
}

async function buildProjectSnapshotFromFilesPort(project, filesPort, request = {}) {
  return buildProjectSnapshotFromCollection(
    await collectProjectSnapshotFilesFromFilesPort(project, filesPort, request)
  );
}

module.exports = {
  buildProjectSnapshot,
  buildProjectSnapshotFromFilesPort,
  requestIncludesSnapshot,
};
