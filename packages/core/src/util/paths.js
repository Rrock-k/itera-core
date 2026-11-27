// Нормализация относительного пути воркспейса — ЧИСТАЯ строковая логика, без
// node:path (core обязан работать и в браузере). Отвергает абсолютные пути,
// резолвит `.`/`..`, отвергает выход за корень. Канонический дом; adapter-node
// берёт его отсюда (физический резолв/симлинки остаются в адаптере).

import { portError } from '../errors.js';

export function normalizeRelativePath(input) {
  if (typeof input !== 'string' || !input.trim()) throw portError('PATH_REQUIRED', 'Path is required.');
  const cleaned = input.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned.includes('\0')) throw portError('UNSAFE_PATH', `Unsafe path: ${input}`);
  if (cleaned.startsWith('/')) throw portError('UNSAFE_PATH', `Absolute paths are not allowed: ${input}`);

  const stack = [];
  for (const segment of cleaned.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) throw portError('UNSAFE_PATH', `Path escapes root: ${input}`);
      stack.pop();
      continue;
    }
    stack.push(segment);
  }

  const normalized = stack.join('/');
  if (!normalized) throw portError('UNSAFE_PATH', `Path escapes root: ${input}`);
  return normalized;
}
