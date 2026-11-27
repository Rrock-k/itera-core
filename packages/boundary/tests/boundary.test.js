'use strict';

const assert = require('node:assert/strict');
const { buildArchitectureModel, defineBoundary, materializeBoundaries } = require('../index');
const boundaries = require('../definitions');

assert.ok(Array.isArray(boundaries), 'definitions should export an array');
assert.ok(boundaries.length >= 10, 'runtime architecture boundaries should be present');

const extensionServer = boundaries.find((boundary) => boundary.id === 'extension-server');
assert.ok(extensionServer, 'extension-server boundary should exist');

[
  'pairWithCode',
  'pairAuto',
  'bindSessionToWorkspaceExplicitly',
  'ingestRawCommand',
  'sendUserMessage',
  'taskRecords',
  'mutateTasks',
  'claimWebContainerRuntime',
  'reportWebContainerRuntime',
  'pendingDeliveries',
  'claimDelivery',
  'updateDelivery',
  'deliverPendingBatch',
  'connectActivityStream'
].forEach((methodName) => {
  assert.ok(extensionServer.methods[methodName], `missing method: ${methodName}`);
});

[
  'activity.snapshot',
  'activity.updated'
].forEach((eventName) => {
  assert.ok(extensionServer.events[eventName], `missing event: ${eventName}`);
});

const model = buildArchitectureModel(boundaries);
assert.equal(model.schema, 'itera.architecture.v1');

const actualNodeIds = new Set(model.nodes.map((node) => node.id));
const plannedNodeIds = new Set(model.views.planned.nodes.map((node) => node.id));
const actualEdgeIds = new Set(model.edges.map((edge) => edge.id));
const plannedEdgeIds = new Set(model.views.planned.edges.map((edge) => edge.id));

assert.ok(actualNodeIds.has('extension-sidepanel'));
assert.ok(actualNodeIds.has('extension-background'));
assert.ok(actualNodeIds.has('extension-content'));
assert.equal(actualNodeIds.has('extension-frontend'), false);
assert.ok(actualNodeIds.has('server-gate'));
assert.ok(actualNodeIds.has('runtime-orchestrator'));

assert.ok(actualNodeIds.has('webcontainer-host'));
assert.ok(actualNodeIds.has('webcontainer-offscreen'));
assert.ok(actualNodeIds.has('webcontainer-driver'));
assert.ok(plannedNodeIds.has('webcontainer-host'));
assert.ok(plannedNodeIds.has('webcontainer-offscreen'));
assert.ok(plannedNodeIds.has('webcontainer-driver'));

assert.ok(actualEdgeIds.has('extension-server'));
assert.ok(actualEdgeIds.has('sidepanel-background'));
assert.ok(actualEdgeIds.has('content-background'));
assert.ok(actualEdgeIds.has('orchestrator-container'));
assert.ok(actualEdgeIds.has('orchestrator-webcontainer'));
assert.equal(actualEdgeIds.has('runtime-http-bridge'), false);
assert.ok(actualEdgeIds.has('background-webcontainer-offscreen'));
assert.ok(actualEdgeIds.has('offscreen-webcontainer-host'));
assert.equal(actualEdgeIds.has('orchestrator-webdriver'), false);
assert.equal(actualEdgeIds.has('webdriver-bridge'), false);
assert.equal(actualEdgeIds.has('bridge-webcontainer'), false);
assert.equal(actualEdgeIds.has('extension-bridge'), false);
assert.ok(plannedEdgeIds.has('orchestrator-container'));
assert.ok(plannedEdgeIds.has('orchestrator-webcontainer'));
assert.equal(plannedEdgeIds.has('runtime-http-bridge'), false);
assert.ok(plannedEdgeIds.has('background-webcontainer-offscreen'));
assert.ok(plannedEdgeIds.has('offscreen-webcontainer-host'));

assert.ok(model.contracts.some((contract) => contract.id === 'extension-server'));
assert.ok(model.contracts.some((contract) => contract.id === 'sidepanel-background'));
assert.ok(model.contracts.some((contract) => contract.id === 'content-background'));
assert.ok(model.contracts.some((contract) => contract.id === 'server-orchestrator'));
assert.equal(model.contracts.some((contract) => contract.id === 'runtime-http-bridge'), false);
assert.ok(model.views?.planned, 'planned view should be embedded in the same model');
assert.ok(model.views?.diff, 'structural diff should be embedded in the same model');
assert.equal(model.views.planned.edges.length, model.edges.length);
assert.equal(model.views.diff.summary.added, 0);
assert.equal(model.views.diff.summary.removed, 0);
assert.equal(model.views.diff.summary.changed, 0);
assert.ok(model.views.diff.summary.unchanged > 0);

