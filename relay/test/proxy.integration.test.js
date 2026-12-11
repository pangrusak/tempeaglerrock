import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {on, once} from 'node:events';
import {WebSocket, WebSocketServer} from 'ws';
import {attachProxy} from '../src/proxy.js';
import {limits} from '../src/policy.js';

test('forwards text and binary frames in both directions and mirrors upstream close', {timeout: 15000}, async (t) => {
  const upstreamServer = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(upstreamServer, 'listening');
  const upstreamPort = upstreamServer.address().port;
  let upstreamSocket;
  let upstreamRequest;

  upstreamServer.on('connection', (socket, request) => {
    upstreamSocket = socket;
    upstreamRequest = request;
    socket.send('upstream-text');
    socket.send(Buffer.from([0, 1, 255]), {binary: true});
  });

  const relayServer = createServer();
  const relayWss = new WebSocketServer({noServer: true});
  relayServer.on('upgrade', (request, socket, head) => {
    relayWss.handleUpgrade(request, socket, head, (client) => {
      if (request.url === '/udp') {
        return attachProxy(client, {
          destination: 'wss://allowed.example/fixed?mode=raw',
          allowedHosts: ['allowed.example'],
          logger: (event, details) => t.diagnostic(`udp proxy ${event}: ${JSON.stringify(details)}`),
          validateDestinationImpl: async (raw, _lookup, allowedHosts) => {
            assert.deepEqual(allowedHosts, ['allowed.example']);
            assert.equal(raw, 'wss://allowed.example/fixed?mode=raw');
            const destinationUrl = new URL(`ws://127.0.0.1:${upstreamPort}`);
            destinationUrl.pathname = '/fixed';
            destinationUrl.search = '?mode=raw';
            return {url: destinationUrl, address: '127.0.0.1', family: 4};
          }
        });
      }
      attachProxy(client, {
        timeouts: request.url === '/timeout' ? {...limits, connectTimeoutMs: 50} : limits,
        allowedHosts: ['allowed.example'],
        logger: (event, details) => t.diagnostic(`proxy ${event}: ${JSON.stringify(details)}`),
        validateDestinationImpl: async (raw, _lookup, allowedHosts) => {
          const requested = new URL(raw);
          assert.deepEqual(allowedHosts, ['allowed.example']);
          assert.equal(requested.hostname, 'allowed.example');
          assert.equal(requested.pathname, '/socket');
          assert.equal(requested.search, '?session=test');
          const destinationUrl = new URL(`ws://127.0.0.1:${upstreamPort}`);
          destinationUrl.pathname = requested.pathname;
          destinationUrl.search = requested.search;
          return {
            url: destinationUrl,
            address: '127.0.0.1',
            family: 4
          };
        }
      });
    });
  });
  relayServer.listen(0, '127.0.0.1');
  await once(relayServer, 'listening');

  const relayUrl = `ws://127.0.0.1:${relayServer.address().port}/__cronus/ws`;
  const client = new WebSocket(relayUrl);
  let timeoutClient;
  let fixedClient;
  t.after(async () => {
    if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.terminate();
    if (timeoutClient && (timeoutClient.readyState === WebSocket.OPEN || timeoutClient.readyState === WebSocket.CONNECTING)) timeoutClient.terminate();
    if (fixedClient && (fixedClient.readyState === WebSocket.OPEN || fixedClient.readyState === WebSocket.CONNECTING)) fixedClient.terminate();
    if (upstreamSocket && upstreamSocket.readyState !== WebSocket.CLOSED) upstreamSocket.terminate();
    await new Promise((resolve) => relayWss.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
    await new Promise((resolve) => relayServer.close(resolve));
  });

  await once(client, 'open');
  t.diagnostic('stage: relay client opened');
  const clientMessages = on(client, 'message');
  client.send(JSON.stringify({
    url: 'wss://allowed.example/socket?session=test',
    headers: [
      ['Accept-Language', 'en-US'],
      ['Authorization', 'Bearer test'],
      ['Signature', 'signature-test'],
      ['User-Agent', 'Cronus integration test'],
      ['Sec-WebSocket-Protocol', 'cronus-test']
    ]
  }));

  const textFrame = (await clientMessages.next()).value;
  const binaryFrame = (await clientMessages.next()).value;
  t.diagnostic('stage: received initial upstream text and binary frames');
  assert.equal(upstreamRequest.url, '/socket?session=test');
  assert.equal(upstreamRequest.headers.authorization, 'Bearer test');
  assert.equal(upstreamRequest.headers['accept-language'], 'en-US');
  assert.equal(upstreamRequest.headers.signature, 'signature-test');
  assert.equal(upstreamRequest.headers['user-agent'], 'Cronus integration test');
  assert.equal(upstreamRequest.headers['sec-websocket-protocol'], 'cronus-test');
  assert.equal(textFrame[0].toString(), 'upstream-text');
  assert.equal(textFrame[1], false);
  assert.deepEqual(textFrame[0], Buffer.from('upstream-text'));
  assert.deepEqual(binaryFrame[0], Buffer.from([0, 1, 255]));
  assert.equal(binaryFrame[1], true);

  const upstreamMessages = on(upstreamSocket, 'message');
  client.send('client-text');
  const [receivedText, receivedTextIsBinary] = (await upstreamMessages.next()).value;
  assert.equal(receivedText.toString(), 'client-text');
  assert.equal(receivedTextIsBinary, false);

  client.send(Buffer.from([9, 8, 7]), {binary: true});
  const [receivedBinary, receivedBinaryIsBinary] = (await upstreamMessages.next()).value;
  assert.deepEqual(receivedBinary, Buffer.from([9, 8, 7]));
  assert.equal(receivedBinaryIsBinary, true);

  const clientClosed = once(client, 'close');
  upstreamSocket.close(4001, 'upstream complete');
  const [closeCode, closeReason] = await clientClosed;
  t.diagnostic('stage: upstream close mirrored to client');
  assert.equal(closeCode, 4001);
  assert.equal(closeReason.toString(), 'upstream complete');

  timeoutClient = new WebSocket(`ws://127.0.0.1:${relayServer.address().port}/timeout`);
  await once(timeoutClient, 'open');
  t.diagnostic('stage: timeout client opened');
  const [timeoutCode, timeoutReason] = await once(timeoutClient, 'close');
  t.diagnostic('stage: timeout client closed');
  assert.equal(timeoutCode, 1013);
  assert.equal(timeoutReason.toString(), 'setup timeout');

  const fixedUpstreamConnection = once(upstreamServer, 'connection');
  fixedClient = new WebSocket(`ws://127.0.0.1:${relayServer.address().port}/udp`);
  await once(fixedClient, 'open');
  t.diagnostic('stage: fixed client opened');
  const [fixedUpstream] = await fixedUpstreamConnection;
  t.diagnostic('stage: fixed upstream connected');
  const fixedUpstreamMessages = on(fixedUpstream, 'message');
  fixedClient.send(Buffer.from([4, 5, 6]), {binary: true});
  const [fixedFrame, fixedFrameIsBinary] = (await fixedUpstreamMessages.next()).value;
  t.diagnostic('stage: fixed upstream received binary frame');
  assert.deepEqual(fixedFrame, Buffer.from([4, 5, 6]));
  assert.equal(fixedFrameIsBinary, true);
});
