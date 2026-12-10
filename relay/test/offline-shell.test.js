import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('service worker integrity metadata matches the deployed launcher HTML', async () => {
  const [index, serviceWorker] = await Promise.all([
    readFile(resolve(repositoryRoot, 'index.html')),
    readFile(resolve(repositoryRoot, 'sw.js'), 'utf8')
  ]);
  const size = serviceWorker.match(/const INDEX_BYTES = (\\d+);/);
  const hash = serviceWorker.match(/const INDEX_SHA256 = "([a-f0-9]{64})";/);
  assert.ok(size, 'sw.js must declare INDEX_BYTES');
  assert.ok(hash, 'sw.js must declare INDEX_SHA256');
  assert.equal(index.byteLength, Number(size[1]), 'INDEX_BYTES must match index.html');
  assert.equal(createHash('sha256').update(index).digest('hex'), hash[1],
    'INDEX_SHA256 must match index.html');
});
