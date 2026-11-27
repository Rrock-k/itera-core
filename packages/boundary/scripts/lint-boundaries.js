'use strict';

const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '../../..');
const strict = process.argv.includes('--strict');

const scanRoots = [
  'extension-next',
  'server/src',
  'server/public',
  'host',
  'packages'
];

const ignoredDirs = new Set([
  '.git',
  '.itera',
  'node_modules',
  'vendor',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.data',
  'data',
  'workspaces'
]);

const allowedPathPrefixes = [
  'packages/boundary/scripts/',
  'packages/boundary/tests/',
  'packages/boundary/transports/'
];

const allowedExactPaths = new Set([
  'extension-next/boundary-transport.js',
  'server/src/boundary-transport.js',
  'server/public/boundary-transport.js',
  'host/host-agent.js',
  'packages/boundary/index.js',
  'packages/boundary/schemas.js',
  'packages/boundary/definitions/index.js',
  'packages/boundary/definitions/extension-server.js',
  'packages/boundary/definitions/runtime-boundaries.js'
]);

const fileExtensions = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx'
]);

const transportRules = [
  {
    id: 'raw-fetch',
    label: 'raw fetch()',
    pattern: /\bfetch\s*\(/g,
    targetBoundary: 'http'
  },
  {
    id: 'raw-websocket',
    label: 'raw WebSocket()',
    pattern: /\bnew\s+WebSocket\s*\(/g,
    targetBoundary: 'websocket'
  },
  {
    id: 'chrome-runtime-send-message',
    label: 'chrome.runtime.sendMessage()',
    pattern: /\bchrome\.runtime\.sendMessage\s*\(/g,
    targetBoundary: 'chrome-runtime'
  },
  {
    id: 'chrome-tabs-send-message',
    label: 'chrome.tabs.sendMessage()',
    pattern: /\bchrome\.tabs\.sendMessage\s*\(/g,
    targetBoundary: 'chrome-tabs'
  },
  {
    id: 'chrome-scripting-execute-script',
    label: 'chrome.scripting.executeScript()',
    pattern: /\bchrome\.scripting\.executeScript\s*\(/g,
    targetBoundary: 'chrome-scripting'
  },
  {
    id: 'raw-post-message',
    label: 'postMessage()',
    pattern: /(?:\bwindow\s*\.\s*)?\bpostMessage\s*\(/g,
    targetBoundary: 'post-message'
  }
];

function toProjectPath(absolutePath) {
  return path.relative(rootDir, absolutePath).split(path.sep).join('/');
}

function pathAllowed(projectPath) {
  if (allowedExactPaths.has(projectPath)) return true;
  return allowedPathPrefixes.some((prefix) => projectPath.startsWith(prefix));
}

function shouldSkipDir(name) {
  return ignoredDirs.has(name);
}

function sourceFilesIn(dir) {
  const absoluteDir = path.resolve(rootDir, dir);
  if (!fs.existsSync(absoluteDir)) return [];

  const result = [];

  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!shouldSkipDir(entry.name)) walk(path.join(current, entry.name));
        continue;
      }

      if (!entry.isFile()) continue;

      const absolutePath = path.join(current, entry.name);
      const ext = path.extname(entry.name);
      if (fileExtensions.has(ext)) result.push(absolutePath);
    }
  }

  walk(absoluteDir);
  return result;
}

function lineAndColumn(text, offset) {
  const before = text.slice(0, offset);
  const lines = before.split(/\r?\n/);
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1
  };
}

function previousLines(lines, line, count = 12) {
  const start = Math.max(0, Number(line || 1) - count - 1);
  const end = Math.max(0, Number(line || 1) - 1);
  return lines.slice(start, end).join('\n');
}

function rawFetchAllowedByContext(lineText, context = {}) {
  const projectPath = String(context.projectPath || '');

  if (projectPath.includes('/test/') || projectPath.includes('/tests/') || /\.test\.[cm]?js$/.test(projectPath)) return true;

  if (projectPath === 'server/src/compose-runners.js' && lineText.includes('CMD-SHELL') && lineText.includes('/api/runner/health')) return true;

  const before = previousLines(context.lines || [], context.line, 16);

  if (/\basync\s+function\s+fetchWithTimeout\s*\(/.test(before)) return true;
  if (/\basync\s+function\s+downloadZip\s*\(/.test(before)) return true;

  return false;
}

function findingAllowedBySnippet(rule, lineText, context = {}) {
  if (rule.id === 'raw-fetch') return rawFetchAllowedByContext(lineText, context);
  if (rule.id !== 'raw-post-message') return false;

  return (
    /\b[A-Za-z0-9_$]*Transport[A-Za-z0-9_$]*\s*\([^)]*\)\.postMessage\s*\(/.test(lineText) ||
    /\b[A-Za-z0-9_$]*PostMessageTransport[A-Za-z0-9_$]*\.postMessage\s*\(/.test(lineText)
  );
}

function scanFile(absolutePath) {
  const projectPath = toProjectPath(absolutePath);
  const text = fs.readFileSync(absolutePath, 'utf8');
  const pathIsAllowed = pathAllowed(projectPath);
  const findings = [];
  const lines = text.split(/\r?\n/);

  for (const rule of transportRules) {
    rule.pattern.lastIndex = 0;

    let match;
    while ((match = rule.pattern.exec(text))) {
      const position = lineAndColumn(text, match.index);
      const lineText = lines[position.line - 1] || '';
      const snippet = lineText.trim().slice(0, 240);

      findings.push({
        ruleId: rule.id,
        label: rule.label,
        targetBoundary: rule.targetBoundary,
        path: projectPath,
        line: position.line,
        column: position.column,
        allowed: pathIsAllowed || findingAllowedBySnippet(rule, lineText, { projectPath, lines, line: position.line }),
        snippet
      });
    }
  }

  return findings;
}

function collectFindings() {
  return scanRoots
    .flatMap(sourceFilesIn)
    .flatMap(scanFile)
    .sort((left, right) =>
      left.path.localeCompare(right.path) ||
      left.line - right.line ||
      left.ruleId.localeCompare(right.ruleId)
    );
}

function groupCounts(items, key) {
  const counts = new Map();
  for (const item of items) {
    const value = String(item[key] || 'unknown');
    counts.set(value, Number(counts.get(value) || 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function buildReport(findings) {
  const violations = findings.filter((finding) => !finding.allowed);
  return {
    ok: violations.length === 0,
    strict,
    generatedAt: new Date().toISOString(),
    summary: {
      totalFindings: findings.length,
      allowedFindings: findings.length - violations.length,
      violations: violations.length,
      byRule: groupCounts(findings, 'ruleId'),
      violationsByRule: groupCounts(violations, 'ruleId'),
      violationsByPath: groupCounts(violations, 'path')
    },
    allowedPathPrefixes,
    allowedExactPaths: [...allowedExactPaths],
    findings,
    violations
  };
}

function writeReport(report) {
  const outputPath = path.resolve(rootDir, '.itera/boundary-transport-report.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return outputPath;
}

function printReport(report, outputPath) {
  const summary = report.summary;
  console.log('Boundary transport scan');
  console.log(`- findings: ${summary.totalFindings}`);
  console.log(`- allowed: ${summary.allowedFindings}`);
  console.log(`- violations: ${summary.violations}`);
  console.log(`- report: ${toProjectPath(outputPath)}`);

  const top = Object.entries(summary.violationsByPath).slice(0, 12);
  if (top.length) {
    console.log('');
    console.log('Top violation paths:');
    top.forEach(([file, count]) => console.log(`- ${file}: ${count}`));
  }

  if (!report.ok && !strict) {
    console.log('');
    console.log('Report-only mode: current raw transport debt is visible but does not fail.');
    console.log('Use pnpm boundary:lint:strict to fail on violations.');
  }
}

const findings = collectFindings();
const report = buildReport(findings);
const outputPath = writeReport(report);
printReport(report, outputPath);

if (strict && !report.ok) {
  process.exitCode = 1;
}
