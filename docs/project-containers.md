# Project runners and runtime orchestration

This document describes the runtime execution layer.

The product backend is the server / HostGate.

The server is source of truth.

The runner layer only executes projects.

Target path:

    extension frontend
    -> server / HostGate backend
    -> Runner Manager
    -> DockerRunner or WebContainerRunner

## Terms

Server / HostGate:

- product backend
- Gate API
- source of truth
- command lifecycle owner

Runner Manager / Runtime Orchestrator:

- starts or resumes runtimes
- returns runner health/status/logs
- manages runner sessions

DockerRunner:

- container runner
- production-capable execution path
- one project mounted as `/project`

WebContainerRunner:

- browser runtime target
- iframe-hosted execution
- not a backend
- receives sources/config from server

## Server responsibilities

Server owns product workflow state:

- users
- projects
- sessions
- session bindings
- tasks
- ideas
- command history
- reports
- user messages
- saved artifacts / library
- runtime settings
- audit records

Server can:

- create a project
- route context/file operations to a runner
- validate/preview/apply changes
- restart or request runtime restart
- serve signed preview URLs
- store runtime metadata
- return health, logs, status, and preview metadata

Server must not run arbitrary agent text as host shell.

Server must not expose Docker socket to agent-controlled requests.

## Runner responsibilities

A runner can:

- read/write project files through an explicit API
- provide file tree/context
- serve preview
- return logs/status
- run explicitly allowed project operations

A runner does not own product workflow state.

A runner does not own tasks, ideas, reports, user notes, or artifact library.

## Docker runner path

Connected Docker path:

    extension
    -> server
    -> Runner Manager
    -> DockerRunner container

Current implementation:

- `server/src/project-runner.js` is a small HTTP runner daemon.
- `server/src/project-runner-client.js` is the server-side HTTP client for runner health, context, file, git, process, and preview RPCs.
- `server/src/runner-adapter.js` turns a workspace runner into RuntimeAdapter ports.
- `docker-compose.yml` contains runner services under the `runners` profile.
- Workspace context reads use the runner context endpoint.
- Prompt file trees use the runner file-list RPC.
- Signed preview URLs are authorized by server and served through the active runner preview endpoint.
- Default runtime is fail-closed: no valid runner means no host filesystem fallback.

## Local runner profile

Start only server:

    docker compose up --build

Start server plus project runners:

    docker compose --profile runners up --build

When a host project is created, the server may return a deploy plan such as:

    docker compose --profile runners up -d --build itera-project-new-project

The server must not run Docker directly from arbitrary agent text.

Container lifecycle should move behind a narrow Runner Manager contract.

## Runner service shape

A Docker runner mounts one project as `/project` and exposes an internal HTTP API.

Example local shape:

    itera-project-demo
      /project -> ./workspaces/demo
      /runner-server -> ./server
      /packages -> ./packages
      /node_modules -> ./node_modules
      /data -> ./data/runners/demo

The runner exposes only internal compose-network port `17374`.

The `/packages` and `/node_modules` mounts are read-only helper mounts in local development.

In a packaged remote node these dependencies should be baked into the runner image.

## Runner health contract

Runner health endpoint:

    GET /api/runner/health

Example payload:

    {
      "ok": true,
      "name": "itera-project-runner",
      "workspaceId": "demo",
      "projectRoot": "/project",
      "capabilities": {
        "health": true,
        "terminal": false,
        "tests": false,
        "preview": true,
        "app": true,
        "files": true,
        "git": true,
        "processExec": true,
        "apply": false
      }
    }

`apply: false` means the server still owns the full change lifecycle while runner provides file/git/process ports.

## Host project runner contract

A connected host project needs a dedicated runner configuration.

Shape:

    runner:
      mode: container
      container:
        name: itera-project-demo
        workdir: /project
      http:
        url: http://itera-project-demo:17374
        healthPath: /api/runner/health
        timeoutMs: 1500

A missing or unreachable runner fails closed.

There is no host filesystem fallback for normal project operations.

## WebContainer runner path

WebContainer is a runner target, not a backend.

Target path:

    extension iframe
    -> WebContainerRunner
    -> server for sources/state/history

The server decides that a project uses WebContainer.

The extension only hosts the iframe and bridges user/runtime events.

A thin WebContainer runtime manager may:

- create runtime sessions
- send sources/config to the iframe
- receive logs/status/export
- reconnect a runtime session
- persist final state on the server

The browser runtime must not become a source of truth.

## Preview

Docker previews are served through signed server URLs.

The browser must not open runner ports directly.

WebContainer previews open in the extension iframe but still use server-owned project state.

For runnable projects, the project may define:

    .itera/preview.json
    .itera/preview.sh

The script is the single publishing boundary: it builds every runtime artifact
the project serves (app, admin, Storybook, SSR/static bundles, or equivalent),
then starts the app in foreground, binds to `0.0.0.0`, and uses the provided
port environment. A local build or commit is not preview proof; after changes,
the runner must restart this script and the live preview URL must be checked.
Source edits must use the canonical Gate apply operations so the after-apply
restart is not bypassed by a terminal write.

The control plane must not hard-code Vite, Next, React, Python, or other framework commands for a target project.

## Migration direction

Current code may still contain WebGate/extension-local backend paths.

Target direction:

1. keep Extension as frontend
2. make Server the only source of truth
3. move projects/sessions/tasks/ideas/history/library to server
4. keep DockerRunner as the main execution path
5. keep WebContainerRunner as a runner target only
6. add a thin runtime session contract for WebContainer
7. reduce `background.js`
8. remove extension-local backend duplication

## Safety rules

Server must not receive Docker socket access from agent-controlled flows.

Server must not run Docker commands from agent text.

Agent text must not create arbitrary containers or execute arbitrary host commands.

All paths are root-relative inside `/project`.

Symlink escape is forbidden.

UI filtering is not security.
