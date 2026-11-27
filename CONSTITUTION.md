# itera constitution

## 1. Shape

Itera is a supervised AI development loop controlled through browser-based LLM chats.

The architecture is intentionally simple:

    User + provider chat
    -> Extension frontend
    -> Server / Gate
    -> Runner Manager
    -> DockerRunner or WebContainerRunner

Extension is frontend.

Server / Gate is backend.

Server / Gate is source of truth.

Runners execute projects.

Terminal/test commands execute in the runner. The server only authorizes and routes them.

All agent-command execution happens only inside the active runner target. The active runner is a container runtime: DockerRunner for server/container execution or WebContainerRunner for browser/WebContainer execution. Gate may parse, validate, persist, and route commands, but it must not execute command effects in the server process.

## 2. One Gate

There is one Gate API.

Gate means the server API used by the extension.

HostGate and WebGate are old transition names. They are not target architecture.

WebContainer is a runner target. It is not a backend.

The extension may host a WebContainer iframe, but it does not own product state.

## 3. Product state

All durable product state lives on the server.

Server owns:

- users
- projects
- provider sessions
- session bindings
- tasks
- ideas
- open questions
- commands
- reports
- activity
- user messages
- artifacts/library
- runtime settings
- audit records

Extension storage may keep only temporary UI state:

- active tab
- popup state
- draft inputs
- iframe state
- short-lived delivery/session cache

If a feature needs recovery, history, sharing, audit, collaboration, or multiple devices, it belongs on the server.

## 4. No extension backend

The extension must not own:

- projects
- task queues
- ideas
- session bindings
- command history
- reports
- artifact library
- durable runtime settings

Extension-local backend paths are migration debt.

Prefer deleting duplicate browser-local logic over preserving compatibility glue.

## 5. Runtime

A project runtime target is chosen by server-side settings.

Supported runtime target classes:

    docker
    webcontainer

DockerRunner runs in container infrastructure.

WebContainerRunner runs in a browser runtime.

Both are runner targets behind the server/runner contract.

Runner Manager starts, stops, resumes, and reports runtimes.

## 6. Protocol identity

There is exactly one protocol namespace: Itera.

It is implied by the protocol itself and is never declared in a command. The
command envelope carries exactly id, kind, action and payload; there is no
project field to set.

Real work targets are selected by server-side session binding.

## 7. Session binding

The source provider chat session is authoritative.

Every read or write follows:

    provider chat session
    -> server session binding
    -> project
    -> runtime target
    -> runner

Client-supplied workspace/project fields must never override the resolved binding.

If source session and requested target mismatch, the command is rejected.

## 8. Security

UI filtering is never security.

The server enforces target boundaries.

Agent receives only:

- protocol project id
- bound project identity when useful
- root-relative paths
- allowed protocol commands
- current context

Forbidden by default:

- arbitrary shell in the server process
- docker socket access from agent text
- host path exposure
- symlink escape
- hidden aliases
- applying commands from an unbound session

## 9. Context

Context is scoped to the active server-side session binding.

Context responses return only to the requesting session.

Stale context responses are retired.

Normal context responses should be lean:

- short summary
- open questions
- short task queue
- requested source files
- compact runtime state only when useful

## 10. Updates

Updates are scoped to the active server-side session binding.

A command from one bound session must not preview, apply, reject, retry, or report changes for another target.

Every command must have:

- unique numeric-prefixed id
- protocol project id
- source session
- resolved project
- resolved runtime target
- relative file paths
- audit/activity record

Repeated command ids must not execute twice.

## 11. Apply and deploy

Apply changes files.

Deploy applies consequences after files are changed.

Deploy rules come from server-side project/runtime config, not arbitrary agent text.

Allowed deploy actions are explicit and whitelisted.

Forbidden by default:

- arbitrary shell in the server process
- docker socket access from runner
- push to main
- host-level commands

## 12. Providers

Provider drivers are small adapters for ChatGPT, Claude, Gemini, AI Studio, DeepSeek, Perplexity, and future providers.

A provider driver does only:

- detect chat state
- send text
- send file attachments
- stop generation when supported
- read complete command blocks safely

Core workflow consumes driver primitives, not provider DOM details.

## 13. Delivery

The chat composer is a shared resource.

There is one delivery gate per chat session.

Reports queue FIFO.

Reports are delivered only when the chat is idle.

Everything queued at delivery time is merged into one user message.

Failed delivery keeps the report queued and retryable.

Dedupe keys prevent double sends.

## 14. Preview

Every project can have a preview.

Docker preview is served through signed server URLs.

WebContainer preview opens inside the extension UI but gets sources/config from the server.

Runnable preview contracts belong to the target project, not Itera Core.

A runnable project can declare:

    .itera/preview.json
    .itera/preview.sh

`.itera/preview.sh` is the single publishing boundary: it must build every
runtime artifact served by the project (for example app, admin, Storybook, and
SSR/static bundles) before starting the foreground server. A local build,
commit, or source diff is not preview proof; preview is ready only after the
restart succeeds and the live preview URL shows the change. Source edits must
go through the canonical Gate apply operations so the configured after-apply
restart cannot be bypassed by an ad-hoc terminal edit.

The control plane must not hard-code framework commands for a target project.

## 15. Boundary contracts

Cross-component communication should be described through explicit boundary contracts.

Boundary contracts generate the architecture map.

A boundary describes:

- component pair
- transport
- methods
- events
- input/output schemas
- evidence from code usage

Boundary package:

    @itera/boundary

Raw transports such as `fetch`, WebSocket, chrome messages, and `postMessage` should live only inside transport adapters or explicit exceptions.

Product code should communicate through named boundary clients, calls, emits, and subscriptions.

## 16. Minimal rule

Extension is frontend.

Server / Gate is backend.

Server / Gate is source of truth.

Runner Manager starts/resumes runtimes.

Docker and WebContainer are runner targets.

WebContainer is not a backend.

One protocol project.

Explicit session binding.

No host paths.

No hidden aliases.

No UI-only security.
