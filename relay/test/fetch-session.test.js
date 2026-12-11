import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const index = await readFile(new URL('../../index.html', import.meta.url), 'utf8');

// Extract the sessionTransport array literal the launcher builds, then evaluate it with the session in scope.
function sessionTransportSource(session) {
  const start = index.indexOf('const sessionTransport = [');
  const end = index.indexOf('].join("\\n");', start);
  assert.ok(start > 0 && end > start, 'sessionTransport block not found');
  const arrayLiteral = index.slice(start + 'const sessionTransport = '.length, end + 1);
  return new Function('sessionLiteral', 'return ' + arrayLiteral + '.join("\\n");')(JSON.stringify(session));
}

test('worker fetch wrapper adds x-cronus-session to /__cronus/http requests only', async () => {
  const session = 'sess-123';
  const calls = [];
  const self = {fetch: async (input, init) => { calls.push({input, init}); return new Response('ok'); }};
  const context = vm.createContext({self, Headers, URL, Response, Object, String, atob, btoa, XMLHttpRequest: class {}});
  vm.runInContext(sessionTransportSource(session), context);

  await self.fetch('https://relay.example/__cronus/http', {method: 'POST', headers: {'x-cronus-method': 'GET'}});
  const bridged = new Headers(calls[0].init.headers);
  assert.equal(bridged.get('x-cronus-session'), session);
  assert.equal(bridged.get('x-cronus-method'), 'GET');

  await self.fetch('https://relay.example/__cronus/http', {method: 'POST', headers: {'x-cronus-session': 'already'}});
  assert.equal(new Headers(calls[1].init.headers).get('x-cronus-session'), 'already');

  await self.fetch('https://other.example/pack.zip', {method: 'GET'});
  assert.equal(calls[2].init.headers, undefined);
});

test('page fetch wrapper reads the session from window.__cronusNetSession', () => {
  assert.match(index, /window\.__cronusNetSession = netSession;/);
  assert.match(index, /includes\('\/__cronus\/http'\)&&window\.__cronusNetSession/);
});

test('debug panel records upstream failures as errors and opens with F8 while pointer-locked', () => {
  assert.match(index, /const upstreamBad=\(Number\(detail\.upstreamStatus\)>=400\)\|\|!!detail\.cronusError;/);
  assert.match(index, /if\(!r\.ok\|\|upstreamBad\)/);
  assert.match(index, /e\.key==='F8'/);
  assert.match(index, /document\.exitPointerLock\?\.\(\)/);
});

test('describeDatagram classifies STUN, DTLS and game packets without logging payloads', async () => {
  const {describeDatagram} = await import('../src/udp.js');
  const stun = Buffer.alloc(106);
  stun.writeUInt16BE(0x0001, 0);
  stun.writeUInt32BE(0x2112a442, 4);
  stun.fill(0xab, 8, 20);
  const s = describeDatagram(stun);
  assert.equal(s.kind, 'stun');
  assert.equal(s.stunType, '0x0001');
  assert.equal(s.stunTxid, 'ab'.repeat(12));
  assert.equal(s.bytes, 106);
  assert.equal(describeDatagram(Buffer.from([0x16, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])).kind, 'dtls');
  assert.equal(describeDatagram(Buffer.from([0x01, 0, 0, 0])).kind, 'raknet-or-game');
  assert.ok(!('payload' in describeDatagram(stun)));
});