const extensionServerEdge = model.edges.find((edge) => edge.id === 'extension-server');
const groupByTitle = new Map(extensionServerEdge.groups.map((group) => [group.title, group]));

assert.ok(groupByTitle.get('Auth')?.subgroups.some((group) => group.title === 'Pairing'), 'Pairing subgroup should exist');
assert.ok(groupByTitle.get('Commands')?.subgroups.some((group) => group.title === 'V2 ingest and execute'), 'V2 command subgroup should exist');
assert.ok(groupByTitle.get('Tasks')?.subgroups.some((group) => group.title === 'Read'), 'Task read subgroup should exist');
assert.ok(groupByTitle.get('Tasks')?.subgroups.some((group) => group.title === 'Atomic mutation'), 'Task mutation subgroup should exist');
assert.ok(groupByTitle.get('Runtime')?.subgroups.some((group) => group.title === 'WebContainer claim/report'), 'WebContainer runtime subgroup should exist');
assert.ok(groupByTitle.get('Delivery')?.subgroups.some((group) => group.title === 'Lease'), 'Delivery lease subgroup should exist');
assert.ok(groupByTitle.get('Delivery')?.subgroups.some((group) => group.title === 'Lifecycle'), 'Delivery lifecycle subgroup should exist');
assert.ok(groupByTitle.get('Activity')?.subgroups.some((group) => group.title === 'WebSocket stream'), 'Activity WebSocket subgroup should exist');

const plannedExample = defineBoundary({
  id: 'planned-example',
  title: 'Actual boundary',
  from: {
    id: 'planned-a',
    label: 'Component A'
  },
  to: {
    id: 'planned-b',
    label: 'Component B',
    planned: {
      label: 'Component B2'
    }
  },
  transports: ['http'],
  planned: {
    title: 'Planned boundary',
    transports: ['websocket']
  },
  methods: {
    keep: {
      description: 'Exists in both views.'
    },
    future: {
      planned: true,
      description: 'Exists only in Planned.'
    },
    remove: {
      planned: false,
      description: 'Exists only in Actual.'
    },
    change: {
      description: 'Actual description.',
      planned: {
        description: 'Planned description.'
      }
    }
  }
});

const futureBoundary = defineBoundary({
  id: 'future-boundary',
  planned: true,
  from: { id: 'future-a', label: 'Future A' },
  to: { id: 'future-b', label: 'Future B' }
});

const plannedModel = buildArchitectureModel([plannedExample, futureBoundary]);
const actualContract = plannedModel.contracts.find((contract) => contract.id === 'planned-example');
const targetContract = plannedModel.views.planned.contracts.find((contract) => contract.id === 'planned-example');

assert.deepEqual(actualContract.methods.map((method) => method.name), ['keep', 'remove', 'change']);
assert.deepEqual(targetContract.methods.map((method) => method.name), ['keep', 'future', 'change']);
assert.equal(actualContract.methods.find((method) => method.name === 'change').description, 'Actual description.');
assert.equal(targetContract.methods.find((method) => method.name === 'change').description, 'Planned description.');
assert.deepEqual(plannedModel.edges.find((edge) => edge.id === 'planned-example').transports, ['http']);
assert.deepEqual(plannedModel.views.planned.edges.find((edge) => edge.id === 'planned-example').transports, ['websocket']);
assert.equal(plannedModel.nodes.find((node) => node.id === 'planned-b').label, 'Component B');
assert.equal(plannedModel.views.planned.nodes.find((node) => node.id === 'planned-b').label, 'Component B2');
assert.equal(plannedModel.edges.some((edge) => edge.id === 'future-boundary'), false);
assert.equal(plannedModel.views.planned.edges.some((edge) => edge.id === 'future-boundary'), true);
assert.equal(plannedModel.views.diff.edges.find((entry) => entry.id === 'planned-example').status, 'changed');
assert.equal(plannedModel.views.diff.edges.find((entry) => entry.id === 'future-boundary').status, 'added');
assert.equal(plannedModel.views.diff.nodes.find((entry) => entry.id === 'planned-b').status, 'changed');
assert.equal(materializeBoundaries([plannedExample, futureBoundary], 'actual').length, 1);
assert.equal(materializeBoundaries([plannedExample, futureBoundary], 'planned').length, 2);

console.log('boundary model ok');
