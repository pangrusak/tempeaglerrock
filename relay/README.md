# Cronus WebSocket relay

This is a standalone persistent service for the confirmed Cronus WebSocket ABI. A client connects to `/__cronus/ws`, sends one UTF-8 JSON setup message `{ "url": "wss://...", "headers": { ... } }`, then sends text or binary frames. The relay forwards frames in both directions and mirrors upstream close lifecycle.

## Security configuration

The relay fails closed unless `CRONUS_WS_ALLOWED_HOSTS` contains one or more exact destination hostnames, comma-separated. For example:

```sh
CRONUS_WS_ALLOWED_HOSTS=play.example.net,ws.example.org npm start
```

Entries are exact hostnames, not suffixes or wildcards. Do not add broad domains or user-controlled values. Each destination must use `ws:` or `wss:`, have no credentials or fragment, and match an allowlist entry. Paths and query strings are preserved for upstream protocols. DNS answers are checked for non-public addresses, then the selected public address is pinned into the outbound connection to prevent a second DNS lookup from rebinding the destination. Request headers are allowlisted and CR/LF/NUL injection is rejected.

Frame, queue, setup, connection, and idle timeouts are bounded. This relay is not deployed or wired into Vercel by this package.

## Run and test

```sh
npm install
npm test
npm start
```

The test suite includes a local WebSocket integration test that exercises the relay's real `ws` transport in both directions with text and binary frames, upstream close-code/reason propagation, and the setup timeout. That test injects a loopback destination validator only at the internal test seam; production requests still use the strict DNS and hostname policy above.

No UDP endpoint is included. The guest-side UDP destination and datagram protocol has not been established from the available artifacts, so implementing it would invent behavior. HTTP, Xbox, and DNS routes are also not implemented yet; they require verified guest request formats and narrow service-specific host allowlists.
