'use strict';

const { defineBoundary } = require('../index');

function members(group, routes, direction) {
  return Object.fromEntries(routes.map((route) => [route, {
    group,
    direction,
    label: route,
    description: route
  }]));
}

const operatorUi = {
  id: 'operator-ui',
  label: 'Gate operator UI',
  kind: 'browser/operator UI',
  description: 'Server-owned Architecture, Prompt Map, Tasks and Telegram Tasks interfaces.',
  does: ['renders Gate-owned state', 'submits operator intents to Gate'],
  not: ['does not own product state', 'does not call storage directly']
};

const hostAgent = {
  id: 'host-agent',
  label: 'Host agent',
  kind: 'host process adapter',
  description: 'Stateless executor for the single Gate-owned runner.ensure command.',
  does: ['claims Gate host commands', 'ensures the exact workspace runner service', 'reports completion to Gate'],
  not: ['does not own product state', 'does not launch browsers', 'does not accept arbitrary commands']
};

const gate = {
  id: 'server-gate',
  label: 'Server / Gate',
  kind: 'backend/source of truth',
  description: 'Single source of truth for Itera product state.'
};

const OPERATOR_ROUTES = [
  '/api/boundary/architecture',
  '/api/operator/folders',
  '/api/operator/tasks',
  '/api/operator/telegram-project-access',
  '/api/operator/workspaces',
  '/api/prompt-bodies',
  '/api/prompt-deliveries',
  '/api/operator/threads',
  '/api/prompt-map',
  '/api/telegram/tasks'
];

const HOST_COMMAND_ROUTES = [
  '/api/host/commands/claim',
  '/api/host/commands/report'
];

module.exports = [
  defineBoundary({
    id: 'operator-ui-server',
    title: 'Gate operator UI ↔ Server / Gate',
    from: operatorUi,
    to: gate,
    transports: ['http', 'boundary-transport'],
    evidence: [
      'server/public/boundary-transport.js',
      'server/public/architecture.js',
      'server/public/prompt-map.js',
      'server/public/tasks.js',
      'server/src/server.js'
    ],
    coverage: {
      routeSources: [
        'server/public/architecture.js',
        'server/public/prompt-map.js',
        'server/public/tasks.js'
      ],
      routeOwnerSources: ['server/src/server.js']
    },
    methods: members('Operator UI → Gate', OPERATOR_ROUTES, 'operator->server')
  }),

  defineBoundary({
    id: 'host-agent-gate',
    title: 'Host agent ↔ Server / Gate',
    from: hostAgent,
    to: gate,
    transports: ['http'],
    evidence: [
      'host/host-agent.js',
      'server/src/server.js',
      'server/src/host-command-broker.js'
    ],
    coverage: {
      routeSources: ['host/host-agent.js'],
      routeOwnerSources: ['server/src/server.js']
    },
    methods: members('Host agent → Gate', HOST_COMMAND_ROUTES, 'host->server')
  })
];
