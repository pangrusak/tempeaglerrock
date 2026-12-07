import test from 'node:test';
import assert from 'node:assert/strict';
import {handleHttpProxy} from '../src/http-proxy.js';

test('translates the Cronus HTTP envelope and returns binary response bytes', async () => {
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'POST',
      'x-cronus-url': Buffer.from('https://login.example/token').toString('base64'),
      'x-cronus-headers': Buffer.from('Authorization: Bearer test\\nContent-Type: application/octet-stream').toString('base64')
    },
    body: Buffer.from([0, 255, 4])
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://login.example/token');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, 'Bearer test');
      assert.equal(init.headers['Content-Type'], 'application/octet-stream');
      assert.deepEqual(new Uint8Array(init.body), new Uint8Array([0, 255, 4]));
      return new Response(new Uint8Array([9, 0, 255]), {status: 201, headers: {'content-type': 'application/octet-stream', 'x-result': 'ok'}});
    }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cronus-status'), '201');
  assert.equal(Buffer.from(response.headers.get('x-cronus-headers'), 'base64').toString(), 'content-type: application/octet-stream\nx-result: ok');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([9, 0, 255]));
});

test('rejects a Cronus HTTP destination outside the allowlist', async () => {
  const request = new Request('http://relay/__cronus/http', {method: 'POST', headers: {'x-cronus-method': 'GET', 'x-cronus-url': Buffer.from('https://evil.example/').toString('base64'), 'x-cronus-headers': Buffer.from('').toString('base64')}});
  const response = await handleHttpProxy(request, {allowedHosts: ['login.example'], fetchImpl: async () => { throw new Error('must not fetch'); }});
  assert.equal(response.status, 400);
  assert.match(await response.text(), /allowlist/i);
});
