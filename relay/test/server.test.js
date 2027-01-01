import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {createRelayServer} from '../src/server.js';
import {handleNodeHttpProxy} from '../src/http-proxy.js';
import {attachUdpProxy} from '../src/udp.js';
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


test('NetherNet SDP candidate replaces the default DNS port for the matching runtime session', async () => {
  const session = 'e2c0f4d1-6f19-4d28-a6a1-9a4e6a3f9d12';
  let proxyOptions;
  let destination;
  let attachedResolve;
  const udpAttached = new Promise(resolve => { attachedResolve = resolve; });

  await withServer({
    env: {CRONUS_UDP_ALLOWED_HOSTS: '*', CRONUS_UDP_ALLOWED_PORTS: '19132'},
    resolveDnsImpl: async () => ['8.8.8.8'],
    httpProxyImpl: async (_request, response, options) => {
      proxyOptions = options;
      await options.onNetherNetOffer({session, hostname: 'mc.example.net'});
      response.writeHead(200);
      response.end('ok');
    },
    attachUdpProxyImpl(client, options) {
      attachedResolve();
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'candidate routed');
      }).catch(error => client.close(1011, error.message));
    }
  }, async base => {
    const dnsResponse = await fetch(base + '/__cronus/dns?name=mc.example.net&v6=0&session=' + session);
    assert.equal(dnsResponse.status, 200);
    const httpResponse = await fetch(base + '/__cronus/http', {
      method: 'POST',
      headers: {'x-cronus-session': session}
    });
    assert.equal(httpResponse.status, 200);
    assert.ok(proxyOptions);

    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
    const opened = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const closed = new Promise(resolve => ws.once('close', resolve));
    await opened;
    await udpAttached;
    const route = await proxyOptions.onNetherNetAnswer({
      session,
      hostname: 'mc.example.net',
      candidates: [
        {address: '8.8.8.8', port: 52341, priority: 1694498815, type: 'srflx', transport: 'udp'}
      ]
    });
    assert.deepEqual(route, {accepted: true, candidateType: 'srflx', port: 52341,
      authorization: 'signaling-dns'});
    await closed;
  });

  assert.deepEqual(destination, {
    host: 'mc.example.net',
    address: '8.8.8.8',
    port: 52341,
    source: 'nethernet',
    candidateType: 'srflx',
    candidatePort: 52341
  });
});

test('NetherNet candidate routing rejects public IPs unrelated to the signaling hostname', async () => {
  const session = 'e2c0f4d1-6f19-4d28-a6a1-9a4e6a3f9d13';
  let route;
  let destination;
  await withServer({
    dnsSessionWaitMs: 10,
    env: {CRONUS_UDP_ALLOWED_HOSTS: '*', CRONUS_UDP_ALLOWED_PORTS: '19132'},
    resolveDnsImpl: async () => ['8.8.8.8'],
    httpProxyImpl: async (_request, response, options) => {
      await options.onNetherNetOffer({session, hostname: 'mc.example.net'});
      route = await options.onNetherNetAnswer({
        session,
        hostname: 'mc.example.net',
        candidates: [
          {address: '1.1.1.1', port: 19132, priority: 1694498815, type: 'srflx', transport: 'udp'}
        ]
      });
      response.writeHead(200);
      response.end('ok');
    },
    attachUdpProxyImpl(client, options) {
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'fallback selected');
      }).catch(error => client.close(1011, error.message));
    }
  }, async base => {
    await fetch(base + '/__cronus/dns?name=mc.example.net&v6=0&session=' + session);
    await fetch(base + '/__cronus/http', {method: 'POST', headers: {'x-cronus-session': session}});
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(route, {accepted: false, reason: 'no-public-candidate-authorized-by-tls-dns-or-host-allowlist'});
  assert.deepEqual(destination, {host: 'mc.example.net', address: '8.8.8.8', port: 19132});
});


