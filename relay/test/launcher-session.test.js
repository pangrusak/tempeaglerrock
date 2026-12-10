import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {Script} from 'node:vm';

const root = new URL('../../', import.meta.url);
const index = readFileSync(new URL('index.html', root), 'utf8');
const serviceWorker = readFileSync(new URL('sw.js', root), 'utf8');

test('launcher embeds one runtime session in UDP, DNS, and HTTP signaling bridges', () => {
  assert.match(index, /const netSession = crypto\.randomUUID\(\);/);
  assert.match(index, /const sessionLiteral = JSON\.stringify\(netSession\);/);
  assert.match(index, /__cronus\/udp\?session=/);
  assert.match(index, /__cronus\/dns\?v6=/);
  assert.match(index, /b64\(UTF8ToString\(headers\) \+ "\\\\nx-cronus-session: "/);
  assert.match(index, /x\.setRequestHeader\("x-cronus-session", \$\{sessionLiteral\}\)/);
});

test('service worker integrity metadata matches the generated launcher bytes', () => {
  const expectedBytes = Number(serviceWorker.match(/const INDEX_BYTES = (\d+);/)?.[1]);
  const expectedHash = serviceWorker.match(/const INDEX_SHA256 = "([0-9a-f]{64})";/)?.[1];
  assert.ok(Number.isSafeInteger(expectedBytes) && expectedBytes > 0);
  assert.ok(expectedHash);
  assert.equal(Buffer.byteLength(index), expectedBytes);
  assert.equal(createHash('sha256').update(index).digest('hex'), expectedHash);
});

test('generated launcher bridge inline script remains valid JavaScript', () => {
  const bridgeScript = [...index.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)]
    .map(match => match[1])
    .find(source => source.includes('const sessionLiteral = JSON.stringify(netSession);'));
  assert.ok(bridgeScript, 'session-aware bridge script must exist');
  assert.doesNotThrow(() => new Script(bridgeScript, {filename: 'index.html bridge'}));
});
