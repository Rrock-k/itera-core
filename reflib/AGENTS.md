# AGENTS.md

Reflib is a standalone proof-of-concept Chrome extension inside Itera Core.

## Scope

This folder owns only the reference-library PoC:

    manifest.json
    background.js
    lucide-icons.js
    content.js
    overlay.css
    popup.html
    popup.css
    popup.js
    library.html
    library.css
    library.js
    reference-schema.js
    render-snapshot.js
    tests/harness.html
    tests/recorder-harness.html
    tests/shadow-harness.html
    tests/edge-content-harness.html
    tests/snapshot-harness.html
    tests/snapshot-style.css
    tests/storage-harness.html
    tests/reflib.test.js

Do not mix Reflib code into the production Itera protocol extension in
`extension/` unless the user explicitly asks for integration work.

## Product boundary

Reflib is a DOM-aware reference clipper:

- select a page element;
- navigate to its parent and back;
- record the unique HTML states produced while interacting with an element;
- replay recorded transitions from safe user events without executing source-page scripts;
- save one safe full-page capsule and compact selected-element patches;
- keep heavy capsules in IndexedDB and only the reference index in extension storage;
- render the full page in memory while clipping the canvas to the selected element;
- browse saved references in a fullscreen library.

The PoC is intentionally offline-first and has no AI dependency.

## Validation

After editing JavaScript in this folder, run:

    node --check reflib/background.js
    node --check reflib/content.js
    node --check reflib/popup.js
    node --check reflib/library.js
    node --check reflib/reference-schema.js
    node --check reflib/render-snapshot.js
    node --check reflib/lucide-icons.js
    node --test reflib/tests/reflib.test.js

Changing files in this folder requires reloading the unpacked Reflib extension
in Chrome.
