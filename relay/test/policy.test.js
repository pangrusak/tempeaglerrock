import test from 'node:test';
import assert from 'node:assert/strict';
import {sanitizeHeaders, validateDestination} from '../src/policy.js';

const publicLookup = async () => [{address: '93.184.216.34', family: 4}];
test('accepts ws/wss destinations and sanitizes allowed headers', async () => {
  assert.equal((await validateDestination('wss://example.com', publicLookup)).protocol, 'wss:');
  assert.deepEqual(sanitizeHeaders({Authorization: 'Bearer x', 'user-agent': 'cronus'}), {Authorization: 'Bearer x', 'user-agent': 'cronus'});
});
test('rejects non-websocket, credentialed, and private destinations', async () => {
  await assert.rejects(validateDestination('https://example.com', publicLookup));
  await assert.rejects(validateDestination('wss://u:p@example.com', publicLookup));
  await assert.rejects(validateDestination('ws://127.0.0.1', publicLookup));
  await assert.rejects(validateDestination('wss://example.com', async () => [{address: '10.0.0.1', family: 4}]));
});
test('rejects unsafe headers', () => {
  assert.throws(() => sanitizeHeaders({'x-forwarded-for': '127.0.0.1'}));
  assert.throws(() => sanitizeHeaders({Authorization: 'x\r\nInjected: y'}));
});
