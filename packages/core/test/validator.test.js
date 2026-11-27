import test from 'node:test';
import assert from 'node:assert/strict';
import { ChangeValidator, normalizeRelativePath } from '../src/index.js';

const validator = new ChangeValidator({ canonicalProjectId: 'itera' });

function envelope(overrides = {}) {
  return {
    schema: 'itera.change.v1',
    payloadId: '014-add-thing',
    projectId: 'itera',
    summary: 'add thing',
    changes: [{ path: 'src/app.js', mode: 'write', content: 'let x = 1;\n' }],
    ...overrides
  };
}

test('validateEnvelope принимает валидный конверт и нормализует путь/контент', () => {
  const env = envelope({ changes: [{ path: './src/./app.js', mode: 'write', content: 'ok' }] });
  validator.validateEnvelope(env, {});
  assert.equal(env.changes[0].path, 'src/app.js');
  assert.equal(env.changes[0].content, 'ok');
});

test('validateEnvelope громко отвергает кривой конверт', () => {
  assert.throws(() => validator.validateEnvelope(envelope({ schema: 'x' }), {}), (e) => e.code === 'BAD_SCHEMA');
  assert.throws(() => validator.validateEnvelope(envelope({ payloadId: 'nope' }), {}), (e) => e.code === 'BAD_PAYLOAD_ID');
  assert.throws(() => validator.validateEnvelope(envelope({ projectId: 'other' }), {}), (e) => e.code === 'BAD_PROJECT_ID');
  assert.throws(() => validator.validateEnvelope(envelope({ changes: [{ path: 'a', mode: 'nope', content: 'x' }] }), {}), (e) => e.code === 'BAD_MODE');
});

test('resolvePayload берёт контент из sources по id', () => {
  const env = envelope({ changes: [{ path: 'a.js', mode: 'write', source: 's1' }] });
  validator.validateEnvelope(env, { s1: 'from-source' });
  assert.equal(env.changes[0].content, 'from-source');
});

test('validateTextFile: JSON, JS-скрипт, JS-модуль, битый JS, null-байт', () => {
  validator.validateTextFile('a.json', '{"ok":true}');
  validator.validateTextFile('a.js', 'const x = 1;');
  validator.validateTextFile('a.js', 'export const y = 2;'); // ES-модуль
  validator.validateTextFile('a.mjs', 'import x from "y"; export default x;');
  assert.throws(() => validator.validateTextFile('a.json', '{bad'), (e) => e.code === 'JSON_INVALID');
  assert.throws(() => validator.validateTextFile('a.js', 'const = ;'), (e) => e.code === 'JS_INVALID');
  assert.throws(() => validator.validateTextFile('a.cjs', 'export const z = 1;'), (e) => e.code === 'JS_INVALID');
  assert.throws(() => validator.validateTextFile('a.js', 'ok\0nul'), (e) => e.code === 'BINARY_FILE');
});

test('validateProject: битый JS даёт fail-check, чистый — pass', async () => {
  const project = { maxFileBytes: 1_000_000, validators: [] };
  const okChecks = await validator.validateProject(project, [{ path: 'a.js', proposedExists: true, proposedContent: 'const x=1;', proposedBytes: 10 }]);
  assert.equal(validator.hasFailures(okChecks), false);

  const badChecks = await validator.validateProject(project, [{ path: 'a.js', proposedExists: true, proposedContent: 'const = ;', proposedBytes: 9 }]);
  assert.equal(validator.hasFailures(badChecks), true);
  assert.equal(badChecks[0].code, 'JS_INVALID');
});

test('validateExtension проверяет manifest и ссылки через readVirtualFile', async () => {
  const files = {
    'extension-next/manifest.json': JSON.stringify({ manifest_version: 3, name: 'x', version: '1', action: { default_popup: 'popup.html' } }),
    'extension-next/popup.html': '<html></html>'
  };
  const readVirtualFile = async (p) => (p in files ? { exists: true, content: files[p] } : { exists: false, content: '' });
  const project = { maxFileBytes: 1_000_000, validators: ['extension'] };

  const okChecks = await validator.validateProject(project, [], readVirtualFile);
  assert.equal(validator.hasFailures(okChecks), false);

  const readMissingRef = async (p) => (p === 'extension-next/manifest.json' ? { exists: true, content: files['extension-next/manifest.json'] } : { exists: false, content: '' });
  const badChecks = await validator.validateProject(project, [], readMissingRef);
  assert.equal(badChecks[0].code, 'MANIFEST_REFERENCE_MISSING');
});

test('normalizeRelativePath: чистая логика, без node:path', () => {
  assert.equal(normalizeRelativePath('./a/b/../c.js'), 'a/c.js');
  assert.throws(() => normalizeRelativePath('/abs'), (e) => e.code === 'UNSAFE_PATH');
  assert.throws(() => normalizeRelativePath('../escape'), (e) => e.code === 'UNSAFE_PATH');
});