test('numeric candidate DNS lookups do not overwrite the pinned NetherNet UDP port', async () => {
  const session = 'f3c0f4d1-6f19-4d28-a6a1-9a4e6a3f9d12';
  let destination;
  await withServer({
    env: {CRONUS_UDP_ALLOWED_HOSTS: '*', CRONUS_UDP_ALLOWED_PORTS: '19132'},
    resolveDnsImpl: async () => ['8.8.8.8'],
    httpProxyImpl: async (_request, response, options) => {
      await options.onNetherNetOffer({session, hostname: 'mc.example.net'});
      const route = await options.onNetherNetAnswer({
        session,
        hostname: 'mc.example.net',
        candidates: [
          {address: '8.8.8.8', port: 52341, priority: 1694498815, type: 'srflx', transport: 'udp'}
        ]
      });
      assert.deepEqual(route, {accepted: true, candidateType: 'srflx', port: 52341,
        authorization: 'signaling-dns'});
      response.writeHead(200);
      response.end('ok');
    },
    attachUdpProxyImpl(client, options) {
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'candidate retained');
      }).catch(error => client.close(1011, error.message));
    }
  }, async base => {
    await fetch(base + '/__cronus/dns?name=mc.example.net&v6=0&session=' + session);
    await fetch(base + '/__cronus/http', {method: 'POST', headers: {'x-cronus-session': session}});
    const ipResponse = await fetch(base + '/__cronus/dns?name=8.8.8.8&v6=0&session=' + session);
    assert.equal(ipResponse.status, 200);
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(destination, {
    host: 'mc.example.net',
    address: '8.8.8.8',
    port: 52341,
    source: 'nethernet',
    candidateType: 'srflx',
    candidatePort: 52341
  });
});


test('explicit UDP host allowlisting permits a public ICE candidate on a separate host IP', async () => {
  const session = 'f3c0f4d1-6f19-4d28-a6a1-9a4e6a3f9d13';
  let route;
  let destination;
  await withServer({
    env: {CRONUS_UDP_ALLOWED_HOSTS: 'mc.example.net', CRONUS_UDP_ALLOWED_PORTS: '19132'},
    resolveDnsImpl: async () => ['8.8.8.8'],
    httpProxyImpl: async (_request, response, options) => {
      await options.onNetherNetOffer({session, hostname: 'mc.example.net'});
      route = await options.onNetherNetAnswer({
        session,
        hostname: 'mc.example.net',
        candidates: [
          {address: '1.1.1.1', port: 26011, priority: 1694498815, type: 'srflx', transport: 'udp'}
        ]
      });
      response.writeHead(200);
      response.end('ok');
    },
    attachUdpProxyImpl(client, options) {
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'explicit candidate routed');
      }).catch(error => client.close(1011, error.message));
    }
  }, async base => {
    await fetch(base + '/__cronus/http', {method: 'POST', headers: {'x-cronus-session': session}});
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(route, {
    accepted: true, candidateType: 'srflx', port: 26011,
    authorization: 'explicit-host-allowlist'
  });
  assert.deepEqual(destination, {
    host: 'mc.example.net',
    address: '1.1.1.1',
    port: 26011,
    source: 'nethernet',
    candidateType: 'srflx',
    candidatePort: 26011
  });
});


test('relay status exposes only non-secret capability and build metadata', async () => {
  await withServer({
    env: {RAILWAY_GIT_COMMIT_SHA: 'test-commit-sha'}
  }, async base => {
    const response = await fetch(base + '/__cronus/status');
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').includes('application/json'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const status = await response.json();
    assert.deepEqual(status, {
      service: 'cronus-relay',
      version: 'nethernet-media-routing-v2',
      commit: 'test-commit-sha',
      features: {
        sessionCorrelatedSignaling: true,
        netherNetCandidateRouting: true,
        netherNetMediaRouting: true,
        numericIpv4Dns: true,
        legacyRakNetFallback: false,
        netherNetPublicUdpIngress: false
      }
    });
  });
});


