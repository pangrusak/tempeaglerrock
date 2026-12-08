import test from 'node:test';
import assert from 'node:assert/strict';
import {validateUdpDestination} from '../src/policy.js';

const allowed = ['play.example.net'];

test('accepts allowlisted hostname and pins resolved public IPv4', async () => {
  const result = await validateUdpDestination('Play.Example.Net.', '19132', async () => [{address: '93.184.216.34', family: 4}], allowed);
  assert.deepEqual(result, {hostname: 'play.example.net', port: 19132, address: '93.184.216.34', family: 4});
});

test('rejects invalid hostnames and ports', async () => {
  await assert.rejects(validateUdpDestination('bad_host', '19132', async () => [{address: '203.0.113.10', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('-bad.example', '19132', async () => [{address: '203.0.113.10', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '0', async () => [{address: '203.0.113.10', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '65536', async () => [{address: '203.0.113.10', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19a', async () => [{address: '203.0.113.10', family: 4}], allowed));
});

test('rejects private/reserved and non-IPv4 DNS answers', async () => {
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '127.0.0.1', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '10.0.0.5', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '192.168.1.1', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '100.64.0.1', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '::1', family: 6}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '2001:4860:4860::8888', family: 6}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '203.0.113.10', family: 4}, {address: '10.0.0.1', family: 4}], allowed));
});

test('requires exact allowlist entry', async () => {
  await assert.rejects(validateUdpDestination('sub.play.example.net', '19132', async () => [{address: '203.0.113.10', family: 4}], allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address: '203.0.113.10', family: 4}], []));
});
