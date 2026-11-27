'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRequestText } = require('../context-request-parser');

test('parses line-based context request blocks with implicit delivery defaults', () => {
  const request = parseRequestText([
    'ITERA_CONTEXT_REQUEST_V1',
    'id: 001-ctx-line',
    'project: itera',
    'paths:',
    '- server/package.json',
    '- server/src/server.js',
    'include:',
    '- extension_state',
    'maxChars: 120000',
    'END_ITERA_CONTEXT_REQUEST'
  ].join('\n'));

  assert.equal(request.id, '001-ctx-line');
  assert.equal(request.project, 'itera');
  assert.deepEqual(request.paths, ['server/package.json', 'server/src/server.js']);
  assert.deepEqual(request.include, ['extension_state']);
  assert.equal(request.maxChars, 120000);
  assert.equal(request.delivery, undefined);
  assert.equal(request.autoSubmit, undefined);
});

test('parses compact one-line ChatGPT-rendered requests with implicit delivery defaults', () => {
  const request = parseRequestText(
    'ITERA_CONTEXT_REQUEST_V1 id: 002-ctx-compact project: itera paths: - server/package.json - server/src/server.js maxChars: 80000 END_ITERA_CONTEXT_REQUEST'
  );

  assert.equal(request.id, '002-ctx-compact');
  assert.equal(request.project, 'itera');
  assert.deepEqual(request.paths, ['server/package.json', 'server/src/server.js']);
  assert.equal(request.maxChars, 80000);
  assert.equal(request.delivery, undefined);
  assert.equal(request.autoSubmit, undefined);
});

test('parses Google rendered context request with code header and comma include', () => {
  const request = parseRequestText([
    'ITERA_CONTEXT_REQUEST_V1 NNN-short-purpose',
    'text',
    'ITERA_CONTEXT_REQUEST_V1',
    'id: 126-get-initial-context',
    'project: itera',
    'include: file_tree, agent_instruction, environment',
    'END_ITERA_CONTEXT_REQUEST',
    'Use code with caution.'
  ].join('\n'));

  assert.equal(request.id, '126-get-initial-context');
  assert.equal(request.project, 'itera');
  assert.deepEqual(request.include, ['file_tree', 'agent_instruction', 'environment']);
});

test('parses fenced request blocks and files alias', () => {
  const request = parseRequestText([
    '```text',
    'ITERA_CONTEXT_REQUEST_V1',
    'id: 003-ctx-fenced',
    'files: extension/manifest.json, extension/background.js, extension/context-request.js',
    'fallback: text',
    'END_ITERA_CONTEXT_REQUEST',
    '```'
  ].join('\n'));

  assert.equal(request.id, '003-ctx-fenced');
  assert.equal(request.project, 'itera');
  assert.deepEqual(request.paths, ['extension/manifest.json', 'extension/background.js', 'extension/context-request.js']);
  assert.equal(request.fallback, 'text');
});

test('rejects context request ids without a numeric command prefix', () => {
  const request = parseRequestText([
    'ITERA_CONTEXT_REQUEST_V1',
    'id: ctx-no-number',
    'project: itera',
    'paths:',
    '- README.md',
    'END_ITERA_CONTEXT_REQUEST'
  ].join('\n'));

  assert.equal(request, null);
});
