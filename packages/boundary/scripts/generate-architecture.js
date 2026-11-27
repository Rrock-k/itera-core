'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildArchitectureModel, materializeBoundaries } = require('../index');
const {
  attachCompletenessStatus,
  printCompletenessReport,
  scanArchitectureCompleteness
} = require('../completeness');
const boundaries = require('../definitions');

const rootDir = path.resolve(__dirname, '../../..');
const transportReportPath = path.resolve(rootDir, '.itera/boundary-transport-report.json');

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function refreshTransportScan() {
  const script = 'packages/boundary/scripts/lint-boundaries.js';
  const result = spawnSync(process.execPath, [script, '--strict'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });

  return {
    ok: result.status === 0,
    command: `node ${script} --strict`,
    status: result.status,
    signal: result.signal || null,
    stdout: String(result.stdout || '').slice(-4000),
    stderr: String(result.stderr || '').slice(-4000)
  };
}

function transportScanSummary(refresh) {
  const report = readJsonFile(transportReportPath);
  const base = {
    ok: false,
    strict: true,
    reportPath: '.itera/boundary-transport-report.json',
    refresh,
    summary: {
      totalFindings: 0,
      allowedFindings: 0,
      violations: 0,
      byRule: {},
      violationsByRule: {},
      violationsByPath: {}
    }
  };

  if (!report || typeof report !== 'object') return base;

  const summary = report.summary && typeof report.summary === 'object' ? report.summary : {};
  return {
    ...base,
    ok: report.ok === true,
    strict: report.strict === true,
    summary: {
      totalFindings: Number(summary.totalFindings || 0),
      allowedFindings: Number(summary.allowedFindings || 0),
      violations: Number(summary.violations || 0),
      byRule: summary.byRule || {},
      violationsByRule: summary.violationsByRule || {},
      violationsByPath: summary.violationsByPath || {}
    }
  };
}

function writeIfChanged(outputPath, content) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const previous = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null;
  if (previous === content) return false;
  fs.writeFileSync(outputPath, content, 'utf8');
  return true;
}

function writeModel(outputPath, model) {
  return writeIfChanged(outputPath, JSON.stringify(model, null, 2) + '\n');
}

function withoutGeneratedAt(model = {}) {
  const { generatedAt, ...rest } = model || {};
  return rest;
}

function sameModelAsideFromGeneratedAt(left, right) {
  return JSON.stringify(withoutGeneratedAt(left)) === JSON.stringify(withoutGeneratedAt(right));
}

function attachGeneratedAt(rawModel) {
  const previous = readJsonFile(path.resolve(rootDir, '.itera/architecture.json'));
  const previousGeneratedAt = typeof previous?.generatedAt === 'string' && previous.generatedAt.trim()
    ? previous.generatedAt
    : null;
  const generatedAt = previousGeneratedAt && sameModelAsideFromGeneratedAt(previous, rawModel)
    ? previousGeneratedAt
    : new Date().toISOString();
  const { schema, source, ...rest } = rawModel;
  return { schema, source, generatedAt, ...rest };
}

const scanRefresh = refreshTransportScan();
if (!scanRefresh.ok) {
  process.stderr.write(scanRefresh.stdout || '');
  process.stderr.write(scanRefresh.stderr || '');
  process.exit(scanRefresh.status || 1);
}

const actualBoundaries = materializeBoundaries(boundaries, 'actual');
const completeness = scanArchitectureCompleteness(actualBoundaries, { rootDir });
printCompletenessReport(completeness);
if (!completeness.ok) process.exit(1);

const architectureModel = attachCompletenessStatus(
  buildArchitectureModel(boundaries),
  completeness
);

const model = attachGeneratedAt({
  ...architectureModel,
  transportScan: transportScanSummary(scanRefresh)
});

const explicitOutput = process.argv[2] ? path.resolve(process.cwd(), process.argv[2]) : null;
const outputs = explicitOutput
  ? [explicitOutput]
  : [path.resolve(rootDir, '.itera/architecture.json')];

outputs.forEach((outputPath) => {
  const changed = writeModel(outputPath, model);
  const relative = path.relative(process.cwd(), outputPath);
  const planned = model.views?.planned || { nodes: [], edges: [], contracts: [] };
  const changedItems = Number(model.views?.diff?.summary?.changed || 0) +
    Number(model.views?.diff?.summary?.added || 0) +
    Number(model.views?.diff?.summary?.removed || 0);
  console.log(
    `${changed ? 'Wrote' : 'Unchanged'} ${relative} with ` +
    `${model.nodes.length} actual nodes, ${planned.nodes.length} planned nodes, ` +
    `${model.edges.length} actual boundaries, and ${changedItems} planned changes.`
  );
});
