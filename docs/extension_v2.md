# Extension v2 plan

Extension v2 is a clean rewrite of the browser extension using the lessons from the current extension.

The old `extension/` stays available as the working development tool while v2 is built. Extension v2 must use a separate protocol namespace so both extensions can coexist without processing the same commands.

## Core idea

Extension v2 is not a product backend.

Extension v2 is only:

- provider DOM eyes
- chat delivery hands
- tiny UI
- Gate transport

Server/Gate is:

- command parser
- validator
- source of truth
- activity history
- report/outbox owner
- delivery state owner
- runner/router

Runner target is the only command executor:

- DockerRunner executes server/container commands.
- WebContainerRunner executes browser/WebContainer commands.
- Gate records and routes command execution, but does not execute command effects in the server process.

Central rules:

- Extension-next does not parse command meaning.
- Extension-next does not store durable history.
- Extension-next does not own queues.
- Extension-next does not have command-specific flows.
- Extension-next knows only `ITERA_V2_*` raw blocks, provider primitives, Gate API, WebSocket activity, and delivery.

## Parallel mode

Keep both extensions during development:

- `extension/` — old working extension, current protocol.
- `extension-next/` — new clean extension, v2 protocol only.

Old extension handles existing protocol blocks such as:

- `ITERA_CONTEXT_REQUEST_V1`
- `ITERA_EDIT_V1`
- `ITERA_UPDATE_V1`
- `ITERA_TERMINAL_V1`

Extension v2 handles only:

- `ITERA_V2_*`

This lets us test detection, ingest, activity streaming, and delivery without the old extension reacting to the same command.

## Provider primitives

Provider drivers are small independent primitives. They should be testable separately and should not depend on each other beyond shared low-level utilities.

Minimal v1 provider surface:

- `detectSession()`
- `scan()`
- `getState()`
- `deliver()`

Do not expose lower-level DOM steps such as `insertText()` and `submit()` as product-level orchestration APIs unless a concrete need proves they must be separate.

### `detectSession()`

Returns only provider/session identity and basic page metadata.

Example shape:

```json
{
  "providerId": "chatgpt",
  "sessionKey": "chatgpt:chatgpt.com/c/abc",
  "url": "https://chatgpt.com/c/abc",
  "title": "Chat title",
  "conversation": true
}
```

### `scan()`

Finds raw `ITERA_V2_*` protocol blocks in the chat DOM.

It does not parse command type or command payload semantics.

Example shape:

```json
{
  "blocks": [
    {
      "rawText": "ITERA_V2_COMMAND\n{...}\nEND_ITERA_V2_COMMAND",
      "hash": "abc123",
      "marker": "ITERA_V2_COMMAND",
      "source": {
        "providerId": "chatgpt",
        "url": "https://chatgpt.com/c/abc",
        "detectedAt": "..."
      }
    }
  ]
}
```

### `getState()`

Returns only current chat delivery state:

```json
{
  "idle": true,
  "generating": false,
  "composerAvailable": true,
  "canDeliver": true
}
```

### `deliver()`

Takes a ready report from Gate and sends it to the chat.

`deliver()` owns its internal DOM steps: insert text, attach files when needed, submit, and optionally confirm echo. These should not become separate product-level orchestration methods.

Example input:

```json
{
  "text": "report text",
  "files": []
}
```

Example result:

```json
{
  "ok": true,
  "submitted": true,
  "confirmed": true
}
```

`stop()` is not part of v1 unless a concrete workflow needs it.

## Protocol v2

Use a new protocol namespace.

### `ITERA_V2_COMMAND`

One generic command block. The extension submits the raw block to Gate; Gate parses and validates it.

Example:

```text
[marker omitted: ITERA_V2_COMMAND]
{
  "id": "001-example",
  "type": "context",
  "payload": {
    "paths": ["README.md"]
  }
}
END_ITERA_V2_COMMAND
```

Extension v2 does not branch on `type`.

### `ITERA_V2_DEBUG`

One generic debug command. Avoid many debug command types.

Example:

```text
[marker omitted: ITERA_V2_DEBUG]
{
  "fields": ["state", "session", "driver", "scan", "activity", "delivery"]
}
END_ITERA_V2_DEBUG
```

Debug should be able to return enough information for the agent to work on extension v2 without guessing:

- extension version
- server URL / paired status
- active tab
- provider session
- driver state
- scan results
- websocket state
- activity snapshot
- pending delivery
- last errors
- ephemeral locks

## Gate API v2

Keep the client surface minimal.

Required:

- `session.get()`
- `session.bind(workspaceId)`
- `commands.ingest(rawText, source)`
- `activity.connectWebSocket()`
- `deliveries.claim()`
- `deliveries.update(id, patch)`

Avoid separate public methods for every delivery transition.

Good:

- `deliveries.claim()`
- `deliveries.update(id, { status: "sent" })`
- `deliveries.update(id, { status: "confirmed" })`
- `deliveries.update(id, { status: "failed", error: "..." })`

Avoid:

- `markDeliveryClaimed()`
- `markDeliverySent()`
- `markDeliveryConfirmed()`
- `markDeliveryFailed()`

`claim` is a real action because it reserves work for one extension instance. Other status changes are patches.

## WebSocket first

Do not start v2 with polling.

Use WebSocket from the beginning:

- HTTP: command/delivery mutations.
- WebSocket: activity snapshot and updates.

On connect, Gate sends:

```json
{
  "type": "activity.snapshot",
  "items": []
}
```

Then updates:

```json
{
  "type": "activity.updated",
  "item": {}
}
```

The WebSocket is not the source of truth. It is only the live transport. Server activity records remain the source of truth.

