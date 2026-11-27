// Общие fs-хелперы node-адаптера (единственная копия на пакет). Портировано из
// server/src/util.js. writeJsonAtomic/writeTextAtomic здесь САМИ создают
// родительскую папку — так надёжнее (снапшоты/бэкапы пишутся во вложенные пути).

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256 } from '@itera/core';

export { sha256 };

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson(filePath, fallback = undefined) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export async function writeJsonAtomic(filePath, value) {
  await ensureDir(path.dirname(filePath));
  const tempPath = `${filePath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tempPath, filePath);
}

export async function writeTextAtomic(filePath, content, mode = 0o644) {
  await ensureDir(path.dirname(filePath));
  const tempPath = `${filePath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  await fs.writeFile(tempPath, String(content), 'utf8');
  if (mode !== undefined && mode !== null) await fs.chmod(tempPath, mode);
  await fs.rename(tempPath, filePath);
}

export function safeFileName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}
