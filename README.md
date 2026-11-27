# itera

Itera is a supervised AI development loop for browser-based LLM agents.

The browser extension is the frontend.

The server is the product backend and the durable source of truth.

Runners execute projects.

## Boundary contracts

Itera should describe cross-component communication through explicit boundary contracts.

The proposed package is:

    @itera/boundary

Boundary definitions describe component pairs, transports, methods, events, and Zod schemas.

They are the source for a generated architecture graph.

See `docs/boundary-sdk.md`.

## Target architecture

    User + LLM chat
      -> Extension frontend
      -> Server / HostGate backend
      -> Runner Manager
      -> DockerRunner or WebContainerRunner

## Model

Extension:

- browser UI
- provider tab adapter
- chat message delivery
- preview iframe host
- temporary UI state only

Server / HostGate:

- users
- projects
- provider sessions
- session bindings
- tasks
- ideas
- command history
- reports
- user messages
- saved artifacts / library
- runtime settings
- preview/apply/direct edit lifecycle

Runner Manager:

- starts and resumes runtimes
- returns runner health/status/logs
- connects the server to Docker or WebContainer runtime sessions

Runner targets:

- DockerRunner — container runtime
- WebContainerRunner — browser runtime target

WebContainer is not a backend. It is only a project runner target.

## Protocol

There is exactly one protocol namespace: Itera.

It is implied, not declared. The command envelope has exactly four fields —
`id`, `kind`, `action`, `payload` — and no project field.

Real targets are selected by server-side chat session binding.

Command ids always start with a numeric prefix:

    001-ctx-example
    012-update-popup

All paths are root-relative inside the active project contract:

    extension-next/background.js
    server/src/server.js
    config/workspaces.json
    CONSTITUTION.md

## What is inside

- `extension-next/` — browser frontend, provider adapters, side panel, preview iframe host.
- `server/` — product backend, Gate API, prompt registry, change engine, runner support.
- `config/workspaces.json` — current workspace/runner registry.
- `protocol/` — command schemas.
- `docs/` — durable architecture and operating principles.
- `docs/boundary-sdk.md` — proposed boundary-contract layer and architecture generation plan.
- `workspaces/` — local demo/project workspaces during migration.

## Development run

Start server:

    docker compose up --build

Start server plus project runner sidecars:

    docker compose --profile runners up --build

Dev server:

    http://127.0.0.1:17373

Pairing code:

    docker compose logs -f

Localhost is only a development transport detail. The product architecture treats the server as a backend that can be remote.

## Telegram Tasks Mini App

Itera exposes the existing Gate-owned Tasks UI as a Telegram Mini App at:

    /telegram/tasks

The Mini App uses the same task records, validation, ordering, archive lifecycle, and mutation engine as the standalone `/tasks` page. It does not create a second task backend.

Configure the Gate process before starting Compose:

    export ITERA_TELEGRAM_BOT_TOKEN="123456:replace-with-bot-token"
    export ITERA_TELEGRAM_ADMIN_USER_IDS="123456789,987654321"
    docker compose up --build

Optional signed-session lifetime, in seconds:

    export ITERA_TELEGRAM_AUTH_MAX_AGE_SECONDS="86400"

`ITERA_TELEGRAM_ADMIN_USER_IDS` contains Telegram numeric user IDs separated by commas, spaces, or semicolons. Usernames are not used for authorization because they can change. Do not commit the bot token.

The Mini App must be exposed through a public HTTPS origin. Configure a reverse proxy or tunnel so the public URL points to the same Gate origin, for example:

    https://itera.example.com/telegram/tasks

Configure that exact HTTPS URL as the bot menu Mini App in BotFather. The browser sends `Telegram.WebApp.initData` to Gate; Gate validates the Telegram HMAC signature, checks `auth_date`, and enforces the numeric user allowlist before returning or mutating tasks.

The static shell may load outside Telegram, but task APIs fail closed without valid signed `initData`. Bot commands, group installation, and one-project-per-group routing are intentionally deferred to a later task.

## Connect extension

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Load unpacked.
4. Choose `extension/`.
5. Open the extension.
6. Enter the pairing code from server logs.

The extension should not be used as a product backend.

## Context request

Use a protocol block with the `ITERA_CONTEXT_REQUEST_V1` start marker and matching end marker.

Do not write complete protocol examples with standalone marker lines inside docs. Browser scanners read visible docs/examples too, so standalone protocol blocks in documentation can be detected as real commands.

For architectural work, request a snapshot and treat the snapshot ZIP as source of truth.

## Direct edit

Preferred for focused changes.

Supported operations:

- `replace_text`
- `insert_before`
- `insert_after`
- `delete_text`

The old text must match exactly.

## Update package

Use full-file `write` for file creation or complete replacement.

Rules:

- `id` must start with a numeric prefix.
- paths must be root-relative.
- no aliases
- no hidden path prefixes
- no host paths
- use `patch` only when exact context is reliable

## Apply flow

    command detected
    session binding resolves project
    extension sends command to server
    server previews or validates
    server applies or rejects
    server records history
    server triggers runner/deploy if needed
    extension reports status to the chat

## Safety

- UI filtering is not security.
- Source chat session is authoritative.
- Server is source of truth.
- Extension is frontend only.
- WebContainer is runner only, not backend.
- Server must not expose Docker socket or host shell to agent text.
- Runner paths are root-relative and bounded by the active project contract.
- Symlink escape is blocked.

See `CONSTITUTION.md` for the durable architecture.