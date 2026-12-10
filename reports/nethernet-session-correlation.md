# NetherNet session correlation

## Production symptom

A BagelSMP connection attempt reached the Railway relay and completed the HTTPS
NetherNet signaling exchange. The relay received an SDP answer containing ICE
candidates, but its signaling log reported `sessionValid: false`. The UDP
bridge therefore fell back to the DNS-resolved host and default Bedrock port
instead of using the authorized candidate from the signaling response.

## Session handoff fix

The launcher creates one UUID for each runtime session and embeds that exact
value in all three generated network bridges:

- UDP WebSocket URL: `/__cronus/udp?session=<uuid>`
- DNS request URL: `/__cronus/dns?...&session=<uuid>`
- HTTP signaling: both the `x-cronus-session` transport header and an
  `x-cronus-session: <uuid>` line inside the base64-encoded
  `x-cronus-headers` block.

The encoded-header copy is a fallback for XHR/runtime paths where the custom
transport header is not preserved. The relay extracts it case-insensitively,
rejects conflicting transport and embedded IDs, and removes the internal
header before forwarding the guest request upstream. NetherNet signaling then
uses the recovered session to associate the SDP ICE candidate with the
matching UDP socket. Logs record only whether the ID was valid and which
transport carried it; the UUID itself is never logged.

The launcher and service-worker SHA-256/byte-count metadata are updated
together so the new launcher can be stored by the offline shell cache.

## Verification status

Automated regression coverage checks that the encoded session is recovered,
is not forwarded to the upstream server, and is used for both signaling
callbacks. Launcher tests also check that the generated inline bridge parses
and that the service-worker integrity metadata matches `index.html`.

A successful live multiplayer join is **not yet confirmed**. The next live
check is to verify that Railway logs show:

1. `http.upstream_start` for NetherNet signaling with
   `sessionValid: true` and `sessionSource: encoded-header-block` (or
   `transport-header`);
2. `udp.nethernet_candidate_pinned` for the same runtime session; and
3. non-zero `udp.inboundPackets` before the socket closes.
