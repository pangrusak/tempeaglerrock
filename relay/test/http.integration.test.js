import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {handleHttpProxy, extractNetherNetCandidates} from '../src/http-proxy.js';

test('translates LF-delimited Cronus headers, including the final newline, and returns binary response bytes', async () => {
  const cronusHeaders = [
    'accept: */*',
    'apikey: test-key',
    'client-id: NO_AUTH',
    'content-type: application/x-json-stream',
    'User-Agent: libhttpclient/1.0.0.0',
    ''
  ].join('\n');
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'POST',
      'x-cronus-url': Buffer.from('https://login.example/token').toString('base64'),
      'x-cronus-headers': Buffer.from(cronusHeaders).toString('base64')
    },
    body: Buffer.from([0, 255, 4])
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://login.example/token');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.accept, '*/*');
      assert.equal(init.headers.apikey, 'test-key');
      assert.equal(init.headers['client-id'], 'NO_AUTH');
      assert.equal(init.headers['content-type'], 'application/x-json-stream');
      assert.equal(init.headers['User-Agent'], 'libhttpclient/1.0.0.0');
      assert.deepEqual(new Uint8Array(init.body), new Uint8Array([0, 255, 4]));
      return new Response(new Uint8Array([9, 0, 255]), {status: 201, headers: {'content-type': 'application/octet-stream', 'x-result': 'ok'}});
    }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cronus-status'), '201');
  assert.equal(Buffer.from(response.headers.get('x-cronus-headers'), 'base64').toString(), 'content-type: application/octet-stream\nx-result: ok');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([9, 0, 255]));
});

test('accepts CRLF-delimited headers', async () => {
  const request = new Request('http://relay/__cronus/http', {
    method: 'GET',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://login.example/ping').toString('base64'),
      'x-cronus-headers': Buffer.from('Accept: */*\r\nUser-Agent: libhttpclient/1.0.0.0\r\n').toString('base64')
    }
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.Accept, '*/*');
      assert.equal(init.headers['User-Agent'], 'libhttpclient/1.0.0.0');
      return new Response('ok');
    }
  });
  assert.equal(response.status, 200);
});

test('rejects a Cronus HTTP destination outside the allowlist', async () => {
  const events = [];
  const request = new Request('http://relay/__cronus/http', {method: 'POST', headers: {'x-cronus-method': 'GET', 'x-cronus-url': Buffer.from('https://evil.example/').toString('base64'), 'x-cronus-headers': Buffer.from('').toString('base64')}});
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    logger: (event, details) => events.push({event, details}),
    fetchImpl: async () => { throw new Error('must not fetch'); }
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /allowlist/i);
  // The guest only sees a generic message, so the log names the refused host.
  assert.equal(events[0].details.hostname, 'evil.example');
  assert.equal(events[0].details.status, 400);
});


async function requestTo(url, fetchImpl = async () => new Response('ok'), allowedHosts = []) {
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from(url).toString('base64'),
      'x-cronus-headers': Buffer.from('\n').toString('base64')
    }
  });
  return handleHttpProxy(request, {allowedHosts, fetchImpl});
}

test('automatically permits official Xbox Live service subdomains', async () => {
  let fetched = false;
  const response = await requestTo('https://device.auth.xboxlive.com/device/authenticate', async () => {
    fetched = true;
    return new Response('ok');
  });
  assert.equal(response.status, 200);
  assert.equal(fetched, true);
});

test('automatically permits official Minecraft Services subdomains', async () => {
  const response = await requestTo('https://store.mktpl.minecraft-services.net/api/v1.0/session/config');
  assert.equal(response.status, 200);
});

test('automatically permits official PlayFab subdomains', async () => {
  const response = await requestTo('https://20CA2.playfabapi.com/Client/GetTitlePublicKey');
  assert.equal(response.status, 200);
});

