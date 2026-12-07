import {WebSocket} from 'ws';
import {limits, sanitizeHeaders, validateDestination} from './policy.js';

export function attachProxy(client, {lookup, WebSocketImpl = WebSocket, destination} = {}) {
  let upstream;
  let configured = false;
  let queuedBytes = 0;
  const queue = [];
  const timer = setTimeout(() => client.close(1013, 'setup timeout'), limits.connectTimeoutMs);
  const fail = (code, reason) => { clearTimeout(timer); if (client.readyState === client.OPEN) client.close(code, reason); upstream?.close(); };
  const connect = async (url, headers = {}) => {
    upstream = new WebSocketImpl(await validateDestination(url, lookup), {headers: sanitizeHeaders(headers)});
    configured = true;
    upstream.on('open', () => { clearTimeout(timer); while (queue.length) upstream.send(queue.shift()); queuedBytes = 0; });
    upstream.on('message', (payload, binary) => { if (client.readyState === client.OPEN) client.send(payload, {binary}); });
    upstream.on('close', (code, reason) => { if (client.readyState === client.OPEN) client.close(code >= 1000 && code <= 4999 ? code : 1000, reason); });
    upstream.on('error', () => fail(1011, 'upstream failure'));
  };
  if (destination) connect(destination).catch(() => fail(1011, 'invalid destination'));
  client.on('message', async (data, isBinary) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!configured) {
      if (isBinary || bytes.length > 16384) return fail(1008, 'invalid setup');
      let setup;
      try { setup = JSON.parse(bytes.toString('utf8')); await connect(setup?.url, setup?.headers); }
      catch { return fail(1008, 'invalid destination'); }
      return;
    }
    if (bytes.length > limits.maxFrameBytes) return fail(1009, 'frame too large');
    if (!upstream || upstream.readyState !== upstream.OPEN) {
      if (queue.length >= limits.maxQueueFrames || queuedBytes + bytes.length > limits.maxQueueBytes) return fail(1013, 'queue full');
      queue.push(isBinary ? bytes : bytes.toString('utf8')); queuedBytes += bytes.length; return;
    }
    upstream.send(isBinary ? bytes : bytes.toString('utf8'), {binary: isBinary});
  });
  client.on('close', () => { clearTimeout(timer); upstream?.close(1000); });
}
