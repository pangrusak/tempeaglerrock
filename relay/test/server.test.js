import test from 'node:test';
import assert from 'node:assert/strict';
import {createRelayServer} from '../src/server.js';

async function withServer(options, run) {
  const {server} = createRelayServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('health endpoint confirms the relay process is live', async () => {
  await withServer({}, async (base) => {
    const response = await fetch(base + '/healthz');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
  });
});

test('HTTP CORS preflight permits only the configured game origin and ABI headers', async () => {
  await withServer({env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'}}, async (base) => {
    const response = await fetch(base + '/__cronus/http', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://eaglerrock.vercel.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-cronus-method,x-cronus-url,x-cronus-headers'
      }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://eaglerrock.vercel.app');
    assert.match(response.headers.get('access-control-allow-headers'), /x-cronus-url/i);
    assert.equal(response.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  });
});

test('HTTP CORS rejects origins outside the exact allowlist', async () => {
  await withServer({env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'}}, async (base) => {
    const response = await fetch(base + '/__cronus/http', {
      method: 'OPTIONS',
      headers: {Origin: 'https://attacker.example', 'Access-Control-Request-Method': 'POST'}
    });
    assert.equal(response.status, 403);
  });
});

test('HTTP proxy response retains CORS and exposes Cronus response headers', async () => {
  const fakeProxy = async (_request, response) => {
    response.writeHead(200, {'x-cronus-status': '200', 'x-cronus-headers': 'eA=='});
    response.end(new Uint8Array([1, 2, 3]));
  };
  await withServer({
    env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'},
    httpProxyImpl: fakeProxy
  }, async (base) => {
    const response = await fetch(base + '/__cronus/http', {
      method: 'POST',
      headers: {Origin: 'https://eaglerrock.vercel.app'}
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://eaglerrock.vercel.app');
    assert.match(response.headers.get('access-control-expose-headers'), /x-cronus-status/i);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([1, 2, 3]));
  });
});
