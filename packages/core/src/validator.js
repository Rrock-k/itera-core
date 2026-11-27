// ChangeValidator — валидация конверта изменения и синтаксиса файлов. Портировано
// из server/src/validator.js. Ключевое отличие: проверка синтаксиса JS через acorn
// (один парсер в Node и в браузере), а не node:vm — иначе core не запустится в
// браузере и получилась бы двойная правда «как проверять JS». HttpError → portError.
// canonicalProjectId инжектируется (core не знает про 'itera').

import { parse } from 'acorn';
import { portError } from './errors.js';
import { normalizeRelativePath } from './util/paths.js';

const ID_PATTERN = /^\d{3,}-[A-Za-z0-9][A-Za-z0-9._-]{1,115}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const MODES = new Set(['replace', 'create', 'delete', 'write']);

// Подсказка должна называть команды, которые сервер действительно принимает.
// Легаси-маркеры ITERA_EDIT_V1/ITERA_UPDATE_V1 он отклоняет сам, поэтому совет
// «используй их» гарантированно приводил ко второй неудачной попытке.
export const PATCH_MODE_DISABLED_HINT = 'Patch mode is disabled. Use ITERA_V2_COMMAND kind:"edit" action:"apply" with ops for focused edits, or kind:"update" for full-file replacement.';

function checkJsSyntax(relativePath, content) {
  const options = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowHashBang: true };
  const isCjs = relativePath.toLowerCase().endsWith('.cjs');
  try {
    parse(content, { ...options, sourceType: 'script' });
    return;
  } catch (scriptError) {
    // .cjs — строго скрипт. Остальное: если не script, пробуем как ES-модуль
    // (export/import/top-level await) — это валидный браузерный код.
    if (isCjs) throw portError('JS_INVALID', `JavaScript syntax error in ${relativePath}: ${scriptError.message}`);
    try {
      parse(content, { ...options, sourceType: 'module' });
    } catch (moduleError) {
      throw portError('JS_INVALID', `JavaScript syntax error in ${relativePath}: ${moduleError.message}`);
    }
  }
}

export class ChangeValidator {
  constructor({ canonicalProjectId = null } = {}) {
    this.canonicalProjectId = canonicalProjectId;
  }

  validateEnvelope(envelope, sources = {}) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw portError('BAD_PACKAGE', 'Change package must be an object.');
    if (envelope.schema !== 'itera.change.v1') throw portError('BAD_SCHEMA', 'Unsupported schema. Expected itera.change.v1.');

    // Одно сообщение на два разных случая учило не тому: «отсутствует» и
    // «неверный формат» требуют от агента разных действий, а видел он всегда
    // требование к формату — даже когда поля просто не было.
    const payloadId = envelope.payloadId || envelope.changeId;
    if (payloadId === undefined || payloadId === null || payloadId === '') {
      throw portError('BAD_PAYLOAD_ID', 'payloadId is required in the change package. Use the same id as the command, for example 014-command-id.');
    }
    if (typeof payloadId !== 'string' || !ID_PATTERN.test(payloadId)) {
      throw portError('BAD_PAYLOAD_ID', `payloadId is malformed: ${JSON.stringify(payloadId)}. It must start with a numeric command prefix, for example 014-command-id.`);
    }
    if (this.canonicalProjectId && envelope.projectId !== this.canonicalProjectId) throw portError('BAD_PROJECT_ID', `projectId must be ${this.canonicalProjectId}.`);
    if (typeof envelope.summary !== 'string' || !envelope.summary.trim()) throw portError('BAD_SUMMARY', 'summary is required.');
    if (!Array.isArray(envelope.changes) || envelope.changes.length < 1 || envelope.changes.length > 50) throw portError('BAD_CHANGES', 'changes must contain 1-50 items.');

    envelope.payloadId = payloadId;
    const seen = new Set();

