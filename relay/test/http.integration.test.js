import test from 'node:test';
import assert from 'node:assert/strict';
import {handleHttpProxy} from '../src/http-proxy.js';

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
  const request = new Request('http://relay/__cronus/http', {method: 'POST', headers: {'x-cronus-method': 'GET', 'x-cronus-url': Buffer.from('https://evil.example/').toString('base64'), 'x-cronus-headers': Buffer.from('').toString('base64')}});
  const response = await handleHttpProxy(request, {allowedHosts: ['login.example'], fetchImpl: async () => { throw new Error('must not fetch'); }});
  assert.equal(response.status, 400);
  assert.match(await response.text(), /allowlist/i);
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

test('does not treat lookalike hostnames as approved provider domains', async () => {
  for (const url of ['https://xboxlive.com.attacker.example/', 'https://notxboxlive.com/']) {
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
