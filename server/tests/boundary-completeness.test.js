'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { buildArchitectureModel, materializeBoundaries } = require('../../packages/boundary');
const boundaries = require('../../packages/boundary/definitions');
const {
  attachCompletenessStatus,
  scanArchitectureCompleteness
} = require('../../packages/boundary/completeness');

const rootDir = path.resolve(__dirname, '../..');

function completeModel() {
  const actualBoundaries = materializeBoundaries(boundaries, 'actual');
  const report = scanArchitectureCompleteness(actualBoundaries, { rootDir });
  return {
    report,
    model: attachCompletenessStatus(buildArchitectureModel(boundaries), report)
  };
}

test('all actual Boundary contracts pass factual completeness checks', () => {
  const { report } = completeModel();

  assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
  assert.equal(report.summary.completeBoundaries, report.summary.totalBoundaries);
  assert.equal(report.summary.violations, 0);

  const extensionServer = report.boundaries.find((item) => item.id === 'extension-server');
  const extensionMessages = report.boundaries.find((item) => item.id === 'sidepanel-background');

  assert.deepEqual(extensionServer.routes, { expected: 39, actual: 39 });
  assert.deepEqual(extensionServer.localState, { expected: 5, actual: 5 });
  assert.ok(extensionMessages.messages.expected > 0);
  assert.equal(extensionMessages.messages.actual, extensionMessages.messages.expected);
});

test('generated architecture model carries completeness status for every actual boundary', () => {
  const { report, model } = completeModel();

  assert.deepEqual(model.completeness, report);
  assert.equal(model.edges.length, report.summary.totalBoundaries);
  assert.equal(model.contracts.length, report.summary.totalBoundaries);
  assert.ok(model.edges.every((item) => item.coverage?.status === 'complete'));
  assert.ok(model.contracts.every((item) => item.coverage?.status === 'complete'));
  assert.equal('implementation' in model, false);

  const extensionServer = model.contracts.find((item) => item.id === 'extension-server');
  assert.deepEqual(extensionServer.coverage.routes, { expected: 39, actual: 39 });
  assert.deepEqual(extensionServer.coverage.localState, { expected: 5, actual: 5 });
});