## Activity model

One command should produce one main server-side activity record.

Do not create separate truth records for each stage.

Target shape:

- activity record
  - command
  - execution status
  - result
  - report/outbox
  - delivery status

Append-only events can record the full timeline, but the UI should show one evolving card.

Recommended statuses:

```text
executionStatus:
  queued
  running
  done
  failed

deliveryStatus:
  none
  pending
  sending
  sent
  confirmed
  failed
```

Do not multiply statuses unless a current UI/debug need proves it.

## Delivery lifecycle

Accepted delivery decisions:

- Activity card is the source of truth; delivery is not a separate queue entity.
- Command UI order is server activity order, not delivery order.
- Results are asynchronous: a later command may finish and be delivered before an earlier one.
- Gate atomically claims one eligible `pending` activity before any extension instance touches the composer.
- A claim changes the activity to `sending` and has a short lease so abandoned work can recover.
- Extension v2 keeps one active controller per provider session; passive tabs may read state but must not scan, ingest, deliver, or confirm.
- The claimed delivery is sent as one chat message. Deliveries are not merged into a client-side batch.
- Required files must be visibly accepted by the provider composer before submit. Otherwise the delivery becomes `failed` and text is not submitted.
- After submit, extension v2 marks the activity `sent`, then `confirmed` when provider DOM evidence/needles appear.
- Composer failures become `failed` instead of immediately returning to `pending`, preventing attachment retry loops.
- Delivery is intentionally at-least-once: if the worker dies after provider submit but before the Gate update, an expired lease may cause one duplicate send.
- Future dependencies or grouping remain eligibility rules over activity records, not a new delivery queue.

Minimal status model:

```text
executionStatus: queued | running | done | failed
deliveryStatus: none | pending | sending | sent | confirmed | failed
```


Server owns delivery state.

Extension v2 only performs chat delivery for the active provider session.

Flow:

1. Gate has one or more eligible `pending` reports.
2. The active extension controller asks Gate to claim one delivery.
3. Gate atomically changes exactly one activity from `pending` to `sending` with a short lease.
4. Extension checks provider `getState()` and calls `deliver()` once.
5. If files are present, extension waits for visible composer acceptance before submit.
6. Extension updates the same activity to `sent` after submit or `failed` after an unrecoverable composer error.
7. Extension confirms DOM evidence/needles and updates the activity to `confirmed`.

Claim result shape:

```json
{
  "claimed": true,
  "activity": {
    "id": "act_123",
    "deliveryStatus": "sending"
  },
  "delivery": {
    "deliveryId": "del_123",
    "activityId": "act_123",
    "text": "report text",
    "files": [],
    "confirmNeedles": ["short text to verify"]
  }
}
```

Per-delivery update examples:

```json
{ "status": "sent", "submitted": true }
```

```json
{ "status": "confirmed", "confirmed": true }
```

```json
{ "status": "failed", "error": "composer unavailable" }
```

## Auto mode

There is exactly one Auto toggle.

No separate auto-apply / auto-send / auto-watch / auto-next toggles in extension v2.

If Auto is on:

- scan commands
- ingest commands
- claim deliveries
- deliver reports

If Auto is off:

- do nothing automatically
- allow manual scan / ingest / delivery from UI/debug

Default during development can be off for safety. Target product behavior can default on once v2 is stable.

## Tiny UI

V1 UI should stay small:

- current session binding
- one Auto toggle
- activity list
- pending delivery status
- debug panel/output

Do not port the old popup wholesale.

Do not add preview/runtime controls until the command + activity + delivery loop is stable.

## Extension storage

Allowed extension storage:

- server URL / token
- current or pinned provider session cache
- one Auto toggle
- ephemeral delivery lock
- last scan/debug cache
- UI state

Forbidden durable extension storage:

- operation ledger
- report queue
- command history
- task/idea state
- context delivery ledger
- submitted payload memory
- product audit history

If it needs recovery, audit, collaboration, sharing, or cross-device behavior, it belongs on Gate.

## What not to port

Do not port these old concepts into extension v2:

- operation-ledger storage
- report-queue storage
- context-delivery ledger
- protocol claim locks
- submitted payload memory
- command-specific extension parsers
- driver-panel
- standalone debug page
- many auto toggles
- many debug commands
- extension as shared server library

## Build order

1. Create `extension-next/` manifest and side panel shell.
2. Implement ChatGPT provider primitives:
   - `detectSession()`
   - `scan()`
   - `getState()`
   - `deliver()`
3. Add `ITERA_V2_DEBUG` local debug handling for scan/state.
4. Add Gate v2 endpoints:
   - command ingest dry run
   - command ingest
   - WebSocket activity stream
   - delivery claim/update
5. Wire extension-next Gate client.
6. Show activity snapshot/updates in tiny UI.
7. Add manual ingest of latest scanned `ITERA_V2_COMMAND`.
8. Add atomic delivery claim/deliver/update.
9. Turn on one Auto loop.
10. Only after v2 loop is stable, start deleting old extension mechanisms.

## Acceptance criteria

Extension v2 is acceptable when:

- it can detect an `ITERA_V2_COMMAND` raw block
- it can send the raw block to Gate
- Gate returns one activity id
- UI shows one activity card
- Gate updates that same card as execution progresses
- Gate produces a pending delivery
- extension v2 atomically claims and delivers one ready report at a time
- delivery status updates to sent/confirmed/failed
- no durable product state is stored in extension

## Design mantra

```text
Extension = eyes + hands
Gate = brain + memory
Runner = execution
Activity = one command/report/delivery timeline
```
