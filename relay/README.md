# Cronus WebSocket/UDP relay

This is a standalone persistent relay for the confirmed Cronus WebSocket ABI and a minimal UDP datagram ABI.

## WebSocket (`/__cronus/ws`)

Client connects to `/__cronus/ws`, sends one UTF-8 JSON setup message `{ "url": "wss://...", "headers": { ... } }`, then sends text or binary frames. The relay forwards frames in both directions and mirrors upstream close lifecycle.

WebSocket destination validation is fail-closed unless `CRONUS_WS_ALLOWED_HOSTS` contains exact destination hostnames. Destinations must be `ws:`/`wss:`, no credentials/fragment, allowlisted, and resolve only to public addresses. The selected address is pinned for the upstream connection to prevent DNS rebinding. Request headers are allowlisted and CR/LF/NUL injection is rejected.

## UDP (`/__cronus/udp?host=<hostname>&port=<port>`)

Client connects to `wss://<relay>/__cronus/udp?host=<hostname>&port=<port>`. The relay validates and normalizes hostname/port before opening any UDP socket. The hostname must be an allowlisted exact hostname (no IP literals in the public contract; no credentials/path tricks), the port must be in the configured UDP port allowlist (defaults to `19132`; custom Bedrock ports can be explicitly added with `CRONUS_UDP_ALLOWED_PORTS`), and DNS answers must be public IPv4 only. The selected IPv4 address is pinned by connecting the UDP socket to that address to prevent DNS rebinding on later sends.

After connect, WebSocket messages are raw binary datagrams in both directions only. Text frames are rejected. No JSON setup frame is used on the UDP route. Datagram size, idle timeout, setup timeout, origin checks (when configured), and per-IP upgrade rate limits are enforced. Sockets are closed on client close/error/timeout.

UDP is fail-closed unless `CRONUS_UDP_ALLOWED_HOSTS` contains exact destination hostnames.

## Security configuration

```sh
CRONUS_WS_ALLOWED_HOSTS=play.example.net \
CRONUS_UDP_ALLOWED_HOSTS=play.example.net \
CRONUS_UDP_ALLOWED_PORTS=19132,19133 \
CRONUS_ALLOWED_ORIGINS=https://your-game-host.example \
CRONUS_RATE_MAX=60 \
CRONUS_RATE_WINDOW_MS=60000 \
npm start
```

`CRONUS_ALLOWED_ORIGINS` defaults to `https://eaglerrock.vercel.app`; only listed origins may use WebSocket upgrades or the HTTP CORS route. Existing HTTP and WS routes remain intact.

## Run and test

```sh
npm install
npm test
npm start
```

The tests cover WS/HTTP policy and transport behavior, UDP destination validation (valid host/port, invalid hostname/port, private/reserved/non-public DNS answers), UDP binary forwarding, and cleanup.