test('automatically permits the Microsoft account sign-in and Bedrock login hosts', async () => {
  for (const url of [
    'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode',
    'https://login.live.com/oauth20_token.srf',
    'https://multiplayer.minecraft.net/authentication'
  ]) {
    let fetched = false;
    const response = await requestTo(url, async () => {
      fetched = true;
      return new Response('ok');
    });
    assert.equal(response.status, 200);
    assert.equal(fetched, true);
  }
});

test('does not treat lookalike hostnames as approved provider domains', async () => {
  for (const url of ['https://xboxlive.com.attacker.example/', 'https://notxboxlive.com/',
    'https://login.microsoftonline.com.attacker.example/', 'https://multiplayer.minecraft.net.attacker.example/']) {
    let fetched = false;
    const response = await requestTo(url, async () => {
      fetched = true;
      return new Response('bad');
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /allowlist/i);
    assert.equal(fetched, false);
  }
});

test('automatically permits the observed Enchanted GG multiplayer endpoint, including Bedrock port URLs', async () => {
  for (const url of ['http://play.enchanted.gg/v1/join', 'http://play.enchanted.gg:19132/v1/join']) {
    const response = await requestTo(url);
    assert.equal(response.status, 200);
  }
});

test('automatically permits the observed InPvP multiplayer endpoint, including Bedrock port URLs', async () => {
  for (const url of ['https://play.inpvp.net/v1/join', 'https://play.inpvp.net:19132/v1/join']) {
    const response = await requestTo(url);
    assert.equal(response.status, 200);
  }
});

test('does not permit lookalike Minecraft server hostnames', async () => {
  for (const url of ['https://evil-play.enchanted.gg/', 'https://play.inpvp.net.attacker.example/']) {
    let fetched = false;
    const response = await requestTo(url, async () => {
      fetched = true;
      return new Response('bad');
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /allowlist/i);
    assert.equal(fetched, false);
  }
});


test('allows the exact PlayFab catalog CDN host for thumbnail assets', async () => {
  let fetched = false;
  const response = await requestTo('https://content1.prod.catalog.playfab.com/pf-namespace/title/id/image_Thumbnail_0.jpg', async (_url, init) => {
    fetched = true;
    assert.equal(init.redirect, 'manual');
    return new Response('image', {headers: {'content-type': 'image/jpeg'}});
  });
  assert.equal(response.status, 200);
  assert.equal(fetched, true);
});

test('does not automatically follow upstream redirects', async () => {
  let fetchCount = 0;
  const response = await requestTo('https://play.enchanted.gg/v1/join', async (_url, init) => {
    fetchCount++;
    assert.equal(init.redirect, 'manual');
    return new Response('', {status: 302, headers: {location: 'https://attacker.example/'}});
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cronus-status'), '302');
  assert.equal(fetchCount, 1);
});

test('wildcard permits arbitrary HTTP and HTTPS destination hostnames', async () => {
  for (const url of ['https://arbitrary.example/path', 'http://another.example:8080/api']) {
    const response = await requestTo(url, async () => new Response('ok'), ['*']);
    assert.equal(response.status, 200);
  }
});

test('accepts an empty Cronus header block', async () => {
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://login.example/ping').toString('base64'),
      'x-cronus-headers': ''
    }
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    fetchImpl: async (_url, init) => {
      assert.deepEqual(init.headers, Object.create(null));
      return new Response('ok');
    }
  });
  assert.equal(response.status, 200);
});


test('logs NetherNet signaling stage without exposing NetworkID or SDP contents', async () => {
  const events = [];
  const networkId = '9876543210123456789';
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'POST',
      'x-cronus-url': Buffer.from(`https://join.example:19132/v1/join/${networkId}`).toString('base64'),
      'x-cronus-headers': Buffer.from(['Content-Type: application/sdp', ''].join('\n')).toString('base64'),
      'x-cronus-session': '12345678-1234-4abc-8def-1234567890ab'
    },
    body: ['v=0', 'a=fingerprint:sha-256 client', 'a=identity:private-player-assertion',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'a=candidate:1 1 udp 2130706431 192.0.2.10 45000 typ host',
      'a=end-of-candidates'].join('\n')
  });
  const response = await handleHttpProxy(request, {
    logger: (event, details) => events.push({event, details}),
    fetchImpl: async (_url, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['Content-Type'], 'application/sdp');
      assert.match(Buffer.from(init.body).toString(), /private-player-assertion/);
      return new Response(['v=0', 'a=fingerprint:sha-256 test',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'a=candidate:2 1 udp 1694498815 203.0.113.12 52341 typ srflx',
        'a=end-of-candidates'].join('\n'), {
        status: 200,
        headers: {'content-type': 'application/sdp'}
      });
    }
  });
  assert.equal(response.headers.get('x-cronus-status'), '200');
  const start = events.find(item => item.event === 'http.upstream_start');
  const finish = events.find(item => item.event === 'http.upstream_response');
  assert.equal(start.details.signaling, 'nethernet');
  assert.equal(start.details.path, '/v1/join/:networkId');
  assert.equal(start.details.requestContentType, 'application/sdp');
  assert.equal(start.details.sessionValid, true);
  assert.ok(start.details.requestBytes > 0);
  assert.deepEqual(start.details.requestSdp.candidateTypes, ['host']);
  assert.deepEqual(start.details.requestSdp.candidatePorts, [45000]);
  assert.equal(start.details.requestSdp.hasIdentity, true);
  assert.equal(start.details.requestSdp.hasApplicationMedia, true);
  assert.equal(finish.details.responseContentType, 'application/sdp');
  assert.deepEqual(finish.details.responseSdp.candidateTypes, ['srflx']);
  assert.deepEqual(finish.details.responseSdp.candidatePorts, [52341]);
  assert.equal(finish.details.responseSdp.hasEndOfCandidates, true);
  assert.equal(JSON.stringify(events).includes(networkId), false);
  assert.equal(JSON.stringify(events).includes('private-player-assertion'), false);
});

