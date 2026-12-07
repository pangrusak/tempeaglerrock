# Cronus WebSocket relay

This is a standalone persistent service for the established Cronus WebSocket ABI. For the browser's configured `proxy` base, set `CRONUS_UPSTREAM_URL=wss://...` and connect to `/__cronus/udp`; that endpoint accepts the guest's raw text or binary frames without a setup packet. `/__cronus/ws` remains available for clients that send one UTF-8 JSON setup message `{ "url": "wss://...", "headers": { ... } }`.

Destinations are restricted to `ws:`/`wss:` URLs without credentials, paths, queries, or fragments. DNS results are checked and loopback, private, link-local, unspecified, and metadata-range addresses are rejected. Headers are allowlisted and CR/LF/NUL injection is rejected. Payload, queue, setup, and timeout caps are enforced.

Run with `npm install`, `CRONUS_UPSTREAM_URL=wss://... npm start`. The fixed upstream is operator configuration, not a guest-supplied UDP destination; the package still contains no UDP datagram implementation.
