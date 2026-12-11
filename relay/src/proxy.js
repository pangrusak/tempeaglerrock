import {WebSocket} from 'ws';
import {limits, pinnedLookup, sanitizeHeaders, validateDestination} from './policy.js';

export function attachProxy(client, {
  lookup,
  WebSocketImpl = WebSocket,
  allowedHosts = [],
  validateDestinationImpl = validateDestination,
  timeouts = limits,
  destination,
  logger = () => {}
} = {}) {
  let upstream;
  let configured = false;
  let configuring = false;
  let queuedBytes = 0;
  let idleTimer;
  const queue = [];
  const connectTimer = setTimeout(() => fail(1013, 'setup timeout'), timeouts.connectTimeoutMs);
  const fail = (code, reason) => {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
    if (client.readyState === client.OPEN) client.close(code, reason);
    if (upstream && upstream.readyState < upstream.CLOSING) upstream.close();
  };
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fail(1001, 'idle timeout'), timeouts.idleTimeoutMs);
  };
  const connect = async (url, headers = {}) => {
    logger('proxy.destination_resolving', {urlProtocol: String(url || '').slice(0, 8)});
    const target = await validateDestinationImpl(url, lookup, allowedHosts);
    if (client.readyState !== client.OPEN) return;
    logger('proxy.destination_resolved', {hostname: new URL(target.url).hostname});
    const requestHeaders = sanitizeHeaders(headers, details => logger('proxy.header_rejected', details));
    const protocolHeader = Object.keys(requestHeaders).find(name => name.toLowerCase() === 'sec-websocket-protocol');
    const protocols = protocolHeader
      ? requestHeaders[protocolHeader].split(',').map(value => value.trim()).filter(Boolean)
      : [];
    if (protocolHeader) delete requestHeaders[protocolHeader];
    const options = {
      headers: requestHeaders,
      lookup: pinnedLookup(target.address, target.family),
      followRedirects: false
    };
    upstream = protocols.length
      ? new WebSocketImpl(target.url, protocols, options)
      : new WebSocketImpl(target.url, options);
    configured = true;
    upstream.on('open', () => {
      logger('proxy.upstream_open', {hostname: new URL(target.url).hostname});
      clearTimeout(connectTimer);
      touch();
      while (queue.length) {
        const frame = queue.shift();
        upstream.send(frame.payload, {binary: frame.binary});
      }
      queuedBytes = 0;
    });
    upstream.on('message', (payload, binary) => {
      touch();
      if (client.readyState === client.OPEN) client.send(payload, {binary});
    });
    upstream.on('close', (code, reason) => {
      logger('proxy.upstream_close', {code, reason: Buffer.from(reason || '').toString('utf8').slice(0, 120)});
      clearTimeout(idleTimer);
      if (client.readyState === client.OPEN) client.close(code >= 1000 && code <= 4999 ? code : 1000, reason);
    });
    upstream.on('error', error => {
      logger('proxy.upstream_error', {name: error?.name, code: error?.code, message: String(error?.message || '').slice(0, 120)});
      fail(1011, 'upstream failure');
    });
  };

  client.on('message', async (data, isBinary) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!destination && !configured) {
      if (configuring || isBinary || bytes.length > 16384) return fail(1008, 'invalid setup');
      configuring = true;
      let setup;
      try {
        setup = JSON.parse(bytes.toString('utf8'));
        const rawHeaders = setup?.headers;
        const headerNames = Array.isArray(rawHeaders)
          ? rawHeaders.slice(0, 16).map(entry => {
              const candidate = Array.isArray(entry) ? entry[0] :
                entry && typeof entry === 'object' ? (entry.name ?? entry.key) : null;
              return typeof candidate === 'string'
                ? candidate.slice(0, 80).replace(/[^\x21-\x7E]/g, '?')
                : `<${Array.isArray(entry) ? 'pair' : typeof entry}>`;
            })
          : rawHeaders && typeof rawHeaders === 'object'
            ? Object.keys(rawHeaders).slice(0, 16).map(key => String(key).slice(0, 80).replace(/[^\x21-\x7E]/g, '?'))
            : [];
        const headerShape = Array.isArray(rawHeaders)
          ? rawHeaders.slice(0, 8).map(entry => Array.isArray(entry)
              ? `pair:${entry.length}:${typeof entry[0]}:${typeof entry[1]}`
              : entry && typeof entry === 'object'
                ? `object:${Object.keys(entry).slice(0, 8).join(',')}`
                : typeof entry)
          : rawHeaders === null ? 'null' : typeof rawHeaders;
        logger('proxy.setup_received', {
          hasUrl: typeof setup?.url === 'string',
          headerCount: Array.isArray(rawHeaders) ? rawHeaders.length : Object.keys(rawHeaders || {}).length,
          headerContainer: Array.isArray(rawHeaders) ? 'array' : typeof rawHeaders,
          headerShape,
          headerNames
        });
        await connect(setup?.url, setup?.headers);
      } catch (error) {
        logger('proxy.setup_error', {name: error?.name, code: error?.code, message: String(error?.message || '').slice(0, 120)});
        return fail(1008, 'invalid destination');
      }
      return;
    }
    if (bytes.length > timeouts.maxFrameBytes) return fail(1009, 'frame too large');
    if (!upstream || upstream.readyState !== upstream.OPEN) {
      if (queue.length >= timeouts.maxQueueFrames || queuedBytes + bytes.length > timeouts.maxQueueBytes) return fail(1013, 'queue full');
      queue.push({payload: isBinary ? bytes : bytes.toString('utf8'), binary: isBinary});
      queuedBytes += bytes.length;
      return;
    }
    touch();
    upstream.send(isBinary ? bytes : bytes.toString('utf8'), {binary: isBinary});
  });

  client.on('close', () => {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
    upstream?.close(1000);
  });

  if (destination) connect(destination).catch(() => fail(1011, 'invalid destination'));
}
