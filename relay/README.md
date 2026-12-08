# Cronus network relay

This standalone Node.js service exposes the confirmed Cronus WebSocket and HTTP bridges.

## WebSocket transports

- `/__cronus/ws`: first frame is UTF-8 JSON `{"url":"wss://...","headers":{...}}`; later text/binary frames are forwarded to the validated upstream WebSocket.
- `/__cronus/udp?host=server.example&port=19132`: destination metadata is supplied in the WebSocket URL, then every WebSocket message is a raw binary datagram. The relay resolves and pins a public IPv4 address, opens a connected UDP socket to port 19132, then forwards each binary WebSocket message as one UDP datagram and each UDP response as one binary WebSocket message. Datagram bytes are not modified, so RakNet packet contents pass through transparently. The legacy first-frame JSON setup is still accepted when the URL has no destination query parameters.

The UDP bridge currently accepts only public IPv4 destinations on UDP port 19132. It rejects private/reserved addresses, limits datagrams to 1492 bytes, bounds the setup queue, and applies per-session packet/byte rate limits. WebSocket origins are checked against `CRONUS_CORS_ORIGINS` when an Origin header is present.

**Guest-glue patch required:** the recovered Cronus WASM glue currently opens `/__cronus/udp` and sends raw binary frames immediately. The browser glue must append the game-provided destination when constructing the relay URL, for example `new URL(scriptDirectory + '__cronus/udp?host=' + encodeURIComponent(host) + '&port=' + encodeURIComponent(port), location.href)`. The relay then preserves the raw binary ABI. The packaged guest currently does not contain this patch, so multiplayer is not claimed until a rebuilt client supplies the destination and a real public Bedrock connection succeeds.

## HTTP and DNS

- `POST /__cronus/http` proxies the guest's HTTP ABI. The destination policy permits the configured allowlist, trusted Microsoft service domains, the observed Minecraft discovery hosts, and HTTP requests on port 19132.
- `GET /__cronus/dns` returns filtered IPv4 DNS answers for the confirmed synchronous DNS ABI.
- `GET /healthz` returns `ok`.

## Configuration and tests

`CRONUS_CORS_ORIGINS` is a comma-separated list of exact browser origins; it defaults to `https://eaglerrock.vercel.app`. `CRONUS_WS_ALLOWED_HOSTS` remains a comma-separated exact-host allowlist for the separate WebSocket-to-WebSocket route. UDP destinations are supplied per connection and are validated as public IPv4 addresses on port 19132.

From `relay/`:

```sh
npm install
npm test
npm start
```
