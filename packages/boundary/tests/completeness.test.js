'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { defineBoundary } = require('../index');
const boundaries = require('../definitions');
const { scanArchitectureCompleteness } = require('../completeness');

const rootDir = path.resolve(__dirname, '../../..');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'itera-boundary-'));
}

function write(root, file, content) {
  fs.writeFileSync(path.join(root, file), content);
}

test('current repository architecture is complete', () => {
  const report = scanArchitectureCompleteness(boundaries, { rootDir });
  assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
  assert.equal(report.summary.completeBoundaries, report.summary.totalBoundaries);

  for (const boundary of report.boundaries.filter((item) => item.messages)) {
    assert.equal(boundary.messages.actual, boundary.messages.expected, boundary.id);
  }
});

test('completeness rejects missing and undeclared message senders and receivers', () => {
  const root = tempRoot();
  write(root, 'sender.js', [
    "message('ITERA_NEXT_DECLARED');",
    "message('ITERA_NEXT_UNDECLARED');"
  ].join('\n'));
  write(root, 'receiver.js', [
    "if (type === 'ITERA_NEXT_DECLARED') {}",
    "if (type === 'ITERA_NEXT_UNDECLARED') {}"
  ].join('\n'));
  write(root, 'literal-a.js', "const TYPE = 'ITERA_NEXT_DECLARED';\n");
  write(root, 'literal-b.js', 'module.exports = true;\n');
  write(root, 'evidence.js', 'module.exports = true;\n');

  const boundary = defineBoundary({
    id: 'synthetic-messages',
    from: { id: 'a', label: 'A' },
    to: { id: 'b', label: 'B' },
    evidence: ['evidence.js'],
    methods: {
      ITERA_NEXT_DECLARED: {},
      ITERA_NEXT_MISSING: {}
    },
    coverage: {
      methodSendSources: ['sender.js'],
      methodReceiveSources: ['receiver.js'],
      methodLiteralSources: ['literal-a.js', 'literal-b.js']
    }
  });

  const report = scanArchitectureCompleteness([boundary], { rootDir: root });
  const codes = new Set(report.violations.map((item) => item.code));

  assert.equal(report.ok, false);
  assert.ok(codes.has('UNDECLARED_MESSAGE_SEND'));
  assert.ok(codes.has('UNDECLARED_MESSAGE_RECEIVE'));
  assert.ok(codes.has('MISSING_MESSAGE_SEND'));
  assert.ok(codes.has('MISSING_MESSAGE_RECEIVE'));
  assert.ok(codes.has('MESSAGE_LITERAL_MISSING'));
});

test('completeness rejects undeclared routes and local state', () => {
  const root = tempRoot();
  write(root, 'client.js', [
    "const route = '/api/actual';",
    "const PRODUCT_KEY = 'actualState';"
  ].join('\n'));
  write(root, 'owner.js', "if (pathname === '/api/actual') {}\n");
  write(root, 'evidence.js', 'module.exports = true;\n');

  const boundary = defineBoundary({
    id: 'synthetic-storage',
    from: { id: 'a', label: 'A' },
    to: { id: 'b', label: 'B' },
    evidence: ['evidence.js'],
    methods: {
      '/api/declared': {}
    },
    coverage: {
      routeSources: ['client.js'],
      routeOwnerSources: ['owner.js'],
      localStateSources: ['client.js'],
      localStateKeys: ['declaredState']
    }
  });

  const report = scanArchitectureCompleteness([boundary], { rootDir: root });
  const codes = new Set(report.violations.map((item) => item.code));

  assert.equal(report.ok, false);
  assert.ok(codes.has('UNDECLARED_ROUTE'));
  assert.ok(codes.has('STALE_ROUTE'));
  assert.ok(codes.has('UNDECLARED_LOCAL_STATE'));
  assert.ok(codes.has('STALE_LOCAL_STATE'));
});
