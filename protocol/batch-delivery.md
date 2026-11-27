# Batch delivery convention

Constitution §13-14. Provider-independent: every driver must be able to
deliver a batch; only the attachment mechanics differ per driver.

## Core rule

A batch is exactly ONE user message. The chat receives one message and the
LLM starts exactly one new turn. Never split a batch across messages.

## Batch contents, in order

1. User note block — optional, always first:

        ITERA_USER_NOTE_V1
        <note text, one or more notes>
        END_ITERA_USER_NOTE

   The note is the human speaking. It outranks every report below it.

2. Report blocks — FIFO, each self-delimited by its own protocol markers
   (`ITERA_UPDATE_REPORT_V1`, `ITERA_CONTEXT_ATTACHMENT_V1`, task reports,
   error reports). Errors travel the same path as successes.

3. Attachment manifest — only when the batch carries files:

        ITERA_BATCH_ATTACHMENTS_V1
        count: 2
        file1: itera-context-....txt
        file2: itera-snapshot-....zip
        END_ITERA_BATCH_ATTACHMENTS

## Files

Files belong to reports. At merge time they are collected across the batch
and deduped by name. The driver attaches them to the same user message.

Driver capability fallback: if the driver cannot attach files, each file is
inlined as a marker block inside the same message:

        ITERA_INLINE_FILE_V1
        name: <file name>
        ---BEGIN---
        <file content>
        ---END---
        END_ITERA_INLINE_FILE

Never inline files with markdown fences: nested fences break provider
rendering and then the protocol parser.

## Queue semantics

- FIFO, no priority lanes.
- A report belongs to the chat session that caused it (`sessionKey`). At
  delivery time reports are grouped by session and each batch goes only
  into the tab of its own session — never into "the most recent chat tab".
  If the session's tab is closed, its reports stay queued until it returns.
- Deliver only when the chat is idle. A generating turn is never interrupted.
- A report has a stable id. Re-enqueueing a queued id refreshes it in place;
  an id delivered less than 10 minutes ago is suppressed.
- User notes are never deduped.
- Failed delivery returns the whole batch to the queue, retryable.
- The queue lives in extension storage and survives tab recovery and
  service worker restarts.

## Driver contract touched here

- `send text plus attachments` — one composer fill, one submit.
- `detect chat state` — the gate asks the driver before every delivery.
- In autonomous mode the user writes through the extension; the note joins
  the next batch. Direct typing into the chat belongs to manual mode.
