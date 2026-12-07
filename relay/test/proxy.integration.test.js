import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocket, WebSocketServer} from 'ws';
import {attachProxy} from '../src/proxy.js';

test('forwards text and binary frames in both directions and mirrors upstream close', {timeout: 15000}, async (t) => {
  const upstreamServer = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(upstreamServer, 'listening');
  const upstreamPort = upstreamServer.address().port;
  let upstreamSocket;

  upstreamServer.on('connection', (socket) => {
    upstreamSocket = socket;
    socket.send('upstream-text');
    socket.send(Buffer.from([0, 1, 255]), {binary: true});
  });

  const relayServer = createServer();
  const relayWss = new WebSocketServer({noServer: true});
  relayServer.on('upgrade', (request, socket, head) => {
    relayWss.handleUpgrade(request, socket, head, (client) => {
      attachProxy(client, {
        allowedHosts: ['allowed.example'],
        validateDestinationImpl: async (raw, _lookup, allowedHosts) => {
          const requested = new URL(raw);
          assert.deepEqual(allowedHosts, ['allowed.example']);
          assert.equal(requested.hostname, 'allowed.example');
          return {
            url: new URL(`ws://127.0.0.1:${upstreamPort}/integration-test`),
            address: '127.0.0.1',
            family: 4
          };
        }
      });
    });
  });
  relayServer.listen(0, '127.0.0.1');
  await once(relayServer, 'listening');

  const client = new WebSocket(`ws://127.0.0.1:${relayServer.address().port}/__cronus/ws`);
  t.after(async () => {
    if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.terminate();
    if (upstreamSocket && upstreamSocket.readyState !== WebSocket.CLOSED) upstreamSocket.terminate();
    await new Promise((resolve) => relayWss.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
    await new Promise((resolve) => relayServer.close(resolve));
  });

  await once(client, 'open');
  const firstUpstreamText = once(client, 'message');
  const firstUpstreamBinary = once(client, 'message');
  client.send(JSON.stringify({
    url: 'wss://allowed.example/socket?session=test',
    headers: {Authorization: 'Bearer test'}
  }));

  const [textFrame, binaryFrame] = await Promise.all([firstUpstreamText, firstUpstreamBinary]);
  assert.equal(textFrame[0].toString(), 'upstream-text');
  assert.equal(textFrame[1], false);
  assert.deepEqual(textFrame[0], Buffer.from('upstream-text'));
  assert.deepEqual(binaryFrame[0], Buffer.from([0, 1, 255]));
  assert.equal(binaryFrame[1], true);

  const clientText = once(upstreamSocket, 'message');
  client.send('client-text');
  const [receivedText, receivedTextIsBinary] = await clientText;
  assert.equal(receivedText.toString(), 'client-text');
  assert.equal(receivedTextIsBinary, false);

  const clientBinary = once(upstreamSocket, 'message');
  client.send(Buffer.from([9, 8, 7]), {binary: true});
  const [receivedBinary, receivedBinaryIsBinary] = await clientBinary;
  assert.deepEqual(receivedBinary, Buffer.from([9, 8, 7]));
  assert.equal(receivedBinaryIsBinary, true);

  const clientClosed = once(client, 'close');
  upstreamSocket.close(4001, 'upstream complete');
  const [closeCode, closeReason] = await clientClosed;
  assert.equal(closeCode, 4001);
  assert.equal(closeReason.toString(), 'upstream complete');
});
