import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import {createHmac, timingSafeEqual} from 'node:crypto';

const MAX_HOST_LENGTH = 253;
const MAX_DATAGRAM_BYTES = 1492;
const MAX_QUEUE_FRAMES = 128;
const MAX_QUEUE_BYTES = 256 * 1024;
const CONNECT_TIMEOUT_MS = 20000;
const IDLE_TIMEOUT_MS = 120000;
const RATE_WINDOW_MS = 1000;
const MAX_PACKETS_PER_WINDOW = 256;
const MAX_BYTES_PER_WINDOW = 256 * 1024;
const MAX_NETHERNET_PACKETS_PER_WINDOW = 2048;
const MAX_NETHERNET_BYTES_PER_WINDOW = 2 * 1024 * 1024;
// Railway and some tunnels drop UDP datagrams larger than about 1280 bytes. RakNet learns
// the session MTU from the size of Open Connection Request 1 and 2, so clamp those padded
// discovery packets. The server then answers with the smaller MTU and the client uses it.
const RAKNET_MTU_CLAMP = 1200;
const RAKNET_OPEN_CONNECTION_REQUEST_1 = 0x05;
const RAKNET_OPEN_CONNECTION_REQUEST_2 = 0x07;

function normalizeHost(value) {
  return String(value).toLowerCase().replace(/\.$/, '');
}

function validHostname(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_HOST_LENGTH) return false;
  if (net.isIPv4(value)) return true;
  if (net.isIP(value) !== 0 || /[^a-zA-Z0-9.-]/.test(value)) return false;
  return value.split('.').every(label =>
    label.length >= 1 && label.length <= 63 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)
  );
}

function isPublicIPv4(address) {
  if (!net.isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function clampRakNetMtu(bytes, limit = RAKNET_MTU_CLAMP) {
  if (bytes.length <= limit) return bytes;
  if (bytes[0] !== RAKNET_OPEN_CONNECTION_REQUEST_1 && bytes[0] !== RAKNET_OPEN_CONNECTION_REQUEST_2) return bytes;
  return bytes.subarray(0, limit);
}

// Classify a datagram from its first bytes so the logs show what protocol the server
// is (or is not) answering. Only lengths, first bytes and STUN header fields are logged;
// payloads are never logged.
export function describeDatagram(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const info = {bytes: buf.length, first: buf.length ? buf[0].toString(16).padStart(2, '0') : null};
  if (buf.length >= 20 && (buf[0] & 0xc0) === 0 && buf.readUInt32BE(4) === 0x2112a442) {
    info.kind = 'stun';
    info.stunType = '0x' + buf.readUInt16BE(0).toString(16).padStart(4, '0');
    info.stunTxid = buf.subarray(8, 20).toString('hex');
  } else if (buf.length >= 13 && buf[0] >= 20 && buf[0] <= 63 && buf[1] === 0xfe && (buf[2] === 0xfd || buf[2] === 0xff)) {
    info.kind = 'dtls';
    info.dtlsType = buf[0];
  } else if (buf.length && (buf[0] === 0x01 || buf[0] === 0x02 || buf[0] === 0x1c || buf[0] === 0x05 || buf[0] === 0x06 || buf[0] === 0x07 || buf[0] === 0x80 || buf[0] === 0x84)) {
    info.kind = 'raknet-or-game';
  } else {
    info.kind = 'other';
  }
  return info;
}

function inspectStunBindingRequest(bytes, clientIceUfrag, clientIcePassword) {
  const packet = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (packet.length < 20 || packet.readUInt16BE(0) !== 0x0001 || packet.readUInt32BE(4) !== 0x2112a442) return null;
  const end = Math.min(packet.length, 20 + packet.readUInt16BE(2));
  let username = '';
  let hasMessageIntegrity = false;
  let integrityOffset = -1;
  let integrityValue;
  let useCandidate = false;
  let role = 'none';
  for (let offset = 20; offset + 4 <= end;) {
    const type = packet.readUInt16BE(offset);
    const length = packet.readUInt16BE(offset + 2);
    const valueStart = offset + 4;
    const valueEnd = valueStart + length;
    if (valueEnd > end) break;
    if (type === 0x0006) username = packet.toString('utf8', valueStart, valueEnd);
    else if (type === 0x0008 || type === 0x001c) {
      hasMessageIntegrity = true;
      if (type === 0x0008 && length === 20) {
        integrityOffset = offset;
        integrityValue = packet.subarray(valueStart, valueEnd);
      }
    }
    else if (type === 0x0025) useCandidate = true;
    else if (type === 0x8029) role = 'controlled';
    else if (type === 0x802a) role = 'controlling';
    offset = valueStart + ((length + 3) & ~3);
  }
  const usernameParts = username.split(':');
  let messageIntegrityValid = null;
  if (integrityOffset >= 20 && clientIcePassword) {
    const integrityInput = Buffer.from(packet.subarray(0, integrityOffset));
    integrityInput.writeUInt16BE(integrityOffset + 24 - 20, 2);
    const expected = createHmac('sha1', clientIcePassword).update(integrityInput).digest();
    messageIntegrityValid = timingSafeEqual(expected, integrityValue);
  }
  return {
    usernamePresent: Boolean(username),
    usernameContainsClientUfrag: Boolean(clientIceUfrag && usernameParts.includes(clientIceUfrag)),
    usernameParts: usernameParts.length,
    hasMessageIntegrity,
    messageIntegrityValid,
    useCandidate,
    role
  };
}

function decodeGuestUdpFrame(frame) {
  if (frame.length < 6) return null;
  const address = `${frame[0]}.${frame[1]}.${frame[2]}.${frame[3]}`;
  const port = frame.readUInt16BE(4);
  if (!net.isIPv4(address) || port < 1) return null;
  return {address, port, payload: frame.subarray(6)};
}

const PACKET_LOG_LIMIT = 12;

export async function resolveUdpTarget({host, port, address}, lookup = dns.lookup, {allowedHosts = ['*'], allowedPorts = ['19132']} = {}) {
  if (!validHostname(host)) throw new Error('invalid UDP destination hostname');
  const hostname = normalizeHost(host);
  if (!allowedHosts.some(item => item === '*' || normalizeHost(item) === hostname)) {
    throw new Error('UDP destination host not allowlisted');
  }
  const destinationPort = Number(port);
  if (!Number.isInteger(destinationPort) || destinationPort < 1 || destinationPort > 65535 ||
      !allowedPorts.some(item => item === '*' || Number(item) === destinationPort)) {
    throw new Error('UDP destination port not allowlisted');
  }
  const records = address
    ? [{address, family: net.isIPv4(address) ? 4 : 0}]
    : net.isIPv4(hostname)
      ? [{address: hostname, family: 4}]
      : await lookup(hostname, {all: true, verbatim: true});
  const ipv4 = records.filter(record => record?.family === 4 && net.isIPv4(record.address));
  if (!ipv4.length || ipv4.some(record => !isPublicIPv4(record.address))) {
    throw new Error('UDP destination must resolve only to public IPv4 addresses');
  }
  return {host: hostname, address: ipv4[0].address, port: destinationPort};
}

export function attachUdpProxy(client, {
  destination,
  resolveDestination,
  lookup = dns.lookup,
  createSocket = dgram.createSocket,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  allowedHosts = ['*'],
  allowedPorts = ['19132'],
  logger = () => {}
} = {}) {
  let socket;
  let socketOwned = true;
  let socketMessageHandler;
  let socketErrorHandler;
  let activeEndpoint;
  let candidateEndpoints = [];
  let netherNetMedia = false;
  let clientIceUfrag = null;
  let clientIcePassword = null;
  let ingressActivity;
  let ingressRelease;
  let ingressReleased = false;
  let configured = false;
  let configuring = false;
  let firstDatagramKind = null;
  let postInboundPacketLogs = 0;
  let closed = false;
  let idleTimer;
  let connectTimer;
  let queuedBytes = 0;
  const queue = [];
  let rateWindowStarted = Date.now();
  let ratePackets = 0;
  let rateBytes = 0;

  const clearTimers = () => {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
  };
  let outboundPackets = 0, inboundPackets = 0, outboundBytes = 0, inboundBytes = 0;
  const log = (event, details = {}) => logger(event, details);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    log('udp.closed', {outboundPackets, outboundBytes, inboundPackets, inboundBytes});
    clearTimers();
    if (ingressRelease && !ingressReleased) {
      ingressReleased = true;
      ingressRelease();
    }
    if (socket) {
      if (socketMessageHandler) socket.removeListener('message', socketMessageHandler);
      if (socketErrorHandler) socket.removeListener('error', socketErrorHandler);
      if (socketOwned) try { socket.close(); } catch {}
      socket = undefined;
    }
  };
  const fail = (code = 1008, reason = 'UDP relay closed') => {
    log('udp.failure', {closeCode: code, reason: String(reason).slice(0, 120)});
    cleanup();
    if (client.readyState === client.OPEN) client.close(code, reason);
  };
  const touch = () => {
    ingressActivity?.();
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fail(1001, 'idle timeout'), idleTimeoutMs);
    idleTimer.unref?.();
  };
  const queueDatagram = bytes => {
    if (bytes.length > MAX_DATAGRAM_BYTES + 6) {
      fail(1009, 'datagram too large');
      return false;
    }
    if (queue.length >= MAX_QUEUE_FRAMES || queuedBytes + bytes.length > MAX_QUEUE_BYTES) {
      fail(1013, 'UDP setup queue full');
      return false;
    }
    queue.push(Buffer.from(bytes));
    queuedBytes += bytes.length;
    return true;
  };

  const sendDatagram = bytes => {
    let endpoint = activeEndpoint;
    let frameBytes = bytes.length;
    if (netherNetMedia) {
      const guestFrame = decodeGuestUdpFrame(bytes);
      if (!guestFrame || !guestFrame.payload.length) {
        log('udp.guest_frame_rejected', {bytes: bytes.length, reason: 'missing-ipv4-endpoint-header-or-payload'});
        return;
      }
      const signaledEndpoint = candidateEndpoints.find(candidate =>
        candidate.address === guestFrame.address && candidate.port === guestFrame.port);
      if (!candidateEndpoints.some(candidate => candidate.port === guestFrame.port)) {
        log('udp.guest_frame_rejected', {bytes: bytes.length, endpointPort: guestFrame.port,
          reason: 'endpoint-port-not-in-signaling-answer'});
        return;
      }
      if (!inboundPackets && signaledEndpoint) endpoint = signaledEndpoint;
      bytes = guestFrame.payload;
      log('udp.guest_frame_decoded', {frameBytes, payloadBytes: bytes.length,
        endpointMatchedSignaling: Boolean(signaledEndpoint), endpointPort: guestFrame.port});
    } else {
      const clamped = clampRakNetMtu(bytes);
      if (clamped.length !== bytes.length) {
        log('udp.mtu_clamped', {from: bytes.length, to: clamped.length, id: bytes[0]});
        bytes = clamped;
      }
    }
    if (bytes.length > MAX_DATAGRAM_BYTES) return fail(1009, 'datagram too large');
    const now = Date.now();
    if (now - rateWindowStarted >= RATE_WINDOW_MS) {
      rateWindowStarted = now;
      ratePackets = 0;
      rateBytes = 0;
    }
    ratePackets++;
    rateBytes += bytes.length;
    const packetLimit = netherNetMedia ? MAX_NETHERNET_PACKETS_PER_WINDOW : MAX_PACKETS_PER_WINDOW;
    const byteLimit = netherNetMedia ? MAX_NETHERNET_BYTES_PER_WINDOW : MAX_BYTES_PER_WINDOW;
    if (ratePackets > packetLimit || rateBytes > byteLimit) {
      log('udp.rate_limit_exceeded', {transport: netherNetMedia ? 'nethernet-webrtc' : 'configured',
        packets: ratePackets, packetLimit, bytes: rateBytes, byteLimit});
      return fail(1008, 'UDP rate limit exceeded');
    }
    const onSent = error => {
      if (error) {
        log('udp.send_error', {name: error.name, code: error.code, message: String(error.message || '').slice(0, 120)});
        fail(1011, 'UDP send failed');
        return;
      }
      outboundPackets++;
      outboundBytes += bytes.length;
      const details = describeDatagram(bytes);
      if (outboundPackets <= PACKET_LOG_LIMIT) log('udp.packet_out', {index: outboundPackets, ...details});
      if (inboundPackets && postInboundPacketLogs < 8) {
        postInboundPacketLogs++;
        log('udp.packet_out_after_inbound', {index: outboundPackets, ...details});
      }
      if (details.kind === 'stun') log('udp.stun_outbound', details);
      if (outboundPackets === 1 || outboundPackets % 64 === 0) log('udp.outbound', {packets: outboundPackets, bytes: outboundBytes});
    };
    if (socketOwned) socket.send(bytes, onSent);
    else {
      // The guest's raw UDP ABI does not carry a destination address. Until an
      // authenticated ICE endpoint replies, try each validated candidate from
      // the SDP answer; after the first reply, pin outbound packets to it.
      const endpoints = inboundPackets ? [activeEndpoint] : [endpoint || activeEndpoint];
      for (const endpoint of endpoints) socket.send(bytes, endpoint.port, endpoint.address, onSent);
    }
    touch();
  };

  const configure = async (target, trustedNetherNetCandidate = false) => {
    const candidatePort = Number(target?.port);
    // A pinned NetherNet candidate is an ICE endpoint. Sending RakNet to port 19132
    // cannot translate it into NetherNet/WebRTC, so always use the signaled candidate.
    const destinationPort = candidatePort;
    const transport = trustedNetherNetCandidate ? 'nethernet-webrtc' : 'configured';
    log('udp.destination_resolving', {hostname: target?.host || null, hasPinnedAddress: Boolean(target?.address),
      port: destinationPort || null, source: trustedNetherNetCandidate ? 'nethernet-sdp' : 'configured', transport});
    const candidatePorts = trustedNetherNetCandidate
      ? [...new Set([...allowedPorts, String(candidatePort)])]
      : allowedPorts;
    const resolved = await resolveUdpTarget({...target, port: destinationPort}, lookup,
      {allowedHosts, allowedPorts: candidatePorts});
    if (closed || client.readyState !== client.OPEN) return;
    log('udp.destination_resolved', {hostname: resolved.host, address: resolved.address, port: resolved.port, transport});
    socketOwned = !target?.ingressSocket;
    netherNetMedia = trustedNetherNetCandidate;
    ingressActivity = target?.onIngressActivity;
    ingressRelease = target?.onIngressRelease;
    activeEndpoint = {address: resolved.address, port: resolved.port};
    clientIceUfrag = typeof target?.clientIceUfrag === 'string' ? target.clientIceUfrag : null;
    clientIcePassword = typeof target?.clientIcePassword === 'string' ? target.clientIcePassword : null;
    candidateEndpoints = trustedNetherNetCandidate && Array.isArray(target?.candidateEndpoints)
      ? target.candidateEndpoints.filter(endpoint => endpoint && net.isIPv4(endpoint.address) &&
        Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65535)
        .map(endpoint => ({address: endpoint.address, port: endpoint.port}))
      : [activeEndpoint];
    if (!candidateEndpoints.some(endpoint => endpoint.address === activeEndpoint.address && endpoint.port === activeEndpoint.port)) {
      candidateEndpoints.unshift(activeEndpoint);
    }
    log('udp.nethernet_candidate_set', {candidateCount: candidateEndpoints.length});
    socket = target?.ingressSocket || createSocket('udp4');
    log('udp.socket_created', {family: 'udp4', publicIngress: !socketOwned});
    socketErrorHandler = error => {
      log('udp.socket_error', {name: error?.name, code: error?.code, message: String(error?.message || '').slice(0, 120)});
      fail(1011, 'UDP socket failure');
    };
    socket.on('error', socketErrorHandler);
    socketMessageHandler = (message, remote) => {
      if (closed || client.readyState !== client.OPEN) return;
      if (!socketOwned) {
        const respondingEndpoint = candidateEndpoints.find(endpoint =>
          remote?.address === endpoint.address && remote?.port === endpoint.port);
        if (!respondingEndpoint) return;
        if (inboundPackets === 0) {
          activeEndpoint = respondingEndpoint;
          log('udp.nethernet_candidate_selected', {candidatePort: activeEndpoint.port});
        }
      }
      inboundPackets++;
      inboundBytes += message.length;
      if (inboundPackets <= PACKET_LOG_LIMIT) log('udp.packet_in', {index: inboundPackets, ...describeDatagram(message)});
      const stunDetails = inspectStunBindingRequest(message, clientIceUfrag, clientIcePassword);
      if (stunDetails) log('udp.stun_binding_request', stunDetails);
      if (inboundPackets === 1 || inboundPackets % 64 === 0) log('udp.inbound', {packets: inboundPackets, bytes: inboundBytes});
      touch();
      // The guest receive ABI is not raw UDP: cronus_udp_event expects a six-byte
      // source endpoint header (IPv4 octets, then network-order UDP port) before
      // the datagram. Without it the guest parses the STUN header as an address
      // and silently drops the packet.
      if (!net.isIPv4(remote?.address) || !Number.isInteger(remote?.port) || remote.port < 1 || remote.port > 65535) {
        log('udp.client_delivery_error', {name: 'InvalidRemoteEndpoint', code: null,
          message: 'received UDP packet without an IPv4 source endpoint'});
        return;
      }
      const source = Buffer.allocUnsafe(6);
      remote.address.split('.').forEach((octet, index) => { source[index] = Number(octet); });
      source.writeUInt16BE(remote.port, 4);
      const guestFrame = Buffer.concat([source, message], source.length + message.length);
      client.send(guestFrame, {binary: true}, error => {
        if (error) log('udp.client_delivery_error', {name: error.name, code: error.code || null,
          message: String(error.message || '').slice(0, 120)});
      });
    };
    socket.on('message', socketMessageHandler);
    const onConfigured = () => {
      if (closed) return;
      configured = true;
      log('udp.socket_connected', {address: resolved.address, port: resolved.port, transport, publicIngress: !socketOwned});
      clearTimeout(connectTimer);
      touch();
      for (const bytes of queue.splice(0)) sendDatagram(bytes);
      queuedBytes = 0;
    };
    if (socketOwned) socket.connect(resolved.port, resolved.address, onConfigured);
    else onConfigured();
  };

  connectTimer = setTimeout(() => fail(1008, 'UDP setup timeout'), connectTimeoutMs);
  connectTimer.unref?.();

  client.on('message', (data, isBinary) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!isBinary) {
      try {
        const diagnostic = JSON.parse(bytes.toString('utf8'));
        if (diagnostic?.__cronusUdpEventDispatched === true && Number.isInteger(diagnostic.bytes) &&
            diagnostic.bytes >= 6 && diagnostic.bytes <= MAX_DATAGRAM_BYTES + 6) {
          log('udp.guest_event_dispatched', {frameBytes: diagnostic.bytes, payloadBytes: diagnostic.bytes - 6});
          return;
        }
      } catch {}
    }
    if (!configured && !configuring && !destination && resolveDestination && isBinary) {
      log('udp.first_datagram', {bytes: bytes.length, kind: describeDatagram(bytes).kind});
      configuring = true;
      if (!queueDatagram(bytes)) return;
      Promise.resolve().then(resolveDestination).then(target => configure(target, target?.source === 'nethernet')).catch(error => {
        const reason = 'UDP destination unavailable: ' + String(error?.message || error).slice(0, 80);
        fail(1008, reason);
      });
      return;
    }
    if (!configured && !configuring) {
      if (isBinary || bytes.length > 4096) return fail(1008, 'expected UDP setup JSON');
      configuring = true;
      let target = destination;
      try {
        if (!target) target = JSON.parse(bytes.toString('utf8'));
        if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('invalid setup');
      } catch {
        return fail(1008, 'invalid UDP setup');
      }
      configure(target).catch(() => fail(1008, 'invalid UDP destination'));
      return;
    }
    if (!isBinary) return fail(1008, 'UDP datagrams must be binary');
    if (bytes.length > MAX_DATAGRAM_BYTES + (netherNetMedia ? 6 : 0)) return fail(1009, 'datagram too large');
    if (!configured) {
      queueDatagram(bytes);
      return;
    }
    sendDatagram(bytes);
  });

  client.on('close', cleanup);
  client.on('error', error => {
    log('udp.client_error', {name: error?.name, code: error?.code, message: String(error?.message || '').slice(0, 120)});
    cleanup();
  });

  log('udp.client_attached', {hasExplicitDestination: Boolean(destination), hasDnsSessionResolver: Boolean(resolveDestination)});
  if (destination) {
    configuring = true;
    configure(destination).catch(() => fail(1008, 'invalid UDP destination'));
  }
}
