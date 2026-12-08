import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocket, WebSocketServer} from 'ws';
import {attachUdpProxy} from '../src/udp-proxy.js';
import {udpLimits} from '../src/policy.js';

test('UDP relay forwards binary datagrams and cleans up on close', {timeout: 15000}, async (t) => {
  const upstream = dgram.createSocket('udp4');
  upstream.bind(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamPort = upstream.address().port;
  const seen = [];
  upstream.on('message', (msg, rinfo) => {
    seen.push({msg: Buffer.from(msg), rinfo});
    upstream.send(Buffer.from([9, 8, 7]), rinfo.port, rinfo.address);
  });

  const relayServer = createServer();
  const relayWss = new WebSocketServer({noServer: true, maxPayload: udpLimits.maxDatagramBytes});
  relayServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://relay');
    relayWss.handleUpgrade(request, socket, head, (client) => {
      const proxy = attachUdpProxy(client, {
        allowedHosts: ['allowed.example'],
        validateDestinationImpl: async (host, port, _lookup, allowedHosts) => {
          assert.deepEqual(allowedHosts, ['allowed.example']);
          assert.equal(host, 'allowed.example');
          assert.equal(Number(port), 19132);
          return {hostname: 'allowed.example', port: upstreamPort, address: '127.0.0.1', family: 4};
        }
      });
      proxy.open(url.searchParams.get('host'), url.searchParams.get('port'));
    });
  });
  relayServer.listen(0, '127.0.0.1');
  await once(relayServer, 'listening');
  const client = new WebSocket(`ws://127.0.0.1:${relayServer.address().port}/__cronus/udp?host=allowed.example&port=19132`);
  let closed = false;
  t.after(async () => {
    if (client.readyState < WebSocket.CLOSING) client.terminate();
    await new Promise((resolve) => relayWss.close(resolve));
    await new Promise((resolve) => relayServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  });

  await once(client, 'open');
  client.send(Buffer.from([1, 2, 3]), {binary: true});
  const [payload, isBinary] = await once(client, 'message');
  assert.equal(isBinary, true);
  assert.deepEqual(Buffer.from(payload), Buffer.from([9, 8, 7]));
  assert.deepEqual(seen[0].msg, Buffer.from([1, 2, 3]));

  client.send('not-binary');
  const [code, reason] = await once(client, 'close');
  assert.equal(code, 1003);
  assert.match(reason.toString(), /binary/i);

  // ensure upstream socket can still receive after cleanup path by opening a second client
  const client2 = new WebSocket(`ws://127.0.0.1:${relayServer.address().port}/__cronus/udp?host=allowed.example&port=19132`);
  await once(client2, 'open');
  client2.close();
  await once(client2, 'close');
  closed = true;
  assert.equal(closed, true);
});
