# itera canonical doctrine

Keep this file short. The goal is a simple architecture.

## Core

Itera is a supervised AI development loop for browser-based LLM agents.

Extension is frontend.

Server / Gate is backend.

Server / Gate is source of truth.

Runners execute projects.

Terminal/test commands run in the runner, never in the server process.

All command execution runs only in the active runner target. The runner target is the execution container: DockerRunner or WebContainerRunner. Gate parses, validates, persists, and routes; it does not execute agent-command effects itself.

Target path:

    User + provider chat
    -> Extension
    -> Server / Gate
    -> Runner Manager
    -> DockerRunner or WebContainerRunner

## One Gate

There is one Gate API.

Gate means the server API used by the extension.

HostGate and WebGate are old transition names, not target architecture.

WebContainer is a runner target, not a browser backend.

The extension must not keep a second product backend in local storage.

## Ownership

Server owns durable state:

- projects
- provider sessions
- session bindings
- tasks
- ideas
- command history
- reports
- user messages
- artifact library
- runtime settings
- audit records

Extension may keep only temporary UI state:

- active tab
- active popup tab
- draft inputs
- iframe state
- short-lived delivery/session cache

If a feature needs recovery, history, sharing, audit, multiple devices, or collaboration, it belongs on the server.

## Protocol

There is exactly one protocol namespace: Itera. It is implied, not declared —
the command envelope carries only id, kind, action and payload.

Real work targets are selected by server-side session binding:

    provider chat session
    -> server session binding
    -> project
    -> runtime target
    -> runner

Unknown protocol project ids fail loudly.

## Runtime targets

DockerRunner:

    server -> runner manager -> container runner

WebContainerRunner:

    server -> runner manager/session -> browser WebContainer iframe

The extension may host the WebContainer iframe.

The extension does not own the project.

## Boundary SDK

Architecture is generated from boundary contracts.

Boundary definitions describe:

- components
- transports
- methods
- events
- schemas
- evidence

Generated model:

    .itera/architecture.json

Raw transports such as `fetch`, WebSocket, chrome messages, and `postMessage` should live only inside transport adapters or explicit exceptions.

Product code should use named boundary clients, calls, emits, and subscriptions.

## Refactor direction

Current code may still contain local/WebGate-era paths.

Cut direction:

1. one Gate client
2. server-owned tasks/ideas/bindings/history/library
3. WebContainer only as runner target
4. smaller `background.js`
5. delete duplicate extension-local backend logic
6. prefer breaking wrong contracts over compatibility glue

## Safety

Simplicity beats compatibility glue.

Break a wrong contract instead of preserving it.

UI filtering is not security.

Agent never sees host paths.

No arbitrary shell in the server process. Terminal commands are explicit command+args and run only inside the bound runner.

No docker socket in runner.

Symlink escape is forbidden.

Unbound sessions fail loudly.