test('recognizes the NetherNet capability endpoint without logging response bodies', async () => {
  const events = [];
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://join.example:19132/v1/join').toString('base64'),
      'x-cronus-headers': ''
    }
  });
  const response = await handleHttpProxy(request, {
    logger: (event, details) => events.push({event, details}),
    fetchImpl: async () => new Response(JSON.stringify({name: 'Test', players: 2}), {
      headers: {'content-type': 'application/json'}
    })
  });
  assert.equal(response.headers.get('x-cronus-status'), '200');
  assert.equal(events[0].details.path, '/v1/join');
  assert.equal(events[0].details.signaling, 'nethernet');
  assert.equal(events[1].details.responseContentType, 'application/json');
  assert.equal(JSON.stringify(events).includes('Test'), false);
});


test('extracts UDP ICE candidates without accepting malformed or TCP candidates', () => {
  const sdp = [
    'v=0',
    'a=candidate:1 1 udp 2130706431 192.0.2.10 45000 typ host',
    'a=candidate:2 1 tcp 1694498815 192.0.2.10 9 typ host tcptype active',
    'a=candidate:3 1 udp 1694498815 203.0.113.12 52341 typ srflx raddr 10.0.0.1 rport 45000',
    'a=candidate:broken udp'
  ].join('\n');
  assert.deepEqual(extractNetherNetCandidates(sdp), [
    {address: '192.0.2.10', port: 45000, priority: 2130706431, type: 'host', transport: 'udp'},
    {address: '203.0.113.12', port: 52341, priority: 1694498815, type: 'srflx', transport: 'udp'}
  ]);
});


