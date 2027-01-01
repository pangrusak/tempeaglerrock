import http from 'node:http';
import dgram from 'node:dgram';
import {WebSocketServer} from 'ws';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import net from 'node:net';
import {attachProxy} from './proxy.js';
import {handleNodeHttpProxy} from './http-proxy.js';
import {resolveDns} from './dns.js';
import {attachUdpProxy, resolveUdpTarget} from './udp.js';
import {createUpnpPortMapper} from './upnp.js';

function csv(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

const SESSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DNS_SESSION_TTL_MS = 120000;
const MAX_DNS_SESSIONS = 10000;

export function createRelayServer({
  env = process.env,
  attachProxyImpl = attachProxy,
  attachUdpProxyImpl = attachUdpProxy,
  httpProxyImpl = handleNodeHttpProxy,
  resolveDnsImpl = resolveDns,
  createUdpSocket = dgram.createSocket,
  dnsSessionWaitMs = 5000,
  logger = (event, details = {}) => console.log(JSON.stringify({scope: 'cronus-relay', event, ...details}))
} = {}) {
  const allowedHosts = csv(env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const httpAllowedHosts = csv(env.CRONUS_HTTP_ALLOWED_HOSTS || env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const allowedOrigins = new Set(csv(env.CRONUS_CORS_ORIGINS ?? env.CRONUS_ALLOWED_ORIGINS ?? '*'));
  const udpAllowedHosts = csv(env.CRONUS_UDP_ALLOWED_HOSTS ?? '*');
  const udpAllowedPorts = csv(env.CRONUS_UDP_ALLOWED_PORTS ?? '19132');
  const configuredUdpPort = Number(env.CRONUS_UDP_DEFAULT_PORT || 19132);
  const udpDefaultPort = Number.isInteger(configuredUdpPort) && configuredUdpPort >= 1 && configuredUdpPort <= 65535
    ? configuredUdpPort : 19132;
  const udpPublicHost = String(env.CRONUS_UDP_PUBLIC_HOST || '').trim();
  const legacyPublicPort = Number(env.CRONUS_UDP_PUBLIC_PORT);
  const udpPublicPortStart = Number(env.CRONUS_UDP_PUBLIC_PORT_START || legacyPublicPort);
  const udpPublicPortEnd = Number(env.CRONUS_UDP_PUBLIC_PORT_END ||
    (env.CRONUS_UDP_PUBLIC_PORT_START ? env.CRONUS_UDP_PUBLIC_PORT_START : legacyPublicPort));
  const udpIngressEnabled = Boolean(udpPublicHost && Number.isInteger(udpPublicPortStart) &&
    Number.isInteger(udpPublicPortEnd) && udpPublicPortStart >= 1 && udpPublicPortEnd <= 65535 &&
    udpPublicPortEnd >= udpPublicPortStart && udpPublicPortEnd - udpPublicPortStart < 4096);
  const udpUpnpEnabled = /^(1|true|yes)$/i.test(String(env.CRONUS_UDP_UPNP || ''));
  const dnsSessions = new Map();
  const dnsWaiters = new Map();
  const netherNetPending = new Map();
  const netherNetIngressSessions = new Map();
  const ingressAllocations = new Map();
  const reservedIngressPorts = new Set();
  const reservedPublicPorts = new Set();
  const preserveGuestPort = udpUpnpEnabled && /^(1|true|yes)$/i.test(String(env.CRONUS_UDP_PRESERVE_GUEST_PORT || ''));
  let upnpMapperPromise;

  function getUpnpMapper() {
    if (!upnpMapperPromise) upnpMapperPromise = createUpnpPortMapper({logger});
    return upnpMapperPromise;
  }

  function originAllowed(origin) {
    return !origin || allowedOrigins.has('*') || allowedOrigins.has(origin);
  }

  function applyCors(request, response) {
    const origin = request.headers.origin;
    if (!originAllowed(origin)) return false;
    if (!origin) return true;
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'content-type, x-cronus-method, x-cronus-url, x-cronus-headers, x-cronus-session');
    response.setHeader('Access-Control-Expose-Headers', 'x-cronus-status, x-cronus-headers, x-cronus-error');
    response.setHeader('Access-Control-Max-Age', '600');
    return true;
  }

  function scheduleIngressCleanup(entry) {
    clearTimeout(entry.expiryTimer);
    if (entry.refs) return;
    entry.expiryTimer = setTimeout(() => {
      if (entry.refs || netherNetIngressSessions.get(entry.session) !== entry) return;
      netherNetIngressSessions.delete(entry.session);
      reservedIngressPorts.delete(entry.port);
      reservedPublicPorts.delete(entry.externalPort);
      try { entry.socket.close(); } catch {}
      if (entry.upnpMapped) void getUpnpMapper().then(mapper => mapper.unmap(entry.externalPort)).catch(error =>
        logger('udp.upnp_unmap_error', {port: entry.externalPort, message: String(error?.message || error).slice(0, 100)}));
      logger('udp.ingress_released', {port: entry.externalPort, localPort: entry.port});
    }, 120000);
    entry.expiryTimer.unref?.();
  }

  async function allocateIngressSession(session, externalPortHint) {
    let lastError;
    for (let port = udpPublicPortStart; port <= udpPublicPortEnd; port++) {
      if (reservedIngressPorts.has(port)) continue;
      const externalPort = preserveGuestPort && Number.isInteger(externalPortHint) ? externalPortHint : port;
      if (reservedPublicPorts.has(externalPort)) continue;
      reservedIngressPorts.add(port);
      reservedPublicPorts.add(externalPort);
      const socket = createUdpSocket('udp4');
      let upnpMapped = false;
      try {
        await new Promise((resolveBind, rejectBind) => {
          const onError = error => rejectBind(error);
          socket.once('error', onError);
          socket.bind(port, env.CRONUS_UDP_BIND_HOST || '0.0.0.0', () => {
            socket.removeListener('error', onError);
            resolveBind();
          });
        });
        if (udpUpnpEnabled) {
          await (await getUpnpMapper()).map(externalPort, port, `Cronus NetherNet ${externalPort}`);
          upnpMapped = true;
        }
        const entry = {session, port, externalPort, socket, refs: 0, expiryTimer: null, upnpMapped};
        socket.on('error', error => logger('udp.ingress_error', {
          port, code: error?.code || null, name: error?.name || 'Error'
        }));
        netherNetIngressSessions.set(session, entry);
        scheduleIngressCleanup(entry);
        logger('udp.ingress_bound', {port: externalPort, localPort: port, activePortCount: netherNetIngressSessions.size});
        return entry;
      } catch (error) {
        lastError = error;
        reservedIngressPorts.delete(port);
        reservedPublicPorts.delete(externalPort);
        try { socket.close(); } catch {}
        if (upnpMapped) void getUpnpMapper().then(mapper => mapper.unmap(externalPort)).catch(() => {});
      }
    }
    throw lastError || new Error('public UDP ingress port range is full');
  }

  async function getIngressSession(session, externalPortHint) {
    const current = netherNetIngressSessions.get(session);
    if (current) {
      clearTimeout(current.expiryTimer);
      if (!current.refs) scheduleIngressCleanup(current);
      return current;
    }
    let allocation = ingressAllocations.get(session);
    if (!allocation) {
      allocation = allocateIngressSession(session, externalPortHint);
      ingressAllocations.set(session, allocation);
    }
    try { return await allocation; }
    finally { if (ingressAllocations.get(session) === allocation) ingressAllocations.delete(session); }
  }

  function destinationForGuest(target) {
    const destination = {host: target.host, address: target.address, port: target.port};
    if (target.source === 'nethernet') {
      destination.source = 'nethernet';
      destination.candidateType = target.candidateType;
      destination.candidatePort = target.candidatePort;
      destination.candidateEndpoints = target.candidateEndpoints;
      destination.clientIceUfrag = target.clientIceUfrag || null;
      destination.clientIcePassword = target.clientIcePassword || null;
      if (target.ingressEntry) {
        const entry = target.ingressEntry;
        entry.refs++;
        clearTimeout(entry.expiryTimer);
        destination.ingressSocket = entry.socket;
        destination.onIngressActivity = () => scheduleIngressCleanup(entry);
        destination.onIngressRelease = () => {
          entry.refs = Math.max(0, entry.refs - 1);
          scheduleIngressCleanup(entry);
        };
      }
    }
    return destination;
  }

  function rewriteOfferForUdpIngress(sdp, publicAddress, publicPort) {
    if (!udpIngressEnabled || !sdp) return null;
    const lines = String(sdp).split(/\r?\n/);
    let rewritten = false;
    const output = [];
    for (const line of lines) {
      if (!line.startsWith('a=candidate:')) {
        output.push(line);
        continue;
      }
      if (rewritten) continue;
      const match = line.match(/^a=candidate:(\S+)\s+(\d+)\s+(UDP|udp)\s+(\d+)\s+(\S+)\s+(\d+)\s+typ\s+\S+(.*)$/);
      if (!match || Number(match[2]) !== 1 || !net.isIPv4(match[5])) continue;
      const [, foundation, component, , priority, address, port, attributes] = match;
      output.push(`a=candidate:${foundation} ${component} udp ${priority} ${publicAddress} ${publicPort} typ srflx raddr ${address} rport ${port}${attributes}`);
      rewritten = true;
    }
    if (!rewritten) return null;
    return output.join('\r\n');
  }

  function extractIceUfrag(sdp) {
    const match = String(sdp || '').match(/^a=ice-ufrag:([^\r\n]+)$/m);
    return match?.[1]?.trim() || null;
  }

  function extractIcePassword(sdp) {
    const match = String(sdp || '').match(/^a=ice-pwd:([^\r\n]+)$/m);
    return match?.[1]?.trim() || null;
  }

  async function prepareNetherNetOffer({session, sdp}) {
    markNetherNetPending(session);
    if (!udpIngressEnabled) return null;
    try {
      const candidate = String(sdp || '').match(/^a=candidate:\S+\s+1\s+UDP\s+\d+\s+\S+\s+(\d+)\s+typ\s+host/im);
      const guestPort = candidate ? Number(candidate[1]) : null;
      const entry = await getIngressSession(session, guestPort);
      entry.clientIceUfrag = extractIceUfrag(sdp);
      entry.clientIcePassword = extractIcePassword(sdp);
      const publicEndpoint = await resolveUdpTarget({host: udpPublicHost, port: entry.externalPort}, undefined,
        {allowedHosts: ['*'], allowedPorts: [String(entry.externalPort)]});
      const rewritten = rewriteOfferForUdpIngress(sdp, publicEndpoint.address, entry.externalPort);
      if (!rewritten) throw new Error('no IPv4 UDP ICE candidate in offer');
      return {sdp: rewritten};
    } catch (error) {
      logger('udp.ingress_offer_unavailable', {reason: String(error?.message || error).slice(0, 100)});
      error.fatal = true;
      throw error;
    }
  }

  function notifyDnsWaiters(session, target) {
    const waiters = dnsWaiters.get(session);
    if (waiters) for (const notify of [...waiters]) notify(target);
  }

  function publishDnsDestination(session, hostname, addresses) {
    if (!SESSION_PATTERN.test(session || '') || !addresses.length) return;
    const current = dnsSessions.get(session);
    // Keep an authenticated NetherNet candidate until the UDP socket consumes it.
    // The guest also performs background DNS lookups for featured servers; those must not
    // silently retarget an in-flight join to whichever hostname happened to resolve last.
    if (current?.source === 'nethernet' && current.expiresAt > Date.now() && !current.consumed) return;
    const target = {
      host: hostname,
      address: addresses[0],
      port: udpDefaultPort,
      source: 'dns',
      consumed: false,
      expiresAt: Date.now() + DNS_SESSION_TTL_MS
    };
    dnsSessions.delete(session);
    dnsSessions.set(session, target);
    while (dnsSessions.size > MAX_DNS_SESSIONS) dnsSessions.delete(dnsSessions.keys().next().value);
    if (!netherNetPending.has(session)) notifyDnsWaiters(session, target);
  }

  function markNetherNetPending(session) {
    if (!SESSION_PATTERN.test(session || '')) return;
    const current = dnsSessions.get(session);
    if (current?.source === 'nethernet') dnsSessions.delete(session);
    netherNetPending.delete(session);
    netherNetPending.set(session, Date.now() + dnsSessionWaitMs + 15000);
    while (netherNetPending.size > MAX_DNS_SESSIONS) netherNetPending.delete(netherNetPending.keys().next().value);
  }

  async function publishNetherNetCandidate({session, hostname, candidates, secure = false}) {
    if (!SESSION_PATTERN.test(session || '') || !Array.isArray(candidates) || !candidates.length) {
      return {accepted: false, reason: 'no-session-or-candidates'};
    }
    const normalizedHostname = hostname.toLowerCase().replace(/\.$/, '');
    const explicitlyAllowedHost = udpAllowedHosts.some(item =>
      item !== '*' && String(item).toLowerCase().replace(/\.$/, '') === normalizedHostname
    );
    const resolvedAddresses = secure || explicitlyAllowedHost
      ? []
      : net.isIPv4(hostname) ? [hostname] : await resolveDnsImpl(hostname, 0);
    const dnsSet = new Set(resolvedAddresses);
    const ordered = [...candidates].sort((a, b) => b.priority - a.priority);
    const routes = [];
    for (const candidate of ordered) {
      const dnsAuthorized = dnsSet.has(candidate.address);
      if (!secure && !dnsAuthorized && !explicitlyAllowedHost) continue;
      const authorization = secure ? 'https-signaling' : dnsAuthorized ? 'signaling-dns' : 'explicit-host-allowlist';
      try {
        // NetherNet media (STUN, DTLS and SCTP data channels) runs on the ICE port that the
        // signaling answer advertises. A RakNet packet cannot be made compatible by changing
        // its destination port, so this path only pins the advertised ICE endpoint.
        const resolved = await resolveUdpTarget(
          {host: hostname, address: candidate.address, port: candidate.port},
          undefined,
          {allowedHosts: udpAllowedHosts, allowedPorts: [String(candidate.port)]}
        );
        if (!routes.some(route => route.address === resolved.address && route.port === resolved.port)) {
          routes.push({address: resolved.address, port: resolved.port, candidateType: candidate.type});
        }
      } catch (error) {
        logger('udp.nethernet_candidate_rejected', {
          hostname,
          candidateType: candidate.type,
          port: candidate.port,
          reason: String(error?.message || error).slice(0, 100)
        });
      }
    }
    if (!routes.length) return {accepted: false, reason: 'no-public-candidate-authorized-by-tls-dns-or-host-allowlist'};
    const primary = routes[0];
    const authorization = secure ? 'https-signaling' : explicitlyAllowedHost ? 'explicit-host-allowlist' : 'signaling-dns';
    const target = {
      host: normalizedHostname,
      address: primary.address,
      port: primary.port,
      source: 'nethernet',
      candidateType: primary.candidateType,
      candidatePort: primary.port,
      candidateEndpoints: routes,
      ...(udpIngressEnabled && netherNetIngressSessions.has(session)
        ? {ingressEntry: netherNetIngressSessions.get(session),
            clientIceUfrag: netherNetIngressSessions.get(session).clientIceUfrag || null,
            clientIcePassword: netherNetIngressSessions.get(session).clientIcePassword || null} : {}),
      expiresAt: Date.now() + DNS_SESSION_TTL_MS
    };
    dnsSessions.delete(session);
    dnsSessions.set(session, target);
    netherNetPending.delete(session);
    notifyDnsWaiters(session, target);
    while (dnsSessions.size > MAX_DNS_SESSIONS) dnsSessions.delete(dnsSessions.keys().next().value);
    logger('udp.nethernet_candidate_pinned', {
      hostname,
      candidateType: primary.candidateType,
      candidatePort: primary.port,
      candidateCount: routes.length,
      authorization
    });
    return {accepted: true, candidateType: primary.candidateType, port: primary.port,
      candidateCount: routes.length, authorization};
  }

  function waitForDnsDestination(session) {
    const current = dnsSessions.get(session);
    const pendingUntil = netherNetPending.get(session) || 0;
    if (pendingUntil && pendingUntil <= Date.now()) netherNetPending.delete(session);
    if (current && current.expiresAt > Date.now() && !netherNetPending.has(session)) {
      if (current.source === 'nethernet') current.consumed = true;
      return Promise.resolve(destinationForGuest(current));
    }
    if (current && current.expiresAt <= Date.now()) dnsSessions.delete(session);
    return new Promise((resolveTarget, reject) => {
      let timer;
      const waiters = dnsWaiters.get(session) || new Set();
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(notify);
        if (!waiters.size) dnsWaiters.delete(session);
      };
      const notify = target => {
        cleanup();
        if (target.source === 'nethernet') target.consumed = true;
        resolveTarget(destinationForGuest(target));
      };
      waiters.add(notify);
      dnsWaiters.set(session, waiters);
      timer = setTimeout(() => {
        cleanup();
        netherNetPending.delete(session);
        const fallback = dnsSessions.get(session);
        if (fallback && fallback.expiresAt > Date.now()) {
          resolveTarget(destinationForGuest(fallback));
        } else {
          reject(new Error('no DNS destination was observed for this UDP session'));
        }
      }, dnsSessionWaitMs);
      timer.unref?.();
    });
  }

  const server = http.createServer(async (request, response) => {
    let url;
    try { url = new URL(request.url, 'http://relay'); }
    catch { response.writeHead(400); response.end('Bad Request'); return; }
    const pathname = url.pathname;

    if (pathname === '/healthz' && request.method === 'GET') {
      response.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
      response.end('ok');
      return;
    }

    if (pathname === '/__cronus/status' && request.method === 'GET') {
      if (!applyCors(request, response)) {
        response.writeHead(403); response.end('origin not allowed'); return;
      }
      response.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      response.end(JSON.stringify({
        service: 'cronus-relay',
        version: 'nethernet-media-routing-v5',
        commit: env.RAILWAY_GIT_COMMIT_SHA || null,
        features: {
          sessionCorrelatedSignaling: true,
          netherNetCandidateRouting: true,
          netherNetMediaRouting: true,
          netherNetRateLimits: true,
          numericIpv4Dns: true,
          guestUdpEndpointFraming: true,
          legacyRakNetFallback: false,
          netherNetPublicUdpIngress: udpIngressEnabled
        }
      }));
      return;
    }

    if (pathname === '/__cronus/dns' && request.method === 'GET') {
      if (!applyCors(request, response)) {
        response.writeHead(403); response.end('origin not allowed'); return;
      }
      const hostname = url.searchParams.get('name');
      const addresses = await resolveDnsImpl(hostname, Number(url.searchParams.get('v6') || 0));
      logger('dns.resolved', {hostname, family: Number(url.searchParams.get('v6') || 0), answerCount: addresses.length,
        sessionValid: SESSION_PATTERN.test(url.searchParams.get('session') || '')});
      publishDnsDestination(url.searchParams.get('session'), hostname, addresses);
      response.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      response.end(JSON.stringify(addresses));
      return;
    }

    if (pathname === '/__cronus/http' && (request.method === 'OPTIONS' || request.method === 'POST')) {
      if (!applyCors(request, response)) {
        response.writeHead(403); response.end('origin not allowed'); return;
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204); response.end(); return;
      }
      httpProxyImpl(request, response, {
        allowedHosts: httpAllowedHosts,
        logger,
        onNetherNetOffer: prepareNetherNetOffer,
        onNetherNetAnswer: publishNetherNetCandidate
      }).catch(() => {
        if (!response.headersSent) { response.writeHead(502); response.end('proxy failure'); }
      });
      return;
    }

    response.writeHead(404); response.end('Not Found');
  });

  const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});
  server.on('close', () => {
    for (const entry of netherNetIngressSessions.values()) {
      clearTimeout(entry.expiryTimer);
      try { entry.socket.close(); } catch {}
      if (entry.upnpMapped) void getUpnpMapper().then(mapper => mapper.unmap(entry.externalPort)).catch(error =>
        logger('udp.upnp_unmap_error', {port: entry.externalPort, message: String(error?.message || error).slice(0, 100)}));
    }
    netherNetIngressSessions.clear();
    reservedIngressPorts.clear();
    reservedPublicPorts.clear();
  });
  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://relay'); }
    catch { return socket.destroy(); }
    const pathname = url.pathname;
    if (!['/__cronus/ws', '/__cronus/udp'].includes(pathname)) return socket.destroy();
    logger('websocket.upgrade_received', {path: pathname, origin: request.headers.origin || null,
      sessionValid: SESSION_PATTERN.test(url.searchParams.get('session') || '')});

    if (!originAllowed(request.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }

    if (pathname === '/__cronus/udp') {
      const host = url.searchParams.get('host');
      const port = url.searchParams.get('port');
      const destination = host === null && port === null ? undefined : {host, port: Number(port)};
      const session = url.searchParams.get('session');
      const resolveDestination = SESSION_PATTERN.test(session || '')
        ? () => waitForDnsDestination(session)
        : undefined;
      wss.handleUpgrade(request, socket, head, client => {
        logger('websocket.open', {path: pathname});
        client.on('close', (code, reason) => logger('websocket.close', {path: pathname, code,
          reason: Buffer.from(reason || '').toString('utf8').slice(0, 120)}));
        client.on('error', error => logger('websocket.error', {path: pathname, name: error?.name, code: error?.code}));
        attachUdpProxyImpl(client, {destination, resolveDestination, allowedHosts: udpAllowedHosts,
          allowedPorts: udpAllowedPorts, logger});
      });
      return;
    }

    if (!allowedHosts.length) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(request, socket, head, client => {
      logger('websocket.open', {path: pathname});
      client.on('close', (code, reason) => logger('websocket.close', {path: pathname, code,
        reason: Buffer.from(reason || '').toString('utf8').slice(0, 120)}));
      client.on('error', error => logger('websocket.error', {path: pathname, name: error?.name, code: error?.code}));
      attachProxyImpl(client, {allowedHosts, logger});
    });
  });

  return {server, allowedHosts, httpAllowedHosts, allowedOrigins, udpAllowedHosts, udpAllowedPorts};
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const {server, allowedHosts} = createRelayServer();
  server.listen(port, () => console.log('Cronus WS relay listening on ' + port + '; ' + allowedHosts.length + ' destination hosts allowlisted'));
}
