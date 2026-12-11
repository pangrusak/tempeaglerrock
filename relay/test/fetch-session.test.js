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