test('NetherNet signaling accepts SDP content types with charset parameters', async () => {
  const session = '12345678-1234-4abc-8def-1234567890ab';
  let offerTracked = false;
  let answerTracked = false;
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'POST',
      'x-cronus-url': Buffer.from('https://join.example:19132/v1/join/network-123').toString('base64'),
      'x-cronus-headers': Buffer.from('Content-Type: application/sdp; charset=utf-8').toString('base64'),
      'x-cronus-session': session
    },
    body: 'v=0'
  });
  const response = await handleHttpProxy(request, {
    logger: () => {},
    onNetherNetOffer: async context => {
      offerTracked = context.session === session && context.hostname === 'join.example';
    },
    onNetherNetAnswer: async context => {
      answerTracked = context.session === session && context.secure === true && context.candidates.length === 1 &&
        context.candidates[0].port === 52341;
      return {accepted: true, candidateType: 'srflx', port: 52341, authorization: 'signaling-dns'};
    },
    fetchImpl: async () => new Response([
      'v=0',
      'a=candidate:1 1 udp 1694498815 203.0.113.12 52341 typ srflx'
    ].join('\n'), {
      status: 200,
      headers: {'content-type': 'application/sdp; charset=utf-8'}
    })
  });
  assert.equal(response.headers.get('x-cronus-status'), '200');
  assert.equal(offerTracked, true);
  assert.equal(answerTracked, true);
});


test('recovers the runtime session from the encoded Cronus header block and never forwards it upstream', async () => {
  const session = '12345678-1234-4abc-8def-1234567890ab';
  let offerSession = null;
  let answerSession = null;
  const events = [];
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'POST',
      'x-cronus-url': Buffer.from('https://join.example/v1/join/network-123').toString('base64'),
      'x-cronus-headers': Buffer.from([
        'Content-Type: application/sdp',
        `x-cronus-session: ${session}`,
        ''
      ].join('\n')).toString('base64')
    },
    body: 'v=0'
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['join.example'],
    logger: (event, details) => events.push({event, details}),
    onNetherNetOffer: async context => { offerSession = context.session; },
    onNetherNetAnswer: async context => {
      answerSession = context.session;
      return {accepted: true, candidateType: 'srflx', port: 52341};
    },
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers['Content-Type'], 'application/sdp');
      assert.equal(init.headers['x-cronus-session'], undefined);
      return new Response([
        'v=0',
        'a=candidate:1 1 udp 1694498815 8.8.8.8 52341 typ srflx'
      ].join('\n'), {status: 200, headers: {'content-type': 'application/sdp'}});
    }
  });
  assert.equal(response.headers.get('x-cronus-status'), '200');
  assert.equal(offerSession, session);
  assert.equal(answerSession, session);
  const start = events.find(item => item.event === 'http.upstream_start');
  assert.equal(start.details.sessionSource, 'encoded-header-block');
});

test('retries transient GET socket failures and succeeds when upstream recovers', async () => {
 let attempts=0;const events=[];const request=new Request('http://relay/__cronus/http',{method:'POST',headers:{'x-cronus-method':'GET','x-cronus-url':Buffer.from('https://play.enchanted.gg/v1/join').toString('base64'),'x-cronus-headers':''}});
 const response=await handleHttpProxy(request,{logger:(event,details)=>events.push({event,details}),fetchImpl:async()=>{attempts++;if(attempts<3){const cause=Object.assign(new Error('reset'),{code:'ECONNRESET'});throw new TypeError('fetch failed',{cause:new AggregateError([cause],'connect failed')});}return new Response('ok');}});
 assert.equal(response.status,200);assert.equal(attempts,3);assert.equal(events.filter(x=>x.event==='http.upstream_retry').length,2);
});
test('never retries POST requests after transient network failures', async () => {
 let attempts=0;const request=new Request('http://relay/__cronus/http',{method:'POST',headers:{'x-cronus-method':'POST','x-cronus-url':Buffer.from('https://login.example/token').toString('base64'),'x-cronus-headers':''},body:'payload'});
 const response=await handleHttpProxy(request,{allowedHosts:['login.example'],fetchImpl:async()=>{attempts++;throw new TypeError('fetch failed',{cause:Object.assign(new Error('reset'),{code:'ECONNRESET'})});}});
 assert.equal(response.status,502);assert.equal(response.headers.get('x-cronus-status'),'502');assert.equal(response.headers.get('x-cronus-error'),'upstream connection failed');assert.equal(await response.text(),'upstream connection failed');assert.equal(attempts,1);
});


