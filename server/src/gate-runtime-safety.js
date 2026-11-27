'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChangeValidator } = require('./validator');
const { HttpError } = require('./util');

const GATE_RUNTIME_WORKSPACE_ID = 'itera-core';
const DEFAULT_GATE_RUNTIME_ROOT = path.join(__dirname, '..', '..');
const CRITICAL_ROOTS = Object.freeze(['server/src', 'packages']);
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);
const DEFAULT_VALIDATOR = new ChangeValidator();

function normalizedPath(value = '') {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function gateRuntimeCriticalPath(relativePath = '') {
  const candidate = normalizedPath(relativePath);
  return candidate.endsWith('.js') && (
    candidate.startsWith('server/src/') ||
    candidate.startsWith('packages/')
  );
}

function collectJavascriptFiles(rootDir, relativeRoot) {
  const absoluteRoot = path.resolve(rootDir, relativeRoot);
  if (!fs.existsSync(absoluteRoot)) return [];

  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        files.push(normalizedPath(path.relative(rootDir, absolutePath)));
      }
    }
  };

  visit(absoluteRoot);
  return files;
}

function gateRuntimeCriticalFiles(rootDir = DEFAULT_GATE_RUNTIME_ROOT) {
  return [...new Set(
    CRITICAL_ROOTS.flatMap((relativeRoot) => collectJavascriptFiles(rootDir, relativeRoot))
  )].sort();
}

function gateRuntimeValidator(runtime = {}) {
  return runtime.validator && typeof runtime.validator.validateTextFile === 'function'
    ? runtime.validator
    : DEFAULT_VALIDATOR;
}

function validateGateRuntimePaths(runtime = {}, relativePaths = [], options = {}) {
  const rootDir = path.resolve(options.rootDir || runtime.gateRuntimeRoot || DEFAULT_GATE_RUNTIME_ROOT);
  const validator = gateRuntimeValidator(runtime);
  const paths = [...new Set((Array.isArray(relativePaths) ? relativePaths : [])
    .map(normalizedPath)
    .filter(gateRuntimeCriticalPath))].sort();

  for (const relativePath of paths) {
    const absolutePath = path.join(rootDir, relativePath);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) continue;
    const content = fs.readFileSync(absolutePath, 'utf8');
    try {
      validator.validateTextFile(relativePath, content);
    } catch (error) {
      throw new HttpError(
        422,
        `Gate runtime syntax validation failed: ${error.message || error}`,
        { workspaceId: GATE_RUNTIME_WORKSPACE_ID, path: relativePath },
        'GATE_RUNTIME_SYNTAX_INVALID'
      );
    }
  }

  return { ok: true, workspaceId: GATE_RUNTIME_WORKSPACE_ID, paths };
}

function validateGateRuntimeTree(runtime = {}, options = {}) {
  const rootDir = path.resolve(options.rootDir || runtime.gateRuntimeRoot || DEFAULT_GATE_RUNTIME_ROOT);
  return validateGateRuntimePaths(runtime, gateRuntimeCriticalFiles(rootDir), { rootDir });
}

function validateGateRuntimeChange(runtime = {}, workspaceId, changedPaths = []) {
  const criticalPaths = (Array.isArray(changedPaths) ? changedPaths : [])
    .map(normalizedPath)
    .filter(gateRuntimeCriticalPath);

  if (String(workspaceId || '').trim() !== GATE_RUNTIME_WORKSPACE_ID) {
    return { ok: true, skipped: true, reason: 'different-workspace', criticalPaths: [] };
  }
  if (!criticalPaths.length) {
    return { ok: true, skipped: true, reason: 'no-critical-javascript-change', criticalPaths: [] };
  }

  return { ...validateGateRuntimePaths(runtime, criticalPaths), criticalPaths };
}

module.exports = {
  GATE_RUNTIME_WORKSPACE_ID,
  gateRuntimeCriticalFiles,
  gateRuntimeCriticalPath,
  validateGateRuntimeChange,
  validateGateRuntimePaths,
  validateGateRuntimeTree
};
