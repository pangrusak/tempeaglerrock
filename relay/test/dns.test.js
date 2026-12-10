import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeIpv4MappedRecords, resolveDns} from '../src/dns.js';

test('resolves IPv4 names and encodes exact mapped records', async () => {
  const result = await resolveDns('example.com', 0, 4, async () => [
    {address: '93.184.216.34', family: 4},
  ]);
  assert.deepEqual(result, ['93.184.216.34']);
  assert.deepEqual([...encodeIpv4MappedRecords(result, 4)], [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 93, 184, 216, 34,
  ]);
});

test('honors the guest maximum and rejects unsafe or malformed answers', async () => {
  const lookup = async () => [
    {address: '93.184.216.34', family: 4},
    {address: '10.0.0.1', family: 4},
  ];
  assert.deepEqual(await resolveDns('example.com', 0, 1, lookup), []);
  assert.deepEqual(await resolveDns('example.com', 0, 4, async () => [
    {address: 'not-an-ip', family: 4},
  ]), []);
  assert.deepEqual(await resolveDns('bad host', 0, 4, lookup), []);
  assert.deepEqual(await resolveDns('example.com', 0, 4, async () => { throw new Error('NXDOMAIN'); }), []);
});

test('does not invent IPv6 support', async () => {
  assert.deepEqual(await resolveDns('example.com', 1, 4, async () => [
    {address: '93.184.216.34', family: 4},
  ]), []);
});


test('resolves public IPv4 literals and rejects private or documentation-only literals', async () => {
  let lookupCalls = 0;
  const lookup = async () => { lookupCalls++; return []; };
  assert.deepEqual(await resolveDns('8.8.8.8', 0, 4, lookup), ['8.8.8.8']);
  assert.equal(lookupCalls, 0);
  assert.deepEqual(await resolveDns('192.168.1.1', 0, 4, lookup), []);
  assert.deepEqual(await resolveDns('203.0.113.10', 0, 4, lookup), []);
  assert.deepEqual(await resolveDns('198.51.100.20', 0, 4, lookup), []);
});
