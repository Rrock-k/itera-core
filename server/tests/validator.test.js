'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { ChangeValidator } = require('../src/validator');
const { stripWorkspaceRootPrefix } = require('../src/engine');

const validator = new ChangeValidator();

test('validateTextFile accepts ES module syntax in .js files', () => {
  const source = "import { EventBus } from './EventBus.js';\nexport class Game {\n  constructor() { this.bus = new EventBus(); }\n}\nexport default Game;\n";
  // Must not throw: with --experimental-vm-modules it parses as a module,
  // without the flag module-only token errors are accepted.
  validator.validateTextFile('js/Game.js', source);
});

test('validateTextFile still rejects broken JavaScript', () => {
  assert.throws(() => validator.validateTextFile('js/broken.js', 'const x = ;'), /JavaScript.*syntax error/);
  // A genuine syntax error inside a module-looking file must fail too when
  // the runtime can parse modules.
  if (typeof vm.SourceTextModule === 'function') {
    assert.throws(() => validator.validateTextFile('js/broken.js', 'export const x = ;'), /JavaScript module syntax error/);
  }
});

test('validateTextFile keeps .cjs strict script mode', () => {
  assert.throws(() => validator.validateTextFile('js/legacy.cjs', 'export const a = 1;'), /JavaScript syntax error/);
});

test('stripWorkspaceRootPrefix removes an echoed workspace root prefix', () => {
  const project = { workspaceRootRelative: 'workspaces/tamagochi' };
  assert.equal(stripWorkspaceRootPrefix(project, 'workspaces/tamagochi/js/EventBus.js'), 'js/EventBus.js');
  assert.equal(stripWorkspaceRootPrefix(project, 'js/EventBus.js'), 'js/EventBus.js');
  assert.equal(stripWorkspaceRootPrefix(project, 'workspaces/tamagochi-other/file.js'), 'workspaces/tamagochi-other/file.js');
  // Root workspaces (itera-core) use '.' and must never strip anything.
  assert.equal(stripWorkspaceRootPrefix({ workspaceRootRelative: '.' }, 'server/src/engine.js'), 'server/src/engine.js');
  assert.equal(stripWorkspaceRootPrefix({}, 'a/b.js'), 'a/b.js');
});
