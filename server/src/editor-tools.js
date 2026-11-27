'use strict';

const { HttpError, sha256 } = require('./util');
const { normalizeRelativePath } = require('./security');

function normalizeTextField(value, fieldName, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string.`, undefined, 'EDIT_BAD_TEXT_FIELD');
  }
  if (!allowEmpty && value.length === 0) {
    throw new HttpError(400, `${fieldName} must not be empty.`, undefined, 'EDIT_EMPTY_TEXT_FIELD');
  }
  return value;
}

function countOccurrences(content, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (index <= content.length) {
    const found = content.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function compactWhitespace(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function lineNumberAt(content, index) {
  if (index <= 0) return 1;
  return content.slice(0, index).split('\n').length;
}

function candidateFragments(needle) {
  return String(needle || '')
    .split('\n')
    .map((line) => compactWhitespace(line))
    .filter((line) => line.length >= 8)
    .sort((left, right) => right.length - left.length)
    .slice(0, 4)
    .map((line) => line.slice(0, 80));
}

function nearbySnippets(content, needle) {
  const fragments = candidateFragments(needle);
  if (!fragments.length) return [];

  const lines = String(content || '').split('\n');
  const matches = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const compactLine = compactWhitespace(line);
    if (!compactLine) continue;
    if (!fragments.some((fragment) => compactLine.includes(fragment) || fragment.includes(compactLine.slice(0, Math.min(40, compactLine.length))))) continue;
    matches.push({ line: index + 1, text: line.slice(0, 220) });
    if (matches.length >= 5) break;
  }
  return matches;
}

// Номера строк точных совпадений: при NOT_UNIQUE агенту нужно понять, какое из
// них он имел в виду, а «matched 3 times» об этом не говорит ничего.
function matchLineNumbers(content, needle, limit = 10) {
  const text = String(content || '');
  if (!needle) return [];
  const lines = [];
  let index = 0;
  while (lines.length < limit) {
    const found = text.indexOf(needle, index);
    if (found < 0) break;
    lines.push(lineNumberAt(text, found));
    index = found + needle.length;
  }
  return lines;
}

function exactMatchError({ code, message, fieldName, content, needle, matchCount }) {
  const details = {
    fieldName,
    matchCount,
    matchLines: matchLineNumbers(content, needle),
    needleBytes: Buffer.byteLength(String(needle || ''), 'utf8'),
    hint: 'Edit operations use exact text matching. Whitespace, indentation, and newlines must match the current file.',
    nearby: nearbySnippets(content, needle)
  };
  const status = matchCount > 1 ? 409 : 422;
  return new HttpError(status, message, details, code);
}

// Единственный формат edit-ops. Раньше их было два: строгий валидатор на
// границе команды принимал op/old/new/replaceAll и op/anchor/text, а этот
// парсер — ещё десяток алиасов (type, old_string, find, replace…). Команда
// проходила один и падала на другом, и агент не мог понять, чего от него ждут.
const EDIT_OP_TYPES = Object.freeze(['replace_text', 'delete_text', 'insert_before', 'insert_after']);

const EDIT_OP_FIELDS = Object.freeze({
  replace_text: Object.freeze(['op', 'old', 'new', 'replaceAll']),
  delete_text: Object.freeze(['op', 'old', 'replaceAll']),
  insert_before: Object.freeze(['op', 'anchor', 'text']),
  insert_after: Object.freeze(['op', 'anchor', 'text'])
});

function unsupportedEditOpError(index = 0, value = '') {
  return new HttpError(
    400,
    `payload.ops[${index}].op must be one of: ${EDIT_OP_TYPES.join(', ')}.`,
    { index, op: String(value || '').trim() || null, supported: EDIT_OP_TYPES },
    'EDIT_UNSUPPORTED_OP'
  );
}

function normalizeEditOperation(raw = {}, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, `payload.ops[${index}] must be an object.`, { index }, 'EDIT_BAD_OP');
  }

  const type = String(raw.op || '').trim();
  if (!EDIT_OP_TYPES.includes(type)) throw unsupportedEditOpError(index, raw.op);

  if (type === 'replace_text') {
    return {
      type,
      oldString: normalizeTextField(raw.old, `payload.ops[${index}].old`),
      newString: normalizeTextField(raw.new ?? '', `payload.ops[${index}].new`, { allowEmpty: true }),
      replaceAll: raw.replaceAll === true
    };
  }

  if (type === 'delete_text') {
    return {
      type,
      oldString: normalizeTextField(raw.old, `payload.ops[${index}].old`),
      replaceAll: raw.replaceAll === true
    };
  }

  return {
    type,
    anchor: normalizeTextField(raw.anchor, `payload.ops[${index}].anchor`),
    text: normalizeTextField(raw.text, `payload.ops[${index}].text`),
  };
}

function normalizeEditOperations(input = {}) {
  const rawOps = Array.isArray(input.ops) ? input.ops : [];
  const ops = rawOps.map(normalizeEditOperation);
  if (!ops.length) throw new HttpError(400, 'At least one edit op is required.', undefined, 'EDIT_OPS_REQUIRED');
  if (ops.length > 20) throw new HttpError(400, 'At most 20 edit ops are allowed.', undefined, 'EDIT_TOO_MANY_OPS');
  return ops;
}

function replaceExact(content, oldString, newString, { replaceAll = false, fieldName = 'old', codePrefix = 'OLD_STRING' } = {}) {
  const matchCount = countOccurrences(content, oldString);
  if (matchCount === 0) {
    throw exactMatchError({
      code: `${codePrefix}_NOT_FOUND`,
      message: `${fieldName} was not found in the current file.`,
      fieldName,
      content,
      needle: oldString,
      matchCount
    });
  }
  if (matchCount > 1 && replaceAll !== true) {
    throw exactMatchError({
      code: `${codePrefix}_NOT_UNIQUE`,
      message: `${fieldName} matched ${matchCount} times. Make it unique or set replaceAll: true.`,
      fieldName,
      content,
      needle: oldString,
      matchCount
    });
  }

  return {
    content: replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString),
    matchCount
  };
}

function insertExact(content, anchor, text, position) {
  const matchCount = countOccurrences(content, anchor);
  if (matchCount === 0) {
    throw exactMatchError({
      code: 'ANCHOR_NOT_FOUND',
      message: 'anchor was not found in the current file.',
      fieldName: 'anchor',
      content,
      needle: anchor,
      matchCount
    });
  }
  if (matchCount > 1) {
    throw exactMatchError({
      code: 'ANCHOR_NOT_UNIQUE',
      message: `anchor matched ${matchCount} times. Make the anchor unique.`,
      fieldName: 'anchor',
      content,
      needle: anchor,
      matchCount
    });
  }

  const anchorIndex = content.indexOf(anchor);
  const insertIndex = position === 'before' ? anchorIndex : anchorIndex + anchor.length;
  return {
    content: content.slice(0, insertIndex) + text + content.slice(insertIndex),
    matchCount,
    line: lineNumberAt(content, anchorIndex)
  };
}

function applyEditOperations(content, rawOps = []) {
  let current = String(content || '');
  const ops = normalizeEditOperations({ ops: rawOps });
  const operations = ops.map((op) => ({
    type: op.type,
    replaceAll: op.replaceAll === true || undefined,
    oldBytes: op.oldString ? Buffer.byteLength(op.oldString, 'utf8') : undefined,
    newBytes: op.newString !== undefined ? Buffer.byteLength(op.newString, 'utf8') : undefined,
    anchorBytes: op.anchor ? Buffer.byteLength(op.anchor, 'utf8') : undefined,
    textBytes: op.text ? Buffer.byteLength(op.text, 'utf8') : undefined,
  }));
  const results = [];

  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    const before = current;
    let applied;

    try {
      if (op.type === 'replace_text') {
        applied = replaceExact(current, op.oldString, op.newString, { replaceAll: op.replaceAll });
        current = applied.content;
      } else if (op.type === 'delete_text') {
        applied = replaceExact(current, op.oldString, '', { replaceAll: op.replaceAll });
        current = applied.content;
      } else if (op.type === 'insert_before') {
        applied = insertExact(current, op.anchor, op.text, 'before');
        current = applied.content;
      } else if (op.type === 'insert_after') {
        applied = insertExact(current, op.anchor, op.text, 'after');
        current = applied.content;
      } else {
        throw new HttpError(400, `Unsupported edit op type: ${op.type}.`, { index }, 'EDIT_UNSUPPORTED_OP');
      }
    } catch (error) {
      const code = error.code || 'EDIT_OPERATION_FAILED';
      const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : {};
      results.push({
        index,
        type: op.type,
        status: 'failed',
        ok: false,
        code,
        error: error.message,
        matchCount: details.matchCount,
        changed: false,
        beforeHash: sha256(before),
        afterHash: sha256(before)
      });
      for (let skippedIndex = index + 1; skippedIndex < ops.length; skippedIndex += 1) {
        results.push({
          index: skippedIndex,
          type: ops[skippedIndex].type,
          status: 'skipped',
          ok: false,
          reason: 'previous_failed',
          changed: false
        });
      }
      throw new HttpError(error.status || 422, error.message || `Edit op ${index + 1} failed.`, {
        ...details,
        edit: {
          atomic: true,
          applied: false,
          failedIndex: index,
          operations,
          results
        }
      }, code);
    }

    results.push({
      index,
      type: op.type,
      status: 'ok',
      ok: true,
      matchCount: applied.matchCount,
      changed: before !== current,
      line: applied.line || null,
      beforeHash: sha256(before),
      afterHash: sha256(current)
    });
  }

  return {
    content: current,
    results,
    changed: String(content || '') !== current,
    operations,
    atomic: true,
    applied: true
  };
}

function normalizeDirectEditRequest(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Direct edit request must be an object.', undefined, 'EDIT_BAD_REQUEST');
  }

  const id = String(body.id || body.payloadId || body.changeId || '').trim();
  const projectId = String(body.projectId || body.project || 'itera').trim() || 'itera';
  const path = normalizeRelativePath(body.path || body.file || body.filePath);
  const summary = String(body.summary || `Direct edit ${path}`).trim();

  return {
    id,
    projectId,
    path,
    summary,
    version: body.version ? String(body.version) : undefined,
    baseSha256: String(body.baseSha256 || body.base_sha256 || body.expectedBaseSha256 || '').trim() || null,
    strictBaseSha: body.strictBaseSha === true || body.requireBaseSha === true,
    // Ops остаются сырыми: нормализует их applyEditOperations — ровно один раз.
    // Пока формат принимал алиасы, двойная нормализация проходила незаметно,
    // потому что `type` из первого прохода снова считался валидным входом.
    ops: Array.isArray(body.ops) ? body.ops : []
  };
}

function buildDirectEditEnvelope(body = {}, file = {}) {
  const request = normalizeDirectEditRequest(body);
  if (!file.exists) throw new HttpError(422, `edit requires an existing file: ${request.path}`, undefined, 'EDIT_MISSING_FILE');

  const warnings = [];
  if (request.baseSha256 && file.hash && request.baseSha256 !== file.hash) {
    const warning = {
      code: 'BASE_HASH_MISMATCH_WARNING',
      message: 'baseSha256 does not match the current file; applying anyway because exact edit anchors matched.',
      expected: request.baseSha256,
      actual: file.hash
    };
    if (request.strictBaseSha) {
      throw new HttpError(409, `Base hash mismatch for ${request.path}`, warning, 'BASE_HASH_MISMATCH');
    }
    warnings.push(warning);
  }

  const edit = applyEditOperations(file.content || '', request.ops);
  if (!edit.changed) {
    warnings.push({ code: 'EDIT_NO_OP', message: 'Edit operations matched but did not change file content.' });
  }

  return {
    request,
    edit,
    warnings,
    envelope: {
      schema: 'itera.change.v1',
      payloadId: request.id,
      projectId: request.projectId,
      summary: request.summary,
      version: request.version,
      changes: [{ path: request.path, mode: 'write', content: edit.content }]
    }
  };
}

module.exports = {
  EDIT_OP_FIELDS,
  EDIT_OP_TYPES,
  applyEditOperations,
  buildDirectEditEnvelope,
  countOccurrences,
  normalizeDirectEditRequest,
  normalizeEditOperations,
};