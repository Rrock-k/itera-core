'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '../..');

const GENERATED_ARCHITECTURE_PATHS = [
  '.itera/architecture.json'
];

const BOUNDARY_ARCHITECTURE_RELEVANT_PREFIXES = [
  // Generator owns strict transport, factual completeness, and the generated model.
  'extension-next/',
  'server/src/',
  'server/public/',
  'host/',
  'packages/',
  'docs/boundary-sdk.md',
  'CONSTITUTION.md',
  'package.json'
];

function normalizeProjectPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
}

function changedPathsForRecord(record = {}) {
  const seen = new Set();
  const result = [];

  for (const file of record.files || []) {
    const filePath = normalizeProjectPath(file?.path);
    if (!filePath || seen.has(filePath) || file.noOp === true) continue;
    seen.add(filePath);
    result.push(filePath);
  }

  return result;
}

function isGeneratedArchitecturePath(filePath) {
  const normalized = normalizeProjectPath(filePath);
  return GENERATED_ARCHITECTURE_PATHS.includes(normalized);
}

function isBoundaryArchitectureRelevantPath(filePath) {
  const normalized = normalizeProjectPath(filePath);
  if (!normalized || isGeneratedArchitecturePath(normalized)) return false;
  return BOUNDARY_ARCHITECTURE_RELEVANT_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(prefix));
}

function boundaryArchitectureChangedPaths(record = {}) {
  return changedPathsForRecord(record).filter(isBoundaryArchitectureRelevantPath);
}

function shouldRegenerateBoundaryArchitecture(record = {}) {
  return boundaryArchitectureChangedPaths(record).length > 0;
}

async function fileSummary(rootDir, relativePath) {
  const absolutePath = path.resolve(rootDir, relativePath);
  try {
    const stat = await fs.stat(absolutePath);
    return {
      path: relativePath,
      exists: stat.isFile(),
      bytes: stat.isFile() ? stat.size : 0
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { path: relativePath, exists: false, bytes: 0 };
    throw error;
  }
}

function runNodeScript(scriptRelativePath, { cwd = ROOT_DIR, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptRelativePath], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      resolve({
        ok: false,
        code: null,
        signal: 'SIGTERM',
        timedOut: true,
        stdout: stdout.slice(-4000),
        stderr: stderr.slice(-4000)
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        code: null,
        signal: null,
        error: error.message,
        stdout: stdout.slice(-4000),
        stderr: stderr.slice(-4000)
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        signal,
        stdout: stdout.slice(-4000),
        stderr: stderr.slice(-4000)
      });
    });
  });
}

async function commitGeneratedArchitectureFiles({ record, runtime, rootDir = ROOT_DIR } = {}) {
  if (!runtime?.git || typeof runtime.git.commit !== 'function') {
    return {
      ok: true,
      skipped: true,
      reason: 'git-port-unavailable'
    };
  }

  const existingFiles = [];
  for (const relativePath of GENERATED_ARCHITECTURE_PATHS) {
    const summary = await fileSummary(rootDir, relativePath);
    if (summary.exists) existingFiles.push(relativePath);
  }

  if (!existingFiles.length) {
    return {
      ok: true,
      skipped: true,
      reason: 'no-generated-architecture-files'
    };
  }

  const message = [
    `itera(boundary): regenerate architecture model`,
    '',
    `After change: ${record?.id || 'unknown'}`,
    `Payload: ${record?.payloadId || 'unknown'}`,
    `Project: ${record?.projectId || 'unknown'}`
  ].join('\n');

  try {
    const result = await runtime.git.commit(existingFiles, message);
    if (result?.reason) return { ...result, skipped: true };
    return { ...result, skipped: false };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: 'git-commit-exception',
      error: error.message
    };
  }
}

async function regenerateBoundaryArchitectureForRecord(record = {}, { runtime = null, rootDir = ROOT_DIR } = {}) {
  const matchedFiles = boundaryArchitectureChangedPaths(record);

  if (!matchedFiles.length) {
    return {
      ok: true,
      skipped: true,
      reason: 'no-boundary-architecture-relevant-files'
    };
  }

  const scriptRelativePath = 'packages/boundary/scripts/generate-architecture.js';
  const scriptPath = path.resolve(rootDir, scriptRelativePath);

  try {
    await fs.access(scriptPath);
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: 'generator-script-missing',
      error: error.message,
      matchedFiles
    };
  }

  const run = await runNodeScript(scriptRelativePath, { cwd: rootDir });

  const generatedFiles = [];
  for (const relativePath of GENERATED_ARCHITECTURE_PATHS) {
    generatedFiles.push(await fileSummary(rootDir, relativePath));
  }

  const git = run.ok
    ? await commitGeneratedArchitectureFiles({ record, runtime, rootDir })
    : {
      ok: false,
      skipped: true,
      reason: 'generator-failed'
    };

  return {
    ok: run.ok,
    skipped: false,
    reason: 'boundary-architecture-relevant-files-changed',
    matchedFiles,
    command: `node ${scriptRelativePath}`,
    generatedFiles,
    run,
    git,
    generatedAt: new Date().toISOString()
  };
}

async function regenerateBoundaryArchitectureNow({ reason = 'manual', rootDir = ROOT_DIR } = {}) {
  const scriptRelativePath = 'packages/boundary/scripts/generate-architecture.js';
  const scriptPath = path.resolve(rootDir, scriptRelativePath);

  try {
    await fs.access(scriptPath);
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: 'generator-script-missing',
      error: error.message
    };
  }

  const run = await runNodeScript(scriptRelativePath, { cwd: rootDir });

  const generatedFiles = [];
  for (const relativePath of GENERATED_ARCHITECTURE_PATHS) {
    generatedFiles.push(await fileSummary(rootDir, relativePath));
  }

  return {
    ok: run.ok,
    skipped: false,
    reason,
    command: `node ${scriptRelativePath}`,
    generatedFiles,
    run,
    generatedAt: new Date().toISOString()
  };
}

module.exports = {
  GENERATED_ARCHITECTURE_PATHS,
  BOUNDARY_ARCHITECTURE_RELEVANT_PREFIXES,
  boundaryArchitectureChangedPaths,
  regenerateBoundaryArchitectureForRecord,
  regenerateBoundaryArchitectureNow,
  shouldRegenerateBoundaryArchitecture
};