# Cronus WebSocket relay

This is a standalone persistent service for the established Cronus WebSocket ABI. A client connects to `/__cronus/ws`, sends one UTF-8 JSON setup message `{ "url": "wss://...", "headers": { ... } }`, then sends text or binary frames. The relay forwards frames in both directions and mirrors upstream close lifecycle.

Destinations are restricted to `ws:`/`wss:` URLs without credentials, paths, queries, or fragments. DNS results are checked and loopback, private, link-local, unspecified, and metadata-range addresses are rejected. Headers are allowlisted and CR/LF/NUL injection is rejected. Payload, queue, setup, and timeout caps are enforced.

Run with `npm install` then `npm start`. This package deliberately contains no UDP endpoint: the guest-side destination protocol was not established from the available artifacts, so implementing it would invent behavior.