test('classifies exhausted upstream TCP resets as 502 gateway failures', async () => {
  const events = [];
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://mps.bagelsmp.com/v1/join').toString('base64'),
      'x-cronus-headers': ''
    }
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['mps.bagelsmp.com'],
    logger: (event, details) => events.push({event, details}),
    fetchImpl: async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), {code: 'ECONNRESET'})
      });
    }
  });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('x-cronus-status'), '502');
  assert.equal(response.headers.get('x-cronus-error'), 'upstream connection failed');
  assert.equal(await response.text(), 'upstream connection failed');
  const failure = events.find(item => item.event === 'http.upstream_error');
  assert.equal(failure.details.hostname, 'mps.bagelsmp.com');
  assert.equal(failure.details.status, 502);
  assert.deepEqual(failure.details.networkCodes, ['ECONNRESET']);
});

test('in-page diagnostics script parses and service worker integrity matches index.html', () => {
  const index = readFileSync(new URL('../../index.html', import.meta.url));
  const worker = readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');
  const source = index.toString('utf8');
  const marker = 'const MAX=400,entries=[];let errors=0,panel,list,count;';
  const at = source.indexOf(marker);
  const start = source.lastIndexOf('(() => {', at);
  const end = source.indexOf('</script>', start);
  assert.ok(at >= 0 && start >= 0 && end > start, 'diagnostics script exists in the launcher');
  assert.doesNotThrow(() => new vm.Script(source.slice(start, end)), 'diagnostics script has valid JavaScript syntax');
  assert.match(source, /cronusSessionTransport/);
  assert.match(source, /cronusSessionEmbedded/);
  assert.match(source, /x-cronus-error/);
  assert.match(source, /const sessionTransport =/);
  assert.ok(source.includes('X.prototype.setRequestHeader = function'));
  assert.ok(source.includes('state.url.includes("/__cronus/http")'));
  assert.ok(source.includes('.replaceAll(httpFrom'));
  assert.equal(index.byteLength, Number(worker.match(/const INDEX_BYTES = (\d+);/)[1]));
  assert.equal(createHash('sha256').update(index).digest('hex'), worker.match(/const INDEX_SHA256 = "([a-f0-9]+)";/)[1]);
});

test('falls back to plain HTTP for a Bedrock port 19132 request whose TLS handshake is reset', async () => {
  const seen = [];
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://mps.example.net:19132/v1/join').toString('base64'),
      'x-cronus-headers': ''
    }
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['mps.example.net'],
    fetchImpl: async (url) => {
      seen.push(url);
      if (url.startsWith('https:')) throw new TypeError('fetch failed', {cause: Object.assign(new Error('reset'), {code: 'ECONNRESET'})});
      return new Response('{"transportLayer":2}', {status: 200, headers: {'content-type': 'application/json'}});
    }
  });
  // GET retries the https attempt three times before the single plain-HTTP fallback.
  assert.deepEqual(seen, ['https://mps.example.net:19132/v1/join','https://mps.example.net:19132/v1/join','https://mps.example.net:19132/v1/join','http://mps.example.net:19132/v1/join']);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cronus-status'), '200');
});

test('does not fall back to plain HTTP for non-19132 ports or non-TLS failures', async () => {
  const seen = [];
  const request = new Request('http://relay/__cronus/http', {
    method: 'POST',
    headers: {
      'x-cronus-method': 'GET',
      'x-cronus-url': Buffer.from('https://login.example/token').toString('base64'),
      'x-cronus-headers': ''
    }
  });
  const response = await handleHttpProxy(request, {
    allowedHosts: ['login.example'],
    fetchImpl: async (url) => {
      seen.push(url);
      throw new TypeError('fetch failed', {cause: Object.assign(new Error('reset'), {code: 'ECONNRESET'})});
    }
  });
  assert.equal(seen.length, 3);
  assert.ok(seen.every(url => url.startsWith('https://login.example/')));
  assert.equal(response.status, 502);
});
