import test from 'node:test';
import assert from 'node:assert/strict';
import {createRelayServer} from '../src/server.js';
import {WebSocket} from 'ws';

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
        'Access-Control-Request-Headers': 'x-cronus-method,x-cronus-url,x-cronus-headers,x-cronus-session'
      }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://eaglerrock.vercel.app');
    assert.match(response.headers.get('access-control-allow-headers'), /x-cronus-url/i);
    assert.match(response.headers.get('access-control-allow-headers'), /x-cronus-session/i);
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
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

test('UDP WebSocket upgrade is available without a fixed upstream WebSocket URL', async () => {
  let attached = false;
  await withServer({
    env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'},
    attachUdpProxyImpl(client) {
      attached = true;
      client.close(1000, 'test complete');
    }
  }, async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp');
    const opened = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const closed = new Promise(resolve => ws.once('close', resolve));
    await opened;
    await closed;
    assert.equal(attached, true);
  });
});

test('UDP WebSocket derives a validated destination from query parameters', async () => {
  let destination;
  await withServer({
    env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'},
    attachUdpProxyImpl(_client, options) {
      destination = options.destination;
      _client.close(1000, 'test complete');
    }
  }, async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?host=mc.example.net&port=19132');
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(destination, {host: 'mc.example.net', port: 19132});
});

test('wildcard CORS permits arbitrary origins and legacy allowed-origins variable', async () => {
  await withServer({env: {CRONUS_ALLOWED_ORIGINS: '*'}}, async (base) => {
    const response = await fetch(base + '/__cronus/http', {
      method: 'OPTIONS',
      headers: {Origin: 'https://arbitrary-game.example', 'Access-Control-Request-Method': 'POST'}
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://arbitrary-game.example');
  });
});

test('wildcard CORS also permits WebSocket upgrades from arbitrary origins', async () => {
  let attached = false;
  await withServer({
    env: {CRONUS_ALLOWED_ORIGINS: '*', CRONUS_WS_ALLOWED_HOSTS: '*'},
    attachProxyImpl(client, options) {
      attached = options.allowedHosts.includes('*');
      client.close(1000, 'test complete');
    }
  }, async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/ws', {
      headers: {Origin: 'https://arbitrary-game.example'}
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
    assert.equal(attached, true);
  });
});

test('UDP host and port environment policies reach the UDP handler', async () => {
  let received;
  await withServer({
    env: {
      CRONUS_UDP_ALLOWED_HOSTS: 'server.example,other.example',
      CRONUS_UDP_ALLOWED_PORTS: '19132,20000'
    },
    attachUdpProxyImpl(client, options) {
      received = options;
      client.close(1000, 'test complete');
    }
  }, async (base) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?host=server.example&port=20000');
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(received.allowedHosts, ['server.example', 'other.example']);
  assert.deepEqual(received.allowedPorts, ['19132', '20000']);
});

test('DNS endpoint applies CORS and binds the lookup to the UDP session', async () => {
  let destination;
  const session = 'd9fcbf14-0d92-4e72-a8ad-18b29e30d8b1';
  await withServer({
    env: {CRONUS_ALLOWED_ORIGINS: '*', CRONUS_UDP_ALLOWED_HOSTS: '*'},
    resolveDnsImpl: async (hostname, v6) => {
      assert.equal(hostname, 'mc.example.net');
      assert.equal(v6, 0);
      return ['8.8.8.8'];
    },
    attachUdpProxyImpl(client, options) {
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'test complete');
      }).catch(error => client.close(1011, error.message));
    }
  }, async (base) => {
    const dnsResponse = await fetch(base + '/__cronus/dns?name=mc.example.net&v6=0&session=' + session, {
      headers: {Origin: 'https://any-game.example'}
    });
    assert.equal(dnsResponse.status, 200);
    assert.equal(dnsResponse.headers.get('access-control-allow-origin'), 'https://any-game.example');
    assert.deepEqual(await dnsResponse.json(), ['8.8.8.8']);
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session, {
      headers: {Origin: 'https://any-game.example'}
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(destination, {host: 'mc.example.net', address: '8.8.8.8', port: 19132});
});

test('DNS endpoint rejects a disallowed browser origin', async () => {
  await withServer({env: {CRONUS_CORS_ORIGINS: 'https://eaglerrock.vercel.app'}}, async (base) => {
    const response = await fetch(base + '/__cronus/dns?name=mc.example.net&v6=0', {
      headers: {Origin: 'https://other.example'}
    });
    assert.equal(response.status, 403);
  });
});
