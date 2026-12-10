import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {attachUdpProxy, resolveUdpTarget} from '../src/udp.js';

class FakeClient extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  sent = [];
  close(code, reason) { this.closeInfo = {code, reason}; this.readyState = 3; this.emit('close'); }
  send(data, options) { this.sent.push({data: Buffer.from(data), options}); }
}

class FakeSocket extends EventEmitter {
  sent = [];
  connected = null;
  connect(port, address, callback) { this.connected = {port, address}; callback(); }
  send(data, callback) { this.sent.push(Buffer.from(data)); callback?.(null); }
  close() { this.closed = true; }
}

test('UDP target resolves and pins a public IPv4 address on Bedrock port 19132', async () => {
  const target = await resolveUdpTarget(
    {host: 'mc.example.net', port: 19132},
    async () => [{address: '8.8.8.8', family: 4}]
  );
  assert.deepEqual(target, {host: 'mc.example.net', address: '8.8.8.8', port: 19132});
});

test('UDP target rejects private DNS answers and non-Bedrock ports', async () => {
  await assert.rejects(
    resolveUdpTarget({host: 'mc.example.net', port: 19132}, async () => [{address: '192.168.1.10', family: 4}]),
    /public IPv4/
  );
  await assert.rejects(
    resolveUdpTarget({host: 'mc.example.net', port: 19133}, async () => [{address: '8.8.8.8', family: 4}]),
    /port not allowlisted/
  );
});

test('UDP WebSocket forwards binary datagrams in both directions without changing packet bytes', async () => {
  const client = new FakeClient();
  const socket = new FakeSocket();
  attachUdpProxy(client, {
    lookup: async () => [{address: '8.8.8.8', family: 4}],
    createSocket: () => socket
  });

  client.emit('message', Buffer.from(JSON.stringify({host: 'mc.example.net', port: 19132})), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(socket.connected, {port: 19132, address: '8.8.8.8'});

  const outbound = Buffer.from([0x01, 0x00, 0xff, 0x7f]);
  client.emit('message', outbound, true);
  assert.deepEqual(socket.sent, [outbound]);

  const inbound = Buffer.from([0x1c, 0x00, 0xaa, 0xbb]);
  socket.emit('message', inbound);
  assert.equal(client.sent.length, 1);
  assert.deepEqual(client.sent[0].data, inbound);
  assert.deepEqual(client.sent[0].options, {binary: true});

  client.close();
  assert.equal(socket.closed, true);
});

test('UDP WebSocket rejects malformed setup and never opens a socket', async () => {
  const client = new FakeClient();
  let opened = false;
  attachUdpProxy(client, {createSocket: () => { opened = true; return new FakeSocket(); }});
  client.emit('message', Buffer.from(JSON.stringify({host: '127.0.0.1', port: 19132})), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, false);
  assert.equal(client.closeInfo?.code, 1008);
});

test('UDP wildcard permits arbitrary public hostnames and configured ports', async () => {
  const target = await resolveUdpTarget(
    {host: 'any-server.example', port: 20000},
    async () => [{address: '8.8.8.8', family: 4}],
    {allowedHosts: ['*'], allowedPorts: ['*']}
  );
  assert.deepEqual(target, {host: 'any-server.example', address: '8.8.8.8', port: 20000});
});

test('UDP explicit host and port policies reject destinations outside configuration', async () => {
  const lookup = async () => [{address: '8.8.8.8', family: 4}];
  await assert.rejects(resolveUdpTarget({host: 'other.example', port: 19132}, lookup, {allowedHosts: ['mc.example'], allowedPorts: ['19132']}), /not allowlisted/);
  await assert.rejects(resolveUdpTarget({host: 'mc.example', port: 20000}, lookup, {allowedHosts: ['mc.example'], allowedPorts: ['19132']}), /port not allowlisted/);
});

test('UDP relay accepts the first raw guest datagram and resolves its target from the DNS session', async () => {
  const client = new FakeClient();
  const socket = new FakeSocket();
  attachUdpProxy(client, {
    resolveDestination: async () => ({host: 'mc.example.net', address: '8.8.8.8', port: 19132}),
    lookup: async () => [{address: '8.8.8.8', family: 4}],
    createSocket: () => socket
  });
  const firstPacket = Buffer.from([0x01, 0x00, 0xff, 0x7f]);
  client.emit('message', firstPacket, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(socket.connected, {port: 19132, address: '8.8.8.8'});
  assert.deepEqual(socket.sent, [firstPacket]);
});


test('UDP relay accepts a server candidate port only when supplied by the trusted signaling resolver', async () => {
  const client = new FakeClient();
  const socket = new FakeSocket();
  attachUdpProxy(client, {
    resolveDestination: async () => ({
      host: 'mc.example.net',
      address: '8.8.8.8',
      port: 52341,
      source: 'nethernet',
      candidateType: 'srflx'
    }),
    createSocket: () => socket
  });
  client.emit('message', Buffer.from([0x00, 0x01]), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(socket.connected, {port: 52341, address: '8.8.8.8'});
});

test('UDP relay does not trust a client-supplied NetherNet source marker', async () => {
  const client = new FakeClient();
  let opened = false;
  attachUdpProxy(client, {
    createSocket: () => { opened = true; return new FakeSocket(); }
  });
  client.emit('message', Buffer.from(JSON.stringify({
    host: 'mc.example.net', address: '8.8.8.8', port: 52341, source: 'nethernet'
  })), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, false);
  assert.equal(client.closeInfo?.code, 1008);
});