    for (const change of envelope.changes) {
      if (!change || typeof change !== 'object') throw portError('BAD_CHANGE', 'Each change must be an object.');
      change.path = normalizeRelativePath(change.path);
      if (seen.has(change.path)) throw portError('DUPLICATE_PATH', `Duplicate path: ${change.path}`);
      seen.add(change.path);
      if (change.mode === 'patch') {
        throw portError('PATCH_MODE_DISABLED', PATCH_MODE_DISABLED_HINT);
      }
      if (!MODES.has(change.mode)) throw portError('BAD_MODE', `Unsupported mode: ${change.mode}`);
      if (change.expectedBaseSha256 !== undefined && !HASH_PATTERN.test(change.expectedBaseSha256)) throw portError('BAD_BASE_HASH', `expectedBaseSha256 is invalid for ${change.path}`);
      if (change.mode !== 'delete') change.content = this.resolvePayload(change, sources);
    }
  }

  resolvePayload(change, sources = {}) {
    if (change.mode === 'delete') return '';
    if (typeof change.patch === 'string') {
      throw portError('PATCH_PAYLOAD_DISABLED', 'Patch payloads are disabled. Use content/source for write/create/replace/delete, or ITERA_V2_COMMAND kind:"edit" action:"apply" with ops for focused edits.');
    }
    if (typeof change.content === 'string') return change.content;
    const sourceId = change.source || change.sourceId;
    if (sourceId && Object.prototype.hasOwnProperty.call(sources, sourceId)) return String(sources[sourceId]);
    throw portError('CONTENT_REQUIRED', `Change ${change.path} requires content or source.`);
  }

  validateTextFile(relativePath, content) {
    if (content.includes('\0')) throw portError('BINARY_FILE', `Text file contains a null byte: ${relativePath}`);
    const lower = relativePath.toLowerCase();
    if (lower.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch (error) {
        throw portError('JSON_INVALID', `Invalid JSON in ${relativePath}: ${error.message}`);
      }
    }
    if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('.mjs')) {
      checkJsSyntax(relativePath, content);
    }
  }

  async runChecks(project, artifacts, context = {}) {
    return this.validateProject(
      project,
      artifacts,
      typeof context.readFile === 'function' ? context.readFile : async () => ({ exists: false, content: '' })
    );
  }

  async validateProject(project, artifacts, readVirtualFile) {
    const checks = [];
    try {
      for (const artifact of artifacts) {
        if (artifact.proposedExists) {
          if (artifact.proposedBytes > project.maxFileBytes) throw portError('FILE_TOO_LARGE', `Proposed file is too large: ${artifact.path}`);
          this.validateTextFile(artifact.path, artifact.proposedContent || '');
        }
      }
      if (Array.isArray(project.validators) && project.validators.includes('extension')) await this.validateExtension(project, readVirtualFile);
      checks.push({ name: 'Syntax/project validation', status: 'pass', detail: 'Configured validators passed.' });
    } catch (error) {
      checks.push({ name: 'Syntax/project validation', status: 'fail', detail: error.message, code: error.code || 'VALIDATION_FAILED' });
    }
    return checks;
  }

  async validateExtension(project, readVirtualFile) {
    const manifestFile = await readVirtualFile('extension-next/manifest.json');
    if (!manifestFile.exists) throw portError('MANIFEST_MISSING', 'extension-next/manifest.json is required.');

    let manifest;
    try {
      manifest = JSON.parse(manifestFile.content);
    } catch (error) {
      throw portError('MANIFEST_INVALID', `Invalid extension-next/manifest.json: ${error.message}`);
    }

    if (manifest.manifest_version !== 3) throw portError('MANIFEST_INVALID', 'manifest_version must be 3.');
    if (!manifest.name || !manifest.version) throw portError('MANIFEST_INVALID', 'extension-next/manifest.json requires name and version.');

    const refs = new Set();
    const add = (value) => {
      if (typeof value === 'string' && value && !value.includes('*')) refs.add(`extension-next/${value}`.replace(/\/+/g, '/'));
    };
    add(manifest.background?.service_worker);
    add(manifest.action?.default_popup);
    for (const value of Object.values(manifest.action?.default_icon || {})) add(value);
    for (const value of Object.values(manifest.icons || {})) add(value);
    for (const script of manifest.content_scripts || []) {
      for (const js of script.js || []) add(js);
      for (const css of script.css || []) add(css);
    }
    for (const page of manifest.sandbox?.pages || []) add(page);

    for (const ref of refs) {
      const file = await readVirtualFile(ref);
      if (!file.exists) throw portError('MANIFEST_REFERENCE_MISSING', `extension-next/manifest.json references missing file: ${ref}`);
    }
  }

  hasFailures(checks) {
    return checks.some((check) => check.status === 'fail');
  }
}
