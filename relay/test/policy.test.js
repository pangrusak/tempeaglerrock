import test from 'node:test';
import assert from 'node:assert/strict';
import {pinnedLookup, sanitizeHeaders, validateDestination} from '../src/policy.js';

const publicLookup = async () => [{address: '93.184.216.34', family: 4}];
const allowed = ['example.com'];

test('accepts allowlisted ws/wss destinations and pins the resolved address', async () => {
  const result = await validateDestination('wss://example.com', publicLookup, allowed);
  assert.equal(result.url.protocol, 'wss:');
  assert.equal(result.address, '93.184.216.34');
  assert.equal(result.family, 4);
  const lookup = pinnedLookup(result.address, result.family);
  await new Promise((resolve, reject) => lookup('attacker-controlled.example', {all: true}, (error, records) => {
    if (error) return reject(error);
    assert.deepEqual(records, [{address: '93.184.216.34', family: 4}]);
    resolve();
  }));
  assert.deepEqual(sanitizeHeaders({Authorization: 'Bearer x', 'user-agent': 'cronus'}), {Authorization: 'Bearer x', 'user-agent': 'cronus'});
});

test('normalizes Cronus WebSocket header pair arrays with a narrow allowlist', () => {
  assert.deepEqual(sanitizeHeaders([
    ['Accept-Language', 'en-US'],
    ['Authorization', 'Bearer token'],
    ['Signature', 'signature-value'],
    ['User-Agent', 'Cronus'],
    ['Sec-WebSocket-Protocol', 'chat']
  ]), {
    'Accept-Language': 'en-US',
    Authorization: 'Bearer token',
    Signature: 'signature-value',
    'User-Agent': 'Cronus',
    'Sec-WebSocket-Protocol': 'chat'
  });
});

test('rejects malformed, duplicate, excessive, and unapproved header pairs', () => {
  assert.throws(() => sanitizeHeaders([['Authorization', 'x', 'extra']]), /invalid header pair/);
  assert.throws(() => sanitizeHeaders([['Authorization']]), /invalid header pair/);
  assert.throws(() => sanitizeHeaders([['Authorization', 'one'], ['authorization', 'two']]), /duplicate header/);
  assert.throws(() => sanitizeHeaders([['x-forwarded-for', '127.0.0.1']]), /header not allowed/);
  assert.throws(() => sanitizeHeaders([['Authorization', 42]]), /header not allowed/);
  assert.throws(() => sanitizeHeaders([['Authorization', 'x\r\nInjected: y']]), /header not allowed/);
  assert.throws(() => sanitizeHeaders(Array.from({length: 33}, (_, i) => [`x-${i}`, 'x'])), /too many headers/);
});

test('reports rejected header metadata without exposing header values', () => {
  const rejected = [];
  assert.throws(() => sanitizeHeaders([
    ['Authorization', 'x'.repeat(8193)]
  ], details => rejected.push(details)), /header not allowed/);
  assert.deepEqual(rejected, [{
    headerName: 'Authorization',
    reason: 'value_too_long',
    valueType: 'string',
    valueLength: 8193
  }]);
  assert.equal(JSON.stringify(rejected).includes('x'.repeat(20)), false);
});

test('requires an exact host allowlist entry', async () => {
  await assert.rejects(validateDestination('wss://example.com', publicLookup));
  await assert.rejects(validateDestination('wss://sub.example.com', publicLookup, allowed));
  await assert.rejects(validateDestination('wss://example.com.evil.test', publicLookup, allowed));
});

test('wildcard permits arbitrary public WebSocket hostnames', async () => {
  const result = await validateDestination('wss://arbitrary.public.example/socket', publicLookup, ['*']);
  assert.equal(result.url.hostname, 'arbitrary.public.example');
  assert.equal(result.address, '93.184.216.34');
});

test('wildcard does not bypass public-address validation', async () => {
  await assert.rejects(validateDestination('ws://127.0.0.1', publicLookup, ['*']), /non-public/);
  await assert.rejects(validateDestination('wss://private.example', async () => [{address: '10.0.0.1', family: 4}], ['*']), /non-public/);
});

test('rejects non-websocket, credentialed, and private destinations while preserving URL paths', async () => {
  await assert.rejects(validateDestination('https://example.com', publicLookup, allowed));
  await assert.rejects(validateDestination('wss://u:p@example.com', publicLookup, allowed));
  const withPath = await validateDestination('wss://example.com/socket?token=abc', publicLookup, allowed);
  assert.equal(withPath.url.pathname, '/socket');
  assert.equal(withPath.url.search, '?token=abc');
  await assert.rejects(validateDestination('ws://127.0.0.1', publicLookup, ['127.0.0.1']));
  await assert.rejects(validateDestination('wss://example.com', async () => [{address: '10.0.0.1', family: 4}], allowed));
  await assert.rejects(validateDestination('wss://example.com', async () => [{address: '8.8.8.8', family: 4}, {address: '192.168.1.1', family: 4}], allowed));
});

test('rejects unsafe headers', () => {
  assert.throws(() => sanitizeHeaders({'x-forwarded-for': '127.0.0.1'}));
  assert.throws(() => sanitizeHeaders({Authorization: 'x\r\nInjected: y'}));
});


test('accepts real-world Xbox authorization headers while enforcing the 8 KiB ceiling', () => {
  const token = 'x'.repeat(2515);
  assert.equal(sanitizeHeaders([['Authorization', token]]).Authorization.length, 2515);
  assert.equal(sanitizeHeaders([['Authorization', 'x'.repeat(8192)]]).Authorization.length, 8192);
  assert.throws(() => sanitizeHeaders([['Authorization', 'x'.repeat(8193)]]), /header not allowed/);
  assert.throws(() => sanitizeHeaders([['User-Agent', 'x'.repeat(513)]]), /header not allowed/);
});
