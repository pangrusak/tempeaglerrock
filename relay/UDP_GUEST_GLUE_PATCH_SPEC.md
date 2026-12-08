# Cronus UDP relay guest-glue patch spec (not applied)

Do **not** modify packaged WASM. Apply this only in the guest glue source that owns network socket creation (the Emscripten/SDL web runtime layer that currently opens WebSockets for Cronus networking).

## Goal
Route Bedrock/UDP-style datagram sockets through the relay while preserving raw binary datagrams.

## Required URL contract
For a UDP destination `(host, port)` chosen by the guest:

```js
const relayBase = (globalThis.CRONUS_UDP_RELAY_URL || "wss://<DEPLOYED_RELAY_HOST>/__cronus/udp").replace(/\/$/, "");
const url = `${relayBase}?host=${encodeURIComponent(host)}&port=${encodeURIComponent(String(port))}`;
const ws = new WebSocket(url);
ws.binaryType = "arraybuffer"; // or "blob" only if existing code already normalizes; prefer arraybuffer
```

Rules:
- Append `host` and `port` as query params exactly once.
- `host` must be the server hostname (not an IP literal, not a URL, not user-freeform text without validation).
- `port` must be the numeric UDP port (Bedrock default 19132 when absent).
- Do not send a JSON setup frame.
- Send/receive only raw binary datagrams (Uint8Array/ArrayBuffer).
- Keep existing WS/TCP relay path (`/__cronus/ws` + JSON setup) unchanged.

## Where to patch (source-level)
1. **Socket config surface** (where relay base URL is read):
   - Add `CRONUS_UDP_RELAY_URL` (or equivalent existing config object field) alongside existing Cronus relay config.
   - Default should be unset/disabled unless explicitly configured by deployment.

2. **UDP socket constructor/connect path** (the code path used for Bedrock/RakNet datagrams):
   - Before: creates native/packet socket or direct UDP abstraction.
   - After: when relay mode is enabled for UDP, create `new WebSocket(buildCronusUdpRelayUrl(host, port))`.
   - Set `binaryType = "arraybuffer"`.
   - Mark socket as "open" only on `ws.onopen`.

3. **Send path**:
   - If payload is ArrayBuffer/Uint8Array, send as-is.
   - Do not JSON-wrap, base64-wrap, or prefix metadata.

4. **Receive path**:
   - On `ws.onmessage`, forward `event.data` bytes to the existing UDP receive queue unchanged.
   - Preserve packet boundaries (one WS binary message == one UDP datagram).

5. **Close/error path**:
   - Map `ws.onclose`/`ws.onerror` to existing socket-close/error behavior.
   - Ensure queued buffers/timers are released (no leaks on reconnect).

## Suggested helper (exact shape)
```js
function buildCronusUdpRelayUrl(relayBase, host, port) {
  const base = String(relayBase || "").trim();
  if (!base) throw new Error("Cronus UDP relay URL not configured");
  const u = new URL(base);
  if (u.protocol !== "wss:" && u.protocol !== "ws:") throw new Error("Cronus UDP relay URL must be ws(s)");
  // preserve configured path; default expected path is /__cronus/udp
  u.searchParams.set("host", String(host));
  u.searchParams.set("port", String(Number(port)));
  return u.toString();
}
```

## Integration note
- Server-side validation is authoritative: invalid host/port, non-allowlisted host, or non-public/non-IPv4 DNS answers will be rejected before UDP socket open.
- Relay enforces binary-only datagrams and max datagram size (1400 bytes). Guest should surface send errors cleanly.
- This spec does not claim Bedrock multiplayer works end-to-end; it only defines the relay contract the guest must use.
