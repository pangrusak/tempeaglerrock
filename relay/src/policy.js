import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_URL = 2048;
const allowedHeaders = new Set(['authorization', 'user-agent', 'accept', 'origin', 'x-request-id']);

function privateAddress(address) {
  if (net.isIPv4(address)) {
    const p = address.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 0 || (p[0] === 169 && p[1] === 254);
  }
  const v = address.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb');
}

export async function validateDestination(raw, lookup = dns.lookup) {
  if (typeof raw !== 'string' || raw.length > MAX_URL) throw new Error('invalid destination');
  let url;
  try { url = new URL(raw); } catch { throw new Error('invalid destination'); }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash || url.pathname !== '/' || url.search) throw new Error('destination must be ws/wss with no credentials or path');
  if (net.isIP(url.hostname) && privateAddress(url.hostname)) throw new Error('private destination blocked');
  const records = await lookup(url.hostname, {all: true, verbatim: true});
  if (!records.length || records.some(({address}) => privateAddress(address))) throw new Error('private destination blocked');
  return url;
}

export function sanitizeHeaders(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid headers');
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (!allowedHeaders.has(lower) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || typeof value !== 'string' || value.length > 512 || /[\r\n\0]/.test(value)) throw new Error('header not allowed');
    output[key] = value;
  }
  return output;
}

export const limits = Object.freeze({maxFrameBytes: 1024 * 1024, maxQueueBytes: 4 * 1024 * 1024, maxQueueFrames: 512, idleTimeoutMs: 120000, connectTimeoutMs: 10000});
