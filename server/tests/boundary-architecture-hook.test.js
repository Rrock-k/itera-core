'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  boundaryArchitectureChangedPaths,
  regenerateBoundaryArchitectureNow,
  shouldRegenerateBoundaryArchitecture
} = require('../src/boundary-architecture-hook');

test('Boundary architecture hook ignores unrelated and generated-only changes', () => {
  const record = {
    files: [
      { path: 'README.md', noOp: false },
      { path: '.itera/architecture.json', noOp: false }
    ]
  };

  assert.equal(shouldRegenerateBoundaryArchitecture(record), false);
  assert.deepEqual(boundaryArchitectureChangedPaths(record), []);
});

test('Boundary architecture hook covers every architecture and transport source root', () => {
  const record = {
    files: [
      { path: 'packages/boundary/definitions/extension-server.js', noOp: false },
      { path: 'extension-next/background.js', noOp: false },
      { path: 'server/src/server.js', noOp: false },
      { path: 'server/public/architecture.js', noOp: false },
      { path: 'host/host-agent.js', noOp: false },
      { path: 'docs/boundary-sdk.md', noOp: false },
      { path: 'CONSTITUTION.md', noOp: false },
      { path: 'package.json', noOp: false }
    ]
  };

  assert.equal(shouldRegenerateBoundaryArchitecture(record), true);
  assert.deepEqual(boundaryArchitectureChangedPaths(record), [
    'packages/boundary/definitions/extension-server.js',
    'extension-next/background.js',
    'server/src/server.js',
    'server/public/architecture.js',
    'host/host-agent.js',
    'docs/boundary-sdk.md',
    'CONSTITUTION.md',
    'package.json'
  ]);
});

test('Boundary architecture hook ignores no-op files and normalizes paths', () => {
  const record = {
    files: [
      { path: 'packages/boundary/index.js', noOp: true },
      { path: '\\packages\\boundary\\schemas.js', noOp: false },
      { path: '/extension-next/sidepanel.css', noOp: false }
    ]
  };

  assert.deepEqual(boundaryArchitectureChangedPaths(record), [
    'packages/boundary/schemas.js',
    'extension-next/sidepanel.css'
  ]);
});

test('manual rebuild invokes the generator as the single architecture gate', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-boundary-hook-'));
  const scriptDir = path.join(rootDir, 'packages/boundary/scripts');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptDir, 'generate-architecture.js'),
    "process.stdout.write('single-gate');\n",
    'utf8'
  );

  const result = await regenerateBoundaryArchitectureNow({ rootDir, reason: 'test' });

  assert.equal(result.ok, true);
  assert.equal(result.command, 'node packages/boundary/scripts/generate-architecture.js');
  assert.equal(result.run.stdout, 'single-gate');
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'lint'), false);
});
