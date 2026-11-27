# Patch package is disabled

`ITERA_UPDATE_V1` no longer accepts `FILE ... patch`.

Use:

- `ITERA_EDIT_V1` for focused existing-file edits
- `ITERA_UPDATE_V1` with `FILE ... write` for full-file replacement
- `ITERA_UPDATE_V1` with `FILE ... delete` for deletion

Patch/hunk payloads are intentionally banned because they caused range-count mismatch failures on large files.