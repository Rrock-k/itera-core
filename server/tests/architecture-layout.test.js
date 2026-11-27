'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const model = require('../../.itera/architecture.json');
const { auditLayout, layoutGraph } = require('../public/architecture-layout');

test('current Architecture graph has distinct nodes and routes around unrelated components', () => {
  const actual = model.views?.actual || model;
  const layout = layoutGraph(actual.nodes, actual.edges);
  const audit = auditLayout(layout);

  assert.equal(layout.nodes.size, actual.nodes.length);
  assert.equal(layout.edges.size, actual.edges.length);
  assert.deepEqual(audit.nodeOverlaps, []);
  assert.deepEqual(audit.duplicatePaths, []);
  assert.deepEqual(audit.edgeNodeCollisions, []);
});

test('long boundaries receive independent routing slots in intermediate layers', () => {
  const layout = layoutGraph(
    [
      { id: 'left-a', label: 'Left A' },
      { id: 'left-b', label: 'Left B' },
      { id: 'middle', label: 'Middle' },
      { id: 'right', label: 'Right' }
    ],
    [
      { id: 'a-middle', from: 'left-a', to: 'middle' },
      { id: 'middle-right', from: 'middle', to: 'right' },
      { id: 'a-right', from: 'left-a', to: 'right' },
      { id: 'b-right', from: 'left-b', to: 'right' }
    ]
  );
  const audit = auditLayout(layout);

  assert.notEqual(layout.edges.get('a-right').path, layout.edges.get('b-right').path);
  assert.deepEqual(audit.nodeOverlaps, []);
  assert.deepEqual(audit.duplicatePaths, []);
  assert.deepEqual(audit.edgeNodeCollisions, []);
});
