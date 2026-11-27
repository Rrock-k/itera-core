# Boundary SDK

`@itera/boundary` is the proposed contract layer for visible system boundaries.

Goal:

    architecture from contracts, verified by code usage

## Core idea

All cross-component communication should go through declared boundaries.

A boundary describes:

- who talks to whom
- transport type
- available methods
- available events
- input/output schemas
- evidence for the architecture map

The architecture diagram should be generated from:

    boundary definitions
    + actual code usage
    + runtime/project config

## Not a transport wrapper only

Boundary SDK is not just `fetch()` or `WebSocket` sugar.

It is the contract between components.

Examples of boundaries:

- `Extension frontend` ↔ `Server / HostGate`
- `Server / HostGate` ↔ `Storage`
- `Server / HostGate` ↔ `Runtime Orchestrator`
- `Runtime Orchestrator` ↔ `Container driver`
- `Container driver` ↔ `Container runner`
- `Runtime Orchestrator` ↔ `WebContainer driver`
- `WebContainer driver` ↔ `Extension bridge`
- `Extension bridge` ↔ `WebContainer runner`
- `Extension frontend` ↔ `User + LLM chat`

Internal function calls do not need Boundary SDK.

Only real architectural borders need it.

## Zod

Use Zod for boundary schemas.

Zod should validate:

- method input
- method output
- event payload
- runtime messages
- command envelopes

Zod should also provide TypeScript types through `z.infer`.

This keeps one source for:

- runtime validation
- TypeScript types
- generated JSON Schema
- docs
- architecture metadata

The current PoC uses small Zod-like schema descriptors from `packages/boundary/schemas.js`.

Real Zod can be plugged in later.

## Boundary definition shape

Example:

    defineBoundary({
      id: 'extension-server',
      from: 'Extension frontend',
      to: 'Server / HostGate',
      transports: ['http', 'websocket'],
      methods: {
        handshake: {
          input: HandshakeInput,
          output: HandshakeOutput
        },
        submitCommand: {
          input: SubmitCommandInput,
          output: SubmitCommandOutput
        }
      },
      events: {
        'runtime.open': {
          payload: RuntimeOpenEvent
        }
      }
    })

## Extension ↔ Server contract

Keep this API small and grouped.

### Auth

- `handshake()`

### Projects

- `listProjects()`
- `createProject()`
- `updateProject()`

### Sessions

- `resolveSession(sessionKey)`
- `setSessionBinding(sessionKey, projectId | null)`

`setSessionBinding(..., null)` means unbind.

### User Messages

- `sendUserMessage(sessionKey, message)`

This is a real user message, not an agent command.

### Commands

- `submitCommand(commandBlock)`
- `retryCommand(commandId)`
- `cancelCommand(commandId)`

`submitCommand()` owns lower-level command kinds such as context, snapshot, update, edit, tasks update, preview, apply, and direct edit.

Those must not leak as separate top-level extension/server methods.

### Workflow

- `createTask()`
- `updateTask()`
- `archiveTask()`
- `createIdea()`
- `updateIdea()`
- `archiveIdea()`
- `createQueueSnapshot()`

Idea questions are fields inside an idea.

### Activity / Chat Outbox

- `listActivity(filter)`
- `enqueueChatItem(type)`
- `ackChatItem(eventId)`

Outbox is not a separate product history.

It is a delivery view over activity events.

Outbox item types:

- `report`
- `context_response`
- `task_snapshot`
- `debug_info`
- `agent_prompt`
- `runtime_status`
- `error_message`

### Runtime Events

- `getRuntimeState(projectId)`
- `subscribeRuntimeEvents(projectId)`
- `sendRuntimeEvent(runtimeId, event)`

Runtime event examples:

Server to extension:

- `runtime.open`
- `runtime.sendSources`
- `runtime.requestExport`
- `runtime.stop`

Extension to server:

- `runtime.ready`
- `runtime.status`
- `runtime.logs`
- `runtime.previewReady`
- `runtime.exported`
- `runtime.error`

### Library

- `listArtifacts(projectId)`
- `getArtifact(artifactId)`
- `saveArtifact(projectId, artifact)`
- `archiveArtifact(artifactId)`

## Activity model

Prefer one event model.

Shape:

    ActivityEvent
      kind: user_message | command | runtime_event | system_event
      input
      result
      response
      delivery

Command responses live on the command/event.

Delivery is a status of the response, not a separate source of truth.

## Transport adapters

Raw transports should exist only inside adapters:

- HTTP
- WebSocket
- chrome runtime messages
- postMessage
- storage bridge when unavoidable

Product code should call:

    boundary.call(...)
    boundary.emit(...)
    boundary.subscribe(...)

Product code should not call raw `fetch`, `ws.send`, `chrome.runtime.sendMessage`, or `postMessage` across components directly.

## Transport scanner

Run:

    pnpm boundary:lint

This scans source files for raw transport calls and writes:

    .itera/boundary-transport-report.json

Default mode is report-only.

Run strict mode:

    pnpm boundary:lint:strict

Strict mode exits non-zero if raw transports are found outside allowed adapter paths.

Current PoC intentionally does not fail the build because legacy raw transports still exist.

The scanner makes that migration debt visible.

## Validation rule

Eventually, a lint/test pass should fail when code crosses a boundary without using the boundary layer.

Allowed future shape:

    packages/boundary/transports/http.js
    packages/boundary/transports/websocket.js
    packages/boundary/transports/chrome-runtime.js
    packages/boundary/transports/post-message.js

Forbidden elsewhere:

    fetch(...)
    new WebSocket(...)
    chrome.runtime.sendMessage(...)
    chrome.tabs.sendMessage(...)
    window.postMessage(...)

Exceptions must be explicit.

## Generated architecture

The generator creates:

    .itera/architecture.json
    extension/architecture-data.js

Then the static architecture page reads `extension/architecture-data.js`.

Run:

    pnpm boundary:architecture

## MVP

PoC scope:

1. Add `@itera/boundary` package.
2. Define `extension-server`.
3. Define runtime boundaries.
4. Add schema descriptors for core methods.
5. Generate architecture model.
6. Make the static Architecture page read the generated model.
7. Add a raw transport scanner.

Do not migrate the whole app at once.