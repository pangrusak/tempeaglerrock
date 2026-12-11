import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_HOST_LENGTH = 253;
const MAX_DATAGRAM_BYTES = 1492;
const MAX_QUEUE_FRAMES = 128;
const MAX_QUEUE_BYTES = 256 * 1024;
const CONNECT_TIMEOUT_MS = 20000;
const IDLE_TIMEOUT_MS = 120000;
const RATE_WINDOW_MS = 1000;
const MAX_PACKETS_PER_WINDOW = 256;
const MAX_BYTES_PER_WINDOW = 256 * 1024;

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
  let configured = false;
  let configuring = false;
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
    if (socket) {
      try { socket.close(); } catch {}
      socket = undefined;
    }
  };
  const fail = (code = 1008, reason = 'UDP relay closed') => {
    log('udp.failure', {closeCode: code, reason: String(reason).slice(0, 120)});
    cleanup();
    if (client.readyState === client.OPEN) client.close(code, reason);
  };
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fail(1001, 'idle timeout'), idleTimeoutMs);
    idleTimer.unref?.();
  };
  const queueDatagram = bytes => {
    if (bytes.length > MAX_DATAGRAM_BYTES) {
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
    if (bytes.length > MAX_DATAGRAM_BYTES) return fail(1009, 'datagram too large');
    const now = Date.now();
    if (now - rateWindowStarted >= RATE_WINDOW_MS) {
      rateWindowStarted = now;
      ratePackets = 0;
      rateBytes = 0;
    }
    ratePackets++;
    rateBytes += bytes.length;
    if (ratePackets > MAX_PACKETS_PER_WINDOW || rateBytes > MAX_BYTES_PER_WINDOW) {
      return fail(1008, 'UDP rate limit exceeded');
    }
    socket.send(bytes, error => {
      if (error) {
        log('udp.send_error', {name: error.name, code: error.code, message: String(error.message || '').slice(0, 120)});
        fail(1011, 'UDP send failed');
        return;
      }
      outboundPackets++;
      outboundBytes += bytes.length;
      if (outboundPackets <= PACKET_LOG_LIMIT) log('udp.packet_out', {index: outboundPackets, ...describeDatagram(bytes)});
      if (outboundPackets === 1 || outboundPackets % 64 === 0) log('udp.outbound', {packets: outboundPackets, bytes: outboundBytes});
    });
    touch();
  };

  const configure = async (target, trustedNetherNetCandidate = false) => {
    log('udp.destination_resolving', {hostname: target?.host || null, hasPinnedAddress: Boolean(target?.address), port: target?.port || null,
      source: trustedNetherNetCandidate ? 'nethernet-sdp' : 'configured'});
    const candidatePorts = trustedNetherNetCandidate ? [...allowedPorts, String(target?.port)] : allowedPorts;
    const resolved = await resolveUdpTarget(target, lookup, {allowedHosts, allowedPorts: candidatePorts});
    if (closed || client.readyState !== client.OPEN) return;
    log('udp.destination_resolved', {hostname: resolved.host, address: resolved.address, port: resolved.port});
    socket = createSocket('udp4');
    log('udp.socket_created', {family: 'udp4'});
    socket.on('error', error => {
      log('udp.socket_error', {name: error?.name, code: error?.code, message: String(error?.message || '').slice(0, 120)});
      fail(1011, 'UDP socket failure');
    });
    socket.on('message', message => {
      if (closed || client.readyState !== client.OPEN) return;
      inboundPackets++;
      inboundBytes += message.length;
      if (inboundPackets <= PACKET_LOG_LIMIT) log('udp.packet_in', {index: inboundPackets, ...describeDatagram(message)});
      if (inboundPackets === 1 || inboundPackets % 64 === 0) log('udp.inbound', {packets: inboundPackets, bytes: inboundBytes});
      touch();
      client.send(message, {binary: true});
    });
    socket.connect(resolved.port, resolved.address, () => {
      if (closed) return;
      configured = true;
      log('udp.socket_connected', {address: resolved.address, port: resolved.port});
      clearTimeout(connectTimer);
      touch();
      for (const bytes of queue.splice(0)) sendDatagram(bytes);
      queuedBytes = 0;
    });
  };

  connectTimer = setTimeout(() => fail(1008, 'UDP setup timeout'), connectTimeoutMs);
  connectTimer.unref?.();

  client.on('message', (data, isBinary) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!configured && !configuring && !destination && resolveDestination && isBinary) {
      log('udp.first_datagram', {bytes: bytes.length});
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
    if (bytes.length > MAX_DATAGRAM_BYTES) return fail(1009, 'datagram too large');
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
