import { normalizeRelativePath, portError } from '@itera/core';

export function normalizeRoot(input = '/') {
  const raw = String(input || '/').replace(/\\/g, '/').trim() || '/';
  if (raw.includes('\0')) throw portError('UNSAFE_PATH', `Unsafe WebContainer root: ${input}`);

  const stack = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!stack.length) throw portError('UNSAFE_PATH', `WebContainer root escapes /: ${input}`);
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length ? `/${stack.join('/')}` : '/';
}

export function normalizeOptionalRelativePath(input = '') {
  const raw = String(input || '').trim();
  if (!raw || raw === '.' || raw === './') return '';
  return normalizeRelativePath(raw);
}

export function toWebPath(root, relativePath = '', { allowRoot = false } = {}) {
  const base = normalizeRoot(root);
  const rel = allowRoot
    ? normalizeOptionalRelativePath(relativePath)
    : normalizeRelativePath(relativePath);

  if (!rel) return base;
  return base === '/' ? `/${rel}` : `${base}/${rel}`;
}

export function parentPath(webPath) {
  const normalized = normalizeRoot(webPath);
  if (normalized === '/') return '/';
  const index = normalized.lastIndexOf('/');
  return index <= 0 ? '/' : normalized.slice(0, index);
}

export function joinWebPath(root, relativePath = '') {
  return toWebPath(root, relativePath, { allowRoot: true });
}

export function isMissingError(error) {
  const code = String(error?.code || error?.name || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  return code === 'ENOENT' ||
    code === 'NOTFOUNDERROR' ||
    code === 'ERR_NOT_FOUND' ||
    message.includes('no such file') ||
    message.includes('not found');
}
