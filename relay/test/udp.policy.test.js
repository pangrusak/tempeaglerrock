import test from 'node:test';
import assert from 'node:assert/strict';
import {validateUdpDestination} from '../src/policy.js';

const allowed = ['play.example.net'];
const publicLookup = async () => [{address: '93.184.216.34', family: 4}];

test('accepts allowlisted hostname and pins resolved public IPv4 on Bedrock UDP port', async () => {
  const result = await validateUdpDestination('Play.Example.Net.', '19132', publicLookup, allowed);
  assert.deepEqual(result, {hostname: 'play.example.net', port: 19132, address: '93.184.216.34', family: 4});
});

test('rejects non-allowlisted UDP ports by default and accepts explicitly configured custom ports', async () => {
  await assert.rejects(validateUdpDestination('play.example.net', '19133', publicLookup, allowed), /port not allowlisted/i);
  const result = await validateUdpDestination('play.example.net', '19133', publicLookup, allowed, [19132, 19133]);
  assert.equal(result.port, 19133);
});

test('rejects invalid hostnames and ports', async () => {
  await assert.rejects(validateUdpDestination('bad_host', '19132', publicLookup, allowed));
  await assert.rejects(validateUdpDestination('-bad.example', '19132', publicLookup, allowed));
  for (const port of ['0', '65536', '19a', '-1', '']) await assert.rejects(validateUdpDestination('play.example.net', port, publicLookup, allowed));
});

test('rejects private/reserved and non-IPv4 DNS answers', async () => {
  for (const address of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '100.64.0.1', '203.0.113.10']) {
    await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address, family: 4}], allowed));
  }
  for (const address of ['::1', '2001:4860:4860::8888']) {
    await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [{address, family: 6}], allowed));
  }
  await assert.rejects(validateUdpDestination('play.example.net', '19132', async () => [
    {address: '93.184.216.34', family: 4}, {address: '10.0.0.1', family: 4}
  ], allowed));
});

test('requires exact allowlist entry', async () => {
  await assert.rejects(validateUdpDestination('sub.play.example.net', '19132', publicLookup, allowed));
  await assert.rejects(validateUdpDestination('play.example.net', '19132', publicLookup, []));
});
