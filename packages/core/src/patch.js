import { coreError } from './errors.js';

function parseRange(raw) {
  const [startRaw, countRaw] = raw.split(',');
  return { start: Number(startRaw), count: countRaw === undefined ? 1 : Number(countRaw) };
}

function splitTextPreserveTrailingNewline(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const hadTrailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
  if (hadTrailingNewline) lines.pop();
  return { lines, hadTrailingNewline };
}

export function parseUnifiedPatch(patchText, filePath = 'file') {
  const patchLines = String(patchText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const hunks = [];
  let index = 0;

  while (index < patchLines.length) {
    const line = patchLines[index];

    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.trim() === '') {
      index += 1;
      continue;
    }

    const match = /^@@\s+-(\d+(?:,\d+)?)\s+\+(\d+(?:,\d+)?)\s+@@/.exec(line);
    if (!match) {
      throw coreError(422, 'PATCH_INVALID', `Invalid unified diff for ${filePath}: expected hunk header, got ${line.slice(0, 80)}`);
    }

    const oldRange = parseRange(match[1]);
    const newRange = parseRange(match[2]);

    if (!Number.isSafeInteger(oldRange.start) || oldRange.start < 0 || !Number.isSafeInteger(oldRange.count) || oldRange.count < 0) {
      throw coreError(422, 'PATCH_INVALID_RANGE', `Invalid old range in ${filePath}.`, { oldRange });
    }
    if (!Number.isSafeInteger(newRange.start) || newRange.start < 0 || !Number.isSafeInteger(newRange.count) || newRange.count < 0) {
      throw coreError(422, 'PATCH_INVALID_RANGE', `Invalid new range in ${filePath}.`, { newRange });
    }

    const hunk = { oldRange, newRange, entries: [] };
    index += 1;

    while (index < patchLines.length) {
      const item = patchLines[index];
      if (item.startsWith('@@ ')) break;
      if (item.startsWith('\\ No newline at end of file')) {
        index += 1;
        continue;
      }

      if (item === '' && index === patchLines.length - 1) {
        index += 1;
        break;
      }

      const prefix = item[0];
      const value = item.slice(1);

      if (prefix === ' ') hunk.entries.push({ type: 'context', value });
      else if (prefix === '-') hunk.entries.push({ type: 'delete', value });
      else if (prefix === '+') hunk.entries.push({ type: 'add', value });
      else throw coreError(422, 'PATCH_INVALID', `Invalid patch line in ${filePath}: ${item.slice(0, 80)}`);

      index += 1;
    }

    const oldLineCount = hunk.entries.filter((entry) => entry.type === 'context' || entry.type === 'delete').length;
    const newLineCount = hunk.entries.filter((entry) => entry.type === 'context' || entry.type === 'add').length;

    if (oldLineCount !== oldRange.count) {
      throw coreError(422, 'PATCH_OLD_RANGE_COUNT_MISMATCH', `Old range count mismatch in ${filePath}.`, { expected: oldRange.count, actual: oldLineCount });
    }

    if (newLineCount !== newRange.count) {
      throw coreError(422, 'PATCH_NEW_RANGE_COUNT_MISMATCH', `New range count mismatch in ${filePath}.`, { expected: newRange.count, actual: newLineCount });
    }

    hunks.push(hunk);
  }

  if (!hunks.length) throw coreError(422, 'PATCH_EMPTY', `Patch has no hunks: ${filePath}`);
  return hunks;
}

export function applyUnifiedPatchStrict(baseText, patchText, filePath = 'file') {
  const { lines: original, hadTrailingNewline } = splitTextPreserveTrailingNewline(baseText);
  const hunks = parseUnifiedPatch(patchText, filePath);
  const result = [];
  let cursor = 0;

  for (const hunk of hunks) {
    const oldStart = hunk.oldRange.start === 0 ? 0 : hunk.oldRange.start - 1;

    if (oldStart < cursor) {
      throw coreError(409, 'PATCH_HUNK_ORDER', `Patch hunks overlap or are out of order in ${filePath}.`, { oldStart: hunk.oldRange.start, cursorLine: cursor + 1 });
    }

    if (oldStart > original.length) {
      throw coreError(409, 'PATCH_RANGE_OUT_OF_BOUNDS', `Patch hunk starts past end of file in ${filePath}.`, { oldStart: hunk.oldRange.start, lineCount: original.length });
    }

    while (cursor < oldStart) result.push(original[cursor++]);

    for (const entry of hunk.entries) {
      if (entry.type === 'context') {
        if (original[cursor] !== entry.value) {
          throw coreError(409, 'PATCH_CONTEXT_MISMATCH', `Patch context mismatch in ${filePath}.`, { expected: entry.value, actual: original[cursor] ?? null, line: cursor + 1 });
        }
        result.push(original[cursor++]);
      } else if (entry.type === 'delete') {
        if (original[cursor] !== entry.value) {
          throw coreError(409, 'PATCH_DELETE_MISMATCH', `Patch delete mismatch in ${filePath}.`, { expected: entry.value, actual: original[cursor] ?? null, line: cursor + 1 });
        }
        cursor += 1;
      } else if (entry.type === 'add') {
        result.push(entry.value);
      }
    }
  }

  while (cursor < original.length) result.push(original[cursor++]);
  return `${result.join('\n')}${hadTrailingNewline ? '\n' : ''}`;
}
