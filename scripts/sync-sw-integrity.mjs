// Rewrites INDEX_BYTES and INDEX_SHA256 in sw.js so they match index.html.
// Run after every change to index.html: `npm run sync:sw`.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const index = await readFile(resolve(root, 'index.html'));
const swPath = resolve(root, 'sw.js');
let sw = await readFile(swPath, 'utf8');
const hash = createHash('sha256').update(index).digest('hex');
sw = sw.replace(/const INDEX_BYTES = \d+;/, `const INDEX_BYTES = ${index.byteLength};`)
       .replace(/const INDEX_SHA256 = "[0-9a-f]{64}";/, `const INDEX_SHA256 = "${hash}";`);
await writeFile(swPath, sw);
console.log(`sw.js now pins index.html: ${index.byteLength} bytes, sha256 ${hash}`);
