// Безопасный резолв путей воркспейса для node-адаптера. Портировано из
// server/src/security.js, но БЕЗ политики allowed/denied — она остаётся в ядре.
// Здесь только физическая безопасность файловой системы: нормализация, запрет
// выхода за корень, блокировка симлинк-обхода.

import path from 'node:path';
import fs from 'node:fs/promises';
import { portError, normalizeRelativePath } from '@itera/core';

// normalizeRelativePath — единственный дом в @itera/core (чистая логика, без
// node:path, работает и в браузере). Реэкспорт для обратной совместимости.
export { normalizeRelativePath };

// Только нормализация + запрет выхода за корень. Симлинки НЕ проверяются —
// используется там, где симлинк надо ОТРАЗИТЬ (stat, обход дерева), а не блокировать.
export function resolveSafe(root, inputPath) {
  const relativePath = normalizeRelativePath(inputPath);
  const absRoot = path.resolve(root);
  const absolutePath = path.resolve(absRoot, ...relativePath.split('/'));
  const relation = path.relative(absRoot, absolutePath);
  if (relation.startsWith('..') || path.isAbsolute(relation)) {
    throw portError('PATH_ESCAPES_ROOT', `Path escapes root: ${relativePath}`);
  }
  return { relativePath, absolutePath, root: absRoot };
}

export async function assertNoSymlinkTraversal(absRoot, absolutePath) {
  const relative = path.relative(absRoot, absolutePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw portError('PATH_ESCAPES_ROOT', 'Path escapes root.');
  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = absRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw portError('SYMLINK_BLOCKED', `Symbolic link blocked: ${path.relative(absRoot, cursor)}`);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

// resolveSafe + блокировка симлинк-обхода. Для read/write/delete.
export async function resolveInsideRoot(root, inputPath) {
  const resolved = resolveSafe(root, inputPath);
  await assertNoSymlinkTraversal(resolved.root, resolved.absolutePath);
  return resolved;
}