test('NetherNet media reaches the advertised ICE port and the reply returns to the guest', async () => {
  const session = 'a1b2c3d4-1111-4222-8333-444455556666';
  const candidateAddress = '8.8.8.8';
  const udpServer = dgram.createSocket('udp4');
  const serverPacket = new Promise((resolve, reject) => {
    udpServer.once('message', (message, rinfo) => {
      udpServer.send(message, rinfo.port, rinfo.address, error => error && reject(error));
      resolve({message, rinfo});
    });
    udpServer.once('error', reject);
  });
  const withTimeout = (promise, message) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), 3000).unref?.())
  ]);
  await new Promise((resolve, reject) => {
    udpServer.once('error', reject);
    udpServer.bind(0, '127.0.0.1', resolve);
  });
  const candidatePort = udpServer.address().port;
  let connectedTo = null;
  let ws;

  try {
    await withServer({
      env: {CRONUS_UDP_ALLOWED_HOSTS: '*', CRONUS_UDP_ALLOWED_PORTS: '19132'},
      resolveDnsImpl: async () => [candidateAddress],
      httpProxyImpl: (request, response, options) => handleNodeHttpProxy(request, response, {
        ...options,
        fetchImpl: async () => new Response([
          'v=0',
          'a=fingerprint:sha-256 server',
          'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          `a=candidate:1 1 udp 1694498815 ${candidateAddress} ${candidatePort} typ srflx`,
          'a=end-of-candidates'
        ].join('\n'), {status: 200, headers: {'content-type': 'application/sdp'}})
      }),
      attachUdpProxyImpl(client, options) {
        attachUdpProxy(client, {
          ...options,
          createSocket() {
            const socket = dgram.createSocket('udp4');
            const connect = socket.connect.bind(socket);
            // The relay rejects loopback candidates. Keep the advertised address and port for
            // the assertions, but send the real datagram to the local fake server.
            socket.connect = (port, address, callback) => {
              connectedTo = {port, address};
              return connect(port, '127.0.0.1', callback);
            };
            return socket;
          }
        });
      }
    }, async base => {
      const signaling = await fetch(base + '/__cronus/http', {
        method: 'POST',
        headers: {
          'x-cronus-method': 'POST',
          'x-cronus-url': Buffer.from('http://join.example:19132/v1/join/network-1').toString('base64'),
          'x-cronus-headers': Buffer.from('Content-Type: application/sdp').toString('base64'),
          'x-cronus-session': session
        },
        body: ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          'a=candidate:2 1 udp 2130706431 192.0.2.10 45000 typ host'].join('\n')
      });
      assert.equal(signaling.headers.get('x-cronus-status'), '200');

      ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
      const opened = new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const replied = new Promise((resolve, reject) => {
        ws.once('message', data => resolve(Buffer.from(data)));
        ws.once('error', reject);
      });
      await opened;

      const bindingRequest = Buffer.alloc(20);
      bindingRequest.writeUInt16BE(0x0001, 0);
      bindingRequest.writeUInt32BE(0x2112a442, 4);
      ws.send(bindingRequest, {binary: true});

      const {message} = await withTimeout(serverPacket, 'STUN request did not reach the advertised candidate port');
      assert.deepEqual(message, bindingRequest);
      assert.deepEqual(connectedTo, {port: candidatePort, address: candidateAddress});
      assert.deepEqual(await withTimeout(replied, 'UDP reply did not return over the WebSocket'), bindingRequest);
      await new Promise(resolve => {
        ws.once('close', resolve);
        ws.close();
      });
    });
  } finally {
    ws?.close();
    udpServer.close();
  }
});

test('TLS-authenticated signaling may advertise a different public ICE candidate host', async () => {
  const session = 'f3c0f4d1-6f19-4d28-a6a1-9a4e6a3f9d14';
  let route;
  let destination;
  await withServer({
    env: {CRONUS_UDP_ALLOWED_HOSTS: '*', CRONUS_UDP_ALLOWED_PORTS: '19132'},
    resolveDnsImpl: async () => ['8.8.8.8'],
    httpProxyImpl: async (_request, response, options) => {
      await options.onNetherNetOffer({session, hostname: 'join.example.net'});
      route = await options.onNetherNetAnswer({
        session,
        hostname: 'join.example.net',
        secure: true,
        candidates: [
          {address: '1.1.1.1', port: 52341, priority: 1694498815, type: 'srflx', transport: 'udp'}
        ]
      });
      response.writeHead(200);
      response.end('ok');
    },
    attachUdpProxyImpl(client, options) {
      options.resolveDestination().then(value => {
        destination = value;
        client.close(1000, 'TLS candidate routed');
      }).catch(error => client.close(1011, error.message));
    }
  }, async base => {
    await fetch(base + '/__cronus/http', {method: 'POST', headers: {'x-cronus-session': session}});
    // A background server-list lookup must not replace the authenticated join candidate.
    const unrelatedDns = await fetch(base + '/__cronus/dns?name=featured.example&v6=0&session=' + session);
    assert.deepEqual(await unrelatedDns.json(), ['8.8.8.8']);
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/__cronus/udp?session=' + session);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await new Promise(resolve => ws.once('close', resolve));
  });
  assert.deepEqual(route, {
    accepted: true, candidateType: 'srflx', port: 52341,
    authorization: 'https-signaling'
  });
  assert.deepEqual(destination, {
    host: 'join.example.net',
    address: '1.1.1.1',
    port: 52341,
    source: 'nethernet',
    candidateType: 'srflx',
    candidatePort: 52341
  });
});
