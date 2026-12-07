import {WebSocket} from 'ws';
import {limits, pinnedLookup, sanitizeHeaders, validateDestination} from './policy.js';

export function attachProxy(client, {
  lookup,
  WebSocketImpl = WebSocket,
  allowedHosts = [],
  validateDestinationImpl = validateDestination,
  timeouts = limits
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

  client.on('message', async (data, isBinary) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!configured) {
      if (configuring || isBinary || bytes.length > 16384) return fail(1008, 'invalid setup');
      configuring = true;
      let setup;
      try {
        setup = JSON.parse(bytes.toString('utf8'));
        const destination = await validateDestinationImpl(setup?.url, lookup, allowedHosts);
        if (client.readyState !== client.OPEN) return;
        upstream = new WebSocketImpl(destination.url, {
          headers: sanitizeHeaders(setup?.headers),
          lookup: pinnedLookup(destination.address, destination.family)
        });
      } catch {
        return fail(1008, 'invalid destination');
      }
      configured = true;
      upstream.on('open', () => {
        clearTimeout(connectTimer);
        touch();
        while (queue.length) upstream.send(queue.shift());
        queuedBytes = 0;
      });
      upstream.on('message', (payload, binary) => {
        touch();
        if (client.readyState === client.OPEN) client.send(payload, {binary});
      });
      upstream.on('close', (code, reason) => {
        clearTimeout(idleTimer);
        if (client.readyState === client.OPEN) client.close(code >= 1000 && code <= 4999 ? code : 1000, reason);
      });
      upstream.on('error', () => fail(1011, 'upstream failure'));
      return;
    }
    if (bytes.length > timeouts.maxFrameBytes) return fail(1009, 'frame too large');
    if (!upstream || upstream.readyState !== upstream.OPEN) {
      if (queue.length >= timeouts.maxQueueFrames || queuedBytes + bytes.length > timeouts.maxQueueBytes) return fail(1013, 'queue full');
      queue.push(isBinary ? bytes : bytes.toString('utf8'));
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
}
