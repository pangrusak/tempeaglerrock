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
- Browser integration now matches the confirmed glue: `/__cronus/udp` is accepted only when `CRONUS_UPSTREAM_URL` is set, and raw guest frames are forwarded to that fixed, validated WS upstream. `/__cronus/ws` retains the explicit setup handshake.

## UDP investigation (2026-12-07)

- The preserved branch contains `cronus.pak` and `reports/wasm-module-inventory.json`; the inventory records `code/cronus_boot.wasm` as a 39,473,499-byte packed entry.
- There is no extracted `cronus_boot.wasm`, `.wat`, disassembly, source map, or guest networking source in the repository or the preserved feature workspace. The package index/inventory identifies the binary but does not expose its callsites or wire format.
- `index.html` contains the host-side proxy base selection and HTTP range/fetch paths, plus the diagnostic POST endpoint. It contains no UDP socket creation, destination-address/port serialization, datagram framing, or receive-address handling.
- Therefore the following required facts remain unproven: the guest UDP open/send callsites; where destination IP and port originate; whether a control message or first-packet handshake exists; the response/source-address format; and whether one guest handle can target multiple peers.

### Newly located WAT evidence

The extracted artifact was found in the earlier analysis workspace at `referenced-chatgpt-conversation-this-is-an-2/work/cronus-analysis/cronus_boot.wat` (with the matching `cronus_boot.wasm`). Its embedded host glue establishes the browser-side framing precisely:

- The UDP-open glue creates `new WebSocket(new URL(scriptDirectory + '__cronus/udp', location.href))`, switches `https:` to `wss:`, and sets `binaryType = 'arraybuffer'`.
- It stores the supplied numeric handle locally, queues outgoing `Uint8Array` values until `onopen`, and forwards each queued value as a raw binary WebSocket message.
- The send glue has only `(handle, ptr, len)`; it slices exactly those bytes and calls `sock.send(b)` when the socket is open. It does not parse or prepend an address, port, opcode, length, or handshake.
- The receive glue converts each binary WebSocket message to a WASM buffer and calls `_cronus_udp_event(handle, ptr, len)`. It does not expose a source address or port.
- The close glue closes the WebSocket and calls `_cronus_udp_free(handle)`.

This proves the guest-to-relay transport framing is raw binary WebSocket forwarding, but it does not prove the relay's upstream UDP destination. The WAT evidence therefore still does not authorize an arbitrary-destination UDP implementation or an invented control packet.

No UDP implementation is safe to add until an extracted binary/WAT or an equivalent runtime capture establishes those facts. In particular, binary WebSocket forwarding cannot be treated as proof of a UDP protocol.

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
