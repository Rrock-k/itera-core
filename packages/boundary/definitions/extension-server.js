'use strict';

const { defineBoundary } = require('../index');
const { z } = require('../schemas');

const Session = z.object({
  providerId: z.string(),
  sessionKey: z.string(),
  title: z.string().optional(),
  url: z.string().optional()
});

const Ok = z.object({
  ok: z.boolean()
});

const RecordItem = z.record(z.unknown());
const DeliveryItem = z.record(z.unknown());
const ActivityItem = z.record(z.unknown());

module.exports = defineBoundary({
  id: 'extension-server',
  title: 'Extension background ↔ Server / Gate',
  from: {
    id: 'extension-background',
    label: 'Extension background',
    kind: 'browser controller / service worker',
    description: 'The extension-next controller that coordinates provider tabs, Gate requests, Activity streaming, automation, and report delivery.',
    does: [
      'Owns the extension automation loop and active-controller lease.',
      'Calls Gate through the shared browser boundary transport adapter.',
      'Connects the server-owned Activity WebSocket.',
      'Coordinates content-script scanning and provider delivery.',
      'Keeps only temporary controller state and extension settings.'
    ],
    not: [
      'Does not render the sidepanel UI.',
      'Does not manipulate provider DOM directly.',
      'Does not own durable projects, tasks, activity history, commands, or delivery state.',
      'Does not execute project mutations or terminal commands locally.'
    ]
  },
  to: {
    id: 'server-gate',
    label: 'Server / Gate',
    kind: 'backend/source of truth',
    description: 'Single backend and source of truth for Itera state and V2 command execution.',
    does: [
      'Owns provider bindings, task order, command execution state, Activity, reports, and delivery leases.',
      'Authorizes every workspace-scoped request against the provider session binding.',
      'Executes V2 mutations and routes terminal/context work to the project runner.',
      'Streams server-owned Activity state back to extension-next.'
    ],
    not: [
      'Does not render extension UI or manipulate the provider DOM.',
      'Does not trust client workspace claims over the stored session binding.',
      'Does not store durable product state in the extension.'
    ]
  },
  direction: 'bidirectional',
  transports: ['http', 'websocket'],
  evidence: [
    'extension-next/boundary-transport.js',
    'extension-next/background.js',
    'extension-next/sidepanel.js',
    'server/src/server.js'
  ],
  coverage: {
    routeSources: ['extension-next/background.js'],
    routeOwnerSources: ['server/src/server.js'],
    routes: [
      '/api/agent-contract',
      '/api/eval/dom-snapshot',
      '/api/health',
      '/api/pair',
      '/api/pair-auto',
      '/api/records',
      '/api/runtime/restart',
      '/api/session-bindings',
      '/api/session-bindings/bind',
      '/api/session-bindings/resolve',
      '/api/session-bindings/set-auto',
      '/api/session-bindings/set-task-queue',
      '/api/v2/activity',
      '/api/v2/guidance',
      '/api/v2/artifacts',
      '/api/v2/artifacts/file',
      '/api/v2/commands/ingest',
      '/api/v2/controllers/heartbeat',
      '/api/v2/deliveries/',
      '/api/v2/deliveries/claim',
      '/api/v2/deliveries/pending',
      '/api/v2/ideas',
      '/api/v2/inspect',
      '/api/v2/reload-jobs',
      '/api/v2/runtime',
      '/api/v2/runtime/bridge/claim',
      '/api/v2/runtime/bridge/output',
      '/api/v2/runtime/bridge/report',
      '/api/v2/runtime/preview',
      '/api/v2/skills',
      '/api/v2/task-queues',
      '/api/v2/task-queues/move-task',
      '/api/v2/tasks',
      '/api/v2/tasks/attachment',
      '/api/v2/threads',
      '/api/v2/threads/',
      '/api/v2/threads/attachment',
      '/api/v2/user-messages',
      '/api/workspaces'
    ],
    localStateSources: [
      'extension-next/background.js',
      'extension-next/sidepanel.js'
    ],
    localStateKeys: [
      'iteraNextControllerId',
      'iteraNextDeliveryGates',
      'iteraNextSettings',
      'iteraNextThreadDrafts',
      'iteraNextUserMessageDrafts'
    ]
  },
  methods: {
    pairWithCode: {
      group: 'Auth',
      subgroup: 'Pairing',
      direction: 'extension->server',
      label: 'pairWithCode',
      description: 'Pair extension-next with Gate using the visible pairing code.',
      input: z.object({ code: z.string() }),
      output: z.object({
        ok: z.boolean(),
        paired: z.boolean()
      })
    },

    pairAuto: {
      group: 'Auth',
      subgroup: 'Pairing',
      direction: 'extension->server',
      label: 'pairAuto',
      description: 'Pair the fixed extension origin automatically.',
      input: z.object({}),
      output: z.object({
        ok: z.boolean(),
        paired: z.boolean()
      })
    },

    bindSessionToWorkspaceExplicitly: {
      group: 'Sessions',
      subgroup: 'Binding',
      direction: 'extension->server',
      label: 'bindSessionToWorkspaceExplicitly',
      description: 'Explicitly resolve or create the server-owned provider-session binding.',
      input: z.object({
        session: Session,
        workspaceId: z.string()
      }),
      output: z.object({
        ok: z.boolean(),
        binding: RecordItem.optional(),
        unchanged: z.boolean().optional()
      })
    },

    ingestRawCommand: {
      group: 'Commands',
      subgroup: 'V2 ingest and execute',
      direction: 'extension->server',
      label: 'ingestRawCommand',
      description: 'Submit one raw V2 command block for deduplicated server execution.',
      input: z.object({
        rawText: z.string(),
        session: Session,
        source: RecordItem.optional()
      }),
      output: z.object({
        ok: z.boolean(),
        commandId: z.string().optional(),
        activityId: z.string().optional(),
        duplicate: z.boolean().optional(),
        delivery: DeliveryItem.optional()
      })
    },

    sendUserMessage: {
      group: 'Commands',
      subgroup: 'User message',
      direction: 'extension->server',
      label: 'sendUserMessage',
      description: 'Wrap a sidepanel user message as a server-owned V2 delivery command.',
      input: z.object({ text: z.string() }),
      output: z.object({
        ok: z.boolean(),
        queued: z.boolean(),
        id: z.string(),
        activityId: z.string().optional(),
        deliveryId: z.string()
      })
    },

    captureEvalDomSnapshot: {
      group: 'Commands',
      subgroup: 'Eval lab',
      direction: 'extension->server',
      label: 'captureEvalDomSnapshot',
      description: 'Send the provider transcript text and composer state after a delivery in an eval workspace; refused for every other workspace.',
      input: z.object({
        session: Session,
        stage: z.string(),
        transcript: z.string()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        fileRef: z.string(),
        hash: z.string(),
        chars: z.number()
      })
    },

    taskRecords: {
      group: 'Tasks',
      subgroup: 'Read',
      direction: 'extension->server',
      label: 'taskRecords',
      description: 'Read the ordered server-owned task queue for the active session.',
      input: z.object({ session: Session }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string().optional(),
        total: z.number(),
        items: z.array(RecordItem)
      })
    },

    mutateTasks: {
      group: 'Tasks',
      subgroup: 'Atomic mutation',
      direction: 'extension->server',
      label: 'mutateTasks',
      description: 'Apply create, update, delete, status, move, and task attachment reference operations atomically.',
      input: z.object({
        session: Session,
        ops: z.array(RecordItem)
      }),
      output: z.object({
        ok: z.boolean(),
        appliedCount: z.number().optional(),
        failedCount: z.number().optional(),
        total: z.number().optional(),
        items: z.array(RecordItem).optional()
      })
    },

    taskAttachment: {
      group: 'Tasks',
      subgroup: 'Attachment read',
      direction: 'extension->server',
      label: 'taskAttachment',
      description: 'Hydrate one task-owned server-file reference after Gate verifies the active session, task, and attachment membership.',
      input: z.object({
        session: Session,
        taskId: z.string(),
        serverFile: z.string()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        taskId: z.string(),
        attachment: RecordItem
      })
    },

    artifactRecords: {
      group: 'Artifacts',
      subgroup: 'Read',
      direction: 'extension->server',
      label: 'artifactRecords',
      description: 'Read the Gate-owned project file library for the active bound session.',
      input: z.object({ session: Session }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string().optional(),
        total: z.number(),
        items: z.array(RecordItem)
      })
    },

    mutateArtifacts: {
      group: 'Artifacts',
      subgroup: 'File lifecycle',
      direction: 'extension->server',
      label: 'mutateArtifacts',
      description: 'Create or delete one Gate-owned Artifact record together with its physical server file.',
      input: z.object({
        session: Session,
        mutation: RecordItem
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string().optional(),
        artifact: RecordItem.optional(),
        artifactId: z.string().optional(),
        items: z.array(RecordItem)
      })
    },

    artifactFile: {
      group: 'Artifacts',
      subgroup: 'File read',
      direction: 'extension->server',
      label: 'artifactFile',
      description: 'Hydrate one Artifact server-file reference after Gate verifies session scope, record identity, and exact file membership.',
      input: z.object({
        session: Session,
        artifactId: z.string(),
        serverFile: z.string()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        artifactId: z.string(),
        artifact: RecordItem,
        file: RecordItem
      })
    },

    claimWebContainerRuntime: {
      group: 'Runtime',
      subgroup: 'WebContainer claim/report',
      direction: 'extension->server',
      label: 'claimWebContainerRuntime',
      description: 'Claim the current Gate-owned WebContainer generation command, runtime config, and canonical workspace source snapshot.',
      input: z.object({
        session: Session,
        clientId: z.string()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        target: z.string(),
        clientId: z.string().optional(),
        runtime: RecordItem,
        runtimeConfig: RecordItem,
        sourceRevision: z.number(),
        sources: z.array(RecordItem),
        command: RecordItem.optional()
      })
    },

    reportWebContainerRuntime: {
      group: 'Runtime',
      subgroup: 'WebContainer claim/report',
      direction: 'extension->server',
      label: 'reportWebContainerRuntime',
      description: 'Report one observed WebContainer generation state; Gate validates generation and command identity before persisting it.',
      input: z.object({
        session: Session,
        clientId: z.string(),
        generation: z.number(),
        commandId: z.string(),
        state: z.string(),
        previewUrl: z.string().optional(),
        logs: z.array(RecordItem).optional(),
        error: z.string().optional()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        runtime: RecordItem
      })
    },

    pendingDeliveries: {
      group: 'Delivery',
      subgroup: 'Read',
      direction: 'extension->server',
      label: 'pendingDeliveries',
      description: 'Read pending server-owned deliveries for diagnostics and UI state.',
      input: z.object({ session: Session }),
      output: z.object({
        ok: z.boolean(),
        deliveries: z.array(DeliveryItem)
      })
    },

    claimDelivery: {
      group: 'Delivery',
      subgroup: 'Lease',
      direction: 'extension->server',
      label: 'claimDelivery',
      description: 'Atomically lease the next pending delivery to the active controller.',
      input: z.object({ session: Session }),
      output: z.object({
        ok: z.boolean(),
        claimed: z.boolean(),
        delivery: DeliveryItem.optional(),
        activity: ActivityItem.optional()
      })
    },

    updateDelivery: {
      group: 'Delivery',
      subgroup: 'Lifecycle',
      direction: 'extension->server',
      label: 'updateDelivery',
      description: 'Return a claimed delivery to pending or mark it sent, confirmed, or failed.',
      input: z.object({
        deliveryId: z.string(),
        session: Session,
        patch: RecordItem
      }),
      output: z.object({
        ok: z.boolean(),
        delivery: DeliveryItem,
        activity: ActivityItem
      })
    },

    sendActivityAgain: {
      group: 'Delivery',
      subgroup: 'Lifecycle',
      direction: 'extension->server',
      label: 'sendActivityAgain',
      description: 'Create a new pending Activity and delivery from an existing delivery without mutating the original Activity.',
      input: z.object({
        deliveryId: z.string(),
        session: Session
      }),
      output: z.object({
        ok: z.boolean(),
        delivery: DeliveryItem,
        activity: ActivityItem,
        resendOfActivityId: z.string().optional(),
        resendOfDeliveryId: z.string().optional()
      })
    },

    deliverPendingBatch: {
      group: 'Delivery',
      subgroup: 'Provider submission',
      direction: 'extension->server',
      label: 'deliverPendingBatch',
      description: 'Claim a bounded batch, submit it once to provider chat, and settle every lease.',
      input: z.object({
        session: Session,
        options: RecordItem.optional()
      }),
      output: z.object({
        ok: z.boolean(),
        delivered: z.boolean().optional(),
        deliveredCount: z.number().optional(),
        deliveryIds: z.array(z.string()).optional()
      })
    },

    loadActivityPage: {
      group: 'Activity',
      subgroup: 'Bounded read',
      direction: 'extension->server',
      label: 'loadActivityPage',
      description: 'Read one bounded, session-scoped Activity page using an opaque cursor.',
      input: z.object({
        session: Session,
        limit: z.number().optional(),
        cursor: z.string().optional()
      }),
      output: z.object({
        ok: z.boolean(),
        workspaceId: z.string(),
        activityRecords: z.array(ActivityItem),
        activityRecordCount: z.number(),
        pageCount: z.number(),
        limit: z.number(),
        hasMore: z.boolean(),
        nextCursor: z.unknown()
      })
    },

    connectActivityStream: {
      group: 'Activity',
      subgroup: 'WebSocket stream',
      direction: 'extension->server',
      label: 'connectActivityStream',
      description: 'Open the authenticated session-scoped Activity WebSocket for one bounded initial snapshot and item-only live updates.',
      input: z.object({
        session: Session,
        options: RecordItem.optional()
      }),
      output: z.object({
        ok: z.boolean(),
        status: z.string(),
        session: Session
      })
    }
  },
  events: {
    'activity.snapshot': {
      group: 'Activity',
      subgroup: 'Server → Extension',
      direction: 'server->extension',
      label: 'activity.snapshot',
      description: 'Initial bounded server-owned Activity page for the bound provider session.',
      payload: z.object({
        workspaceId: z.string(),
        activityRecords: z.array(ActivityItem),
        activityRecordCount: z.number(),
        pageCount: z.number(),
        limit: z.number(),
        hasMore: z.boolean(),
        nextCursor: z.unknown(),
        events: z.array(RecordItem),
        lastEventId: z.number()
      })
    },

    'activity.updated': {
      group: 'Activity',
      subgroup: 'Server → Extension',
      direction: 'server->extension',
      label: 'activity.updated',
      description: 'One session-scoped Activity item changed after a relevant server event; loaded history is not retransmitted.',
      payload: z.object({
        workspaceId: z.string(),
        event: RecordItem,
        item: ActivityItem
      })
    }
  }
});
