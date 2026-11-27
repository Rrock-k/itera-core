import test from 'node:test';
import assert from 'node:assert/strict';
import { PORT_SPECS, REQUIRED_CAPABILITIES, assertAdapter } from '../src/ports/index.js';

function noop() {}

function fullCapabilities() {
  return {
    runtime: 'node',
    git: 'host',
    process: 'full',
    persistence: 'disk',
    preview: { enabled: true, kind: 'script' },
    commitPrefix: 'demo'
  };
}

function fullAdapter() {
  const adapter = { capabilities: fullCapabilities() };
  for (const [port, methods] of Object.entries(PORT_SPECS)) {
    adapter[port] = Object.fromEntries(methods.map((m) => [m, noop]));
  }
  return adapter;
}

test('assertAdapter принимает полный адаптер и возвращает его же', () => {
  const adapter = fullAdapter();
  assert.equal(assertAdapter(adapter), adapter);
});

test('громко падает, агрегируя ВСЕ пропущенные методы и капабилити', () => {
  const adapter = fullAdapter();
  delete adapter.files.write; // пропущенный метод
  delete adapter.git; // целиком пропущенный порт
  delete adapter.capabilities.commitPrefix; // пропущенная капабилити

  assert.throws(
    () => assertAdapter(adapter, { label: 'node' }),
    (err) => {
      assert.match(err.message, /\[node\]/);
      assert.match(err.message, /files\.write: не функция/);
      assert.match(err.message, /git: порт отсутствует/);
      assert.match(err.message, /capabilities\.commitPrefix: отсутствует/);
      return true;
    }
  );
});

test('нет-объект адаптера — немедленная понятная ошибка', () => {
  assert.throws(() => assertAdapter(null), /ожидался объект, получено null/);
});

test('spec покрывает все пять портов и требует базовые капабилити', () => {
  assert.deepEqual(Object.keys(PORT_SPECS).sort(), ['files', 'git', 'preview', 'process', 'store']);
  assert.ok(REQUIRED_CAPABILITIES.includes('runtime'));
  assert.ok(REQUIRED_CAPABILITIES.includes('commitPrefix'));
});
