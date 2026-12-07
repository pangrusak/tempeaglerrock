# Cronus networking relay implementation

## Implemented

- `relay/` standalone Node.js service for the confirmed `/__cronus/ws` ABI.
- First client message is the established JSON `{url, headers}` handshake.
- Text and binary frames are forwarded in both directions.
- Upstream close/error lifecycle is mapped to the client connection.
- `ws`/`wss`-only destination validation with no credentials, path, query, or fragment.
- DNS resolution checks reject loopback, private, link-local, unspecified, and metadata-range addresses.
- Header allowlist and CR/LF/NUL sanitization.
- Setup, frame, queue, payload, and connection timeout limits.
- Tests for destination and header policy; syntax and package test suite pass.

## Not implemented

- No UDP relay was added. The available repository evidence contains the host-side UDP wrapper ABI but does not establish how the guest supplies destination address and port, whether a control packet exists, or whether one socket may target multiple peers. The repository reports and embedded package index identify `cronus_boot.wasm` inside `cronus.pak`, but no guest-side call-site disassembly or `.wat` artifact is present in the checkout to answer those questions.
- No Vercel configuration or production deployment was changed. Current Vercel materials describe inbound WebSockets on Fluid Compute, but connection lifetime remains bounded by function limits and does not provide the required durable arbitrary-destination outbound bridge; the relay is consequently packaged as a standalone service.

## Verification

From `relay/`:

```text
npm test       # 3 passing tests
node --check src/proxy.js
node --check src/server.js
```

The package assets and existing API route were preserved.
