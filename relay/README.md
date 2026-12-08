# Cronus WebSocket relay

This is a standalone persistent service for the confirmed Cronus WebSocket ABI. A client connects to `/__cronus/ws`, sends one UTF-8 JSON setup message `{ "url": "wss://...", "headers": { ... } }`, then sends text or binary frames. The relay forwards frames in both directions and mirrors upstream close lifecycle.

The browser's configured `proxy` base connects to `/__cronus/udp` using raw text or binary WebSocket frames. Set `CRONUS_UPSTREAM_URL` to the fixed upstream WebSocket destination; this endpoint does not implement UDP datagram transport. For the HTTP bridge, the service accepts `POST /__cronus/http` and answers CORS preflight requests (`OPTIONS`) for the exact origins in `CRONUS_CORS_ORIGINS`. The default browser origin is `https://eaglerrock.vercel.app`; override it with a comma-separated exact-origin list when needed. `GET /healthz` returns `ok` for deployment health checks.

## Security configuration

The relay fails closed unless `CRONUS_WS_ALLOWED_HOSTS` contains one or more exact destination hostnames, comma-separated. For example:

```sh
CRONUS_WS_ALLOWED_HOSTS=play.example.net,ws.example.org npm start
```

Entries are exact hostnames, not suffixes or wildcards. Do not add broad domains or user-controlled values. Both endpoints require a destination that uses `ws:` or `wss:`, has no credentials or fragment, and matches an allowlist entry. Paths and query strings are preserved for upstream protocols. DNS answers are checked for non-public addresses, then the selected public address is pinned into the outbound connection to prevent a second DNS lookup from rebinding the destination. Request headers are allowlisted and CR/LF/NUL injection is rejected.

Frame, queue, setup, connection, and idle timeouts are bounded. This relay is not deployed or wired into Vercel by this package.

## Run and test

```sh
npm install
CRONUS_WS_ALLOWED_HOSTS=play.example.net CRONUS_UPSTREAM_URL=wss://play.example.net npm start
npm test
```

The test suite includes a local WebSocket integration test that exercises the relay's real `ws` transport in both directions with text and binary frames, upstream close-code/reason propagation, and the setup timeout. That test injects a loopback destination validator only at the internal test seam; production requests still use the strict DNS and hostname policy above.

The `/__cronus/udp` path only forwards raw WebSocket frames to an operator-configured WebSocket destination; it does not relay UDP datagrams. HTTP, Xbox, and DNS routes are also not implemented; they require verified guest request formats and narrow service-specific host allowlists.
