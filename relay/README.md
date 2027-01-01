# Cronus network relay

This standalone Node.js service exposes the Cronus WebSocket and HTTP bridges.

## WebSocket transports

- \`/__cronus/ws\`: first frame is UTF-8 JSON \`{"url":"wss://...","headers":{...}}\`; later text/binary frames are forwarded to the validated upstream WebSocket.
- \`/__cronus/udp?host=server.example&port=19132\`: destination metadata is supplied in the WebSocket URL, then every WebSocket message is a raw binary datagram. The relay resolves and pins a public IPv4 address, opens a connected UDP socket to the selected port, and forwards datagrams without modifying packet bytes, except for the RakNet MTU clamp below. The legacy first-frame JSON setup is still accepted when the URL has no destination query parameters.

UDP destinations must resolve only to public IPv4 addresses. Datagram size, queue size, idle timeout, and per-session packet/byte rate limits remain enforced.

Some hosts (Railway included) drop UDP datagrams larger than about 1280 bytes. RakNet learns the session MTU from the size of Open Connection Request 1 (`0x05`) and 2 (`0x07`), so the relay clamps those two padded discovery packets to 1200 bytes. The server then answers with a smaller MTU and the client uses it for the rest of the session. Other datagrams are not changed.

**Guest-glue patch required:** the recovered Cronus WASM glue currently opens \`/__cronus/udp\` and sends raw binary frames immediately. The browser glue must append the game-provided destination when constructing the relay URL. The packaged guest does not yet contain that patch, so this relay change alone does not establish that multiplayer works end-to-end.

## Microsoft account login

The guest signs in with a Microsoft account through the HTTP bridge. It first asks
`login.microsoftonline.com` for a device code, then exchanges that code at
`login.microsoftonline.com` or `login.live.com`, then asks Xbox Live for a token and
sends the Bedrock login chain to `multiplayer.minecraft.net`. These three hosts are always
allowed, so no allowlist entry is needed for sign-in.

The launcher shows the device code in its own dialog (`#signin`). The game continues by
itself after the user signs in. Sign-in still needs the proxy: a page opened with
`proxy=` has no network and shows the game's "Failed to login" dialog.

## HTTP and DNS

- \`POST /__cronus/http\` proxies the guest's HTTP ABI. Upstream redirects are not automatically followed. The launcher adds `x-cronus-session` so NetherNet signaling diagnostics can be correlated with that runtime's DNS and UDP activity without logging the session ID.
- \`GET /__cronus/dns\` returns filtered IPv4 DNS answers for the confirmed synchronous DNS ABI.
- \`GET /healthz\` returns \`ok\`.

## Configuration

All destination/origin variables accept comma-separated values. A literal \`*\` means any value for that policy.

| Variable | Default | Purpose |
|---|---|---|
| \`CRONUS_ALLOWED_ORIGINS\` | \`*\` | Browser origins; legacy alias for CORS |
| \`CRONUS_CORS_ORIGINS\` | value of \`CRONUS_ALLOWED_ORIGINS\` | Preferred browser-origin variable |
| \`CRONUS_WS_ALLOWED_HOSTS\` | empty | Upstream WebSocket hostnames |
| \`CRONUS_HTTP_ALLOWED_HOSTS\` | WS host list | HTTP/HTTPS destination hostnames |
| \`CRONUS_UDP_ALLOWED_HOSTS\` | \`*\` | UDP destination hostnames |
| \`CRONUS_UDP_ALLOWED_PORTS\` | \`19132\` | UDP destination ports |
| \`CRONUS_UDP_PUBLIC_HOST\` | unset | Public IPv4 address or hostname for inbound NetherNet ICE traffic |
| \`CRONUS_UDP_PUBLIC_PORT\` | unset | One public UDP port for a single concurrent session (legacy setting) |
| \`CRONUS_UDP_PUBLIC_PORT_START\` | unset | First UDP port in the per-session ingress allocation range |
| \`CRONUS_UDP_PUBLIC_PORT_END\` | unset | Last UDP port in the per-session ingress allocation range |
| \`CRONUS_UDP_BIND_HOST\` | \`0.0.0.0\` | Local interface for the public UDP listener |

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


## NetherNet transport

When a valid runtime session performs POST /v1/join/:networkId with an SDP offer, the relay marks that session as awaiting the signaling answer. It parses UDP ICE candidates from a successful SDP answer and selects the highest-priority public IPv4 candidate. For HTTPS signaling, the TLS-authenticated endpoint may advertise a different public candidate IP. For plaintext HTTP, the candidate must match the signaling hostname's DNS results unless that hostname is explicitly listed in CRONUS_UDP_ALLOWED_HOSTS (not just covered by `*`).

The packaged native client includes a NetherNet transport and WebRTC implementation alongside RakNet. For a session with a validated NetherNet SDP answer, the UDP bridge forwards traffic to the advertised ICE candidate port. A RakNet-looking packet does not change that destination: this bridge does not translate between transports.

Public ICE ingress requires \`CRONUS_UDP_PUBLIC_HOST\`, a public UDP port or port range, and a host that allows inbound UDP. The relay allocates one bound UDP port per runtime session, replaces that client's private host candidate with the public relay endpoint, forwards outgoing datagrams to the signaled server candidate, and returns packets from that server to the matching guest WebSocket. For 20 concurrent players, allow a range with at least 20 ports and some headroom, such as 30000–30063. Railway's public networking supports HTTP and TCP but not inbound UDP, so run the relay on a UDP-capable VPS and set the public host and port range there.

On a local Windows host, `npm run start:public` discovers the public IPv4 address and enables UPnP mapping for each allocated ingress port. The router must support and have UPnP enabled, and Windows Firewall must allow the chosen UDP range. Routers without UPnP can use manual port forwarding; pass `-DisableUpnp` to the PowerShell launcher in that case. UPnP cannot bypass CGNAT or another upstream NAT that does not forward the mappings.

The relay does not terminate ICE, DTLS or SCTP. NetherNet guest frames begin with a four-byte IPv4 endpoint and a two-byte network-order UDP port; the relay validates that port against the authenticated SDP candidates and removes the six-byte header before sending the unchanged datagram. For server-to-guest delivery, it prepends the server packet's source endpoint in the same format. These headers are required by the guest UDP ABI: raw packets in either direction would be misread as endpoint metadata. The authenticated NetherNet path allows up to 2,048 packets and 2 MiB per second per session for media bursts; the configured legacy UDP path retains its lower limits. If no safe server candidate matches the signaling hostname, the relay falls back to the existing DNS destination and port 19132.
