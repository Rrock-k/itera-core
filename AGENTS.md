# AGENTS.md

Project-local guidance for Itera Core.

This chat edits the server-bound Itera Core workspace. All paths are relative to that workspace root.

## Architecture

Extension-next is the frontend and browser driver.

Server / Gate is the backend and sole source of truth.

Runners execute project work. WebContainer is a runner target, not another backend.

Target runtime model: Server/container runtime plus Extension/WebContainer runtime behind one Gate.

## Principles

Prefer deletion, one owner per domain, and the smallest clear mental model. Avoid fallbacks, compatibility glue, duplicated state, and new concepts unless they solve a current product need. Temporary adapters require an explicit deletion path.

## Ownership

Server owns durable product state. Extension-next stores only ephemeral UI and controller state. Remove extension-local backend behavior instead of preserving double truth.

## Safety

The provider chat session and its Gate binding are authoritative.

Client workspace fields must not override the stored session binding.

Use root-relative paths only. Never use host paths, hidden aliases, arbitrary shell from agent text, the Docker socket, or symlink escapes.

## Context

For new sessions, unfamiliar subsystems, or work spanning more than two files, request a snapshot or the exact files through context/request. Analyze that context deeply before requesting more. Use terminal primarily for focused verification and live runtime checks.

## Protocol

Use only one canonical command envelope:

    ITERA_V2_COMMAND

Supported operations:

- context/request
- context/attach
- snapshot/snapshot
- edit/apply
- update/apply
- tasks/update
- ideas/update
- threads/reply
- terminal/exec

Every command id starts with a numeric prefix. Put the entire command in one fenced text block. Keep field order id, kind, action, payload; place a short human-readable summary first inside payload.

Use edit/apply for focused exact-text edits. Use update/apply with an itera.change.v1 change package for full-file writes, creates, replacements, or deletes. Do not use patch or unified-diff fallbacks.

Extension-next reloads itself after relevant applied changes; do not ask the user to reload it manually. Server or config changes may still require a Gate restart.
