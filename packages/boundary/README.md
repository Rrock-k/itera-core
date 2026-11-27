# @itera/boundary

Explicit system boundary contracts for Itera.

Goal:

    architecture from contracts, verified by code usage

Current scope:

- `extension-next` frontend ↔ Server / Gate
- runtime architecture boundaries
- generated architecture model
- raw transport scanner

Run:

    pnpm boundary:test
    pnpm boundary:architecture
    pnpm boundary:lint
    pnpm boundary:lint:strict

The generator writes the single architecture source of truth:

    .itera/architecture.json

The scanner writes:

    .itera/boundary-transport-report.json

`boundary:lint` is report-only while current transport debt is being removed.

`boundary:lint:strict` exits non-zero when raw cross-boundary transports are found outside allowed adapter paths.

The package has no runtime dependencies and uses the small schema descriptors from `schemas.js`.

## Allowed raw transport locations

Raw transport code should eventually live only in boundary transport adapters, for example:

    packages/boundary/transports/http.js
    packages/boundary/transports/websocket.js
    packages/boundary/transports/chrome-runtime.js
    packages/boundary/transports/post-message.js

Current active transport debt is in `extension-next` and server code. The scanner keeps that debt visible until those calls move behind explicit adapters.
