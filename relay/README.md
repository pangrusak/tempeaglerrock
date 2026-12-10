# Cronus network relay

This standalone Node.js service exposes the Cronus WebSocket and HTTP bridges.

## WebSocket transports

- \`/__cronus/ws\`: first frame is UTF-8 JSON \`{"url":"wss://...","headers":{...}}\`; later text/binary frames are forwarded to the validated upstream WebSocket.
- \`/__cronus/udp?host=server.example&port=19132\`: destination metadata is supplied in the WebSocket URL, then every WebSocket message is a raw binary datagram. The relay resolves and pins a public IPv4 address, opens a connected UDP socket to the selected port, and forwards datagrams without modifying packet bytes. The legacy first-frame JSON setup is still accepted when the URL has no destination query parameters.

UDP destinations must resolve only to public IPv4 addresses. Datagram size, queue size, idle timeout, and per-session packet/byte rate limits remain enforced.

**Guest-glue patch required:** the recovered Cronus WASM glue currently opens \`/__cronus/udp\` and sends raw binary frames immediately. The browser glue must append the game-provided destination when constructing the relay URL. The packaged guest does not yet contain that patch, so this relay change alone does not establish that multiplayer works end-to-end.

## HTTP and DNS

- \`POST /__cronus/http\` proxies the guest's HTTP ABI. Upstream redirects are not automatically followed. The launcher adds `x-cronus-session` so NetherNet signaling diagnostics can be correlated with that runtime's DNS and UDP activity without logging the session ID.
- \`GET /__cronus/dns\` returns filtered IPv4 DNS answers for the confirmed synchronous DNS ABI.
- \`GET /healthz\` returns \`ok\`.

## Configuration

All destination/origin variables accept comma-separated values. A literal \`*\` means any value for that policy.

| Variable | Default | Purpose |
|---|---|---|
| \`CRONUS_ALLOWED_ORIGINS\` | \`https://eaglerrock.vercel.app\` | Browser origins; legacy alias for CORS |
| \`CRONUS_CORS_ORIGINS\` | value of \`CRONUS_ALLOWED_ORIGINS\` | Preferred browser-origin variable |
| \`CRONUS_WS_ALLOWED_HOSTS\` | empty | Upstream WebSocket hostnames |
| \`CRONUS_HTTP_ALLOWED_HOSTS\` | WS host list | HTTP/HTTPS destination hostnames |
| \`CRONUS_UDP_ALLOWED_HOSTS\` | \`*\` | UDP destination hostnames |
| \`CRONUS_UDP_ALLOWED_PORTS\` | \`19132\` | UDP destination ports |

To enable unrestricted destination matching for the proxy, set the relevant host/origin variables to \`*\`. Set \`CRONUS_UDP_ALLOWED_PORTS=*\` only if servers on non-default UDP ports are needed. UDP private/reserved IPv4 destinations remain blocked.

## Tests

From \`relay/\`:

\`\`\`sh
npm install
npm test
npm start
\`\`\`

## Cronus UDP guest integration

The packaged guest opens /__cronus/udp with no destination fields and sends raw binary datagrams immediately. The launcher now gives each runtime a random session ID, includes it in both /__cronus/dns and the UDP WebSocket URL, and the relay binds the latest successful guest DNS result to that session. The UDP bridge waits for the first raw datagram, then connects to the DNS-resolved public IPv4 address. This avoids inventing a setup packet the guest never sends.

The current guest ABI does not provide the destination port to the browser glue, so the relay uses CRONUS_UDP_DEFAULT_PORT (default 19132). A custom per-server port is not yet available through this ABI. DNS responses now include CORS headers so cross-origin synchronous guest DNS lookups can read them.


NetherNet signaling diagnostics recognize `GET /v1/join` and `POST /v1/join/:networkId`. They log HTTP status, server metadata fields, SDP candidate counts/types/ports, fingerprint counts, and data-channel media markers. They do not log NetworkIDs, SDP bodies, identity assertions, or candidate IP addresses.


## NetherNet candidate routing

When a valid runtime session performs POST /v1/join/:networkId with an SDP offer, the relay marks that session as awaiting the signaling answer. It parses UDP ICE candidates from a successful SDP answer and selects the highest-priority public IPv4 candidate. For HTTPS signaling, the TLS-authenticated endpoint may advertise a different public candidate IP. For plaintext HTTP, the candidate must match the signaling hostname's DNS results unless that hostname is explicitly listed in CRONUS_UDP_ALLOWED_HOSTS (not just covered by `*`). The session's UDP bridge then uses that candidate's advertised port. Candidate ports are admitted only through this validated signaling path; ordinary DNS/RakNet traffic continues to use the configured port policy and defaults to 19132.

This is deliberately a partial transport step, not a claim of complete NetherNet support. The current guest UDP ABI still exposes one opaque datagram stream. Full compatibility also requires verifying that the guest produces a reachable client ICE candidate and correctly implements NetherNet's two data channels and message framing. If no safe server candidate matches the signaling hostname, the relay falls back to the existing DNS destination and port 19132.
