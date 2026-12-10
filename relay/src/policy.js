import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_URL = 2048;
const MAX_HEADER_COUNT = 32;
const MAX_HEADER_VALUE_LENGTH = 512;
const MAX_CREDENTIAL_HEADER_VALUE_LENGTH = 8192;
const allowedHeaders = new Set([
  'accept',
  'accept-language',
  'authorization',
  'origin',
  'signature',
  'sec-websocket-protocol',
  'user-agent',
  'x-request-id'
]);

function publicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (version === 6) {
    const value = address.toLowerCase().split('%')[0];
    const first = Number.parseInt(value.split(':')[0] || '0', 16);
    if (first < 0x2000 || first > 0x3fff) return false;
    if (/^2001:(?:0|2|10|1[1-9a-f]|20|db8)(?::|$)/.test(value)) return false;
    if (value.startsWith('2002:') || value.startsWith('3fff:')) return false;
    return true;
  }
  return false;
}

function normalizeHost(hostname) {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

export async function validateDestination(raw, lookup = dns.lookup, allowedHosts = []) {
  if (typeof raw !== 'string' || raw.length > MAX_URL) throw new Error('invalid destination');
  let url;
  try { url = new URL(raw); } catch { throw new Error('invalid destination'); }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('destination must be ws/wss with no credentials or fragment');
  }
  const hostname = normalizeHost(url.hostname);
  if (!allowedHosts.some((host) => host === '*' || normalizeHost(host) === hostname)) throw new Error('destination host not allowlisted');
  const records = net.isIP(hostname)
    ? [{address: hostname, family: net.isIP(hostname)}]
    : await lookup(hostname, {all: true, verbatim: true});
  if (!records.length || records.some(({address}) => !publicAddress(address))) throw new Error('non-public destination blocked');
  return {url, address: records[0].address, family: records[0].family || net.isIP(records[0].address)};
}

export function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') callback = options;
    const record = {address, family};
    if (options && typeof options === 'object' && options.all) callback(null, [record]);
    else callback(null, address, family);
  };
}

export function sanitizeHeaders(input = {}, onReject = () => {}) {
  let entries;
  if (Array.isArray(input)) {
    if (input.length > MAX_HEADER_COUNT) throw new Error('too many headers');
    entries = input.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error('invalid header pair');
      return entry;
    });
  } else if (input && typeof input === 'object') {
    entries = Object.entries(input);
  } else {
    throw new Error('invalid headers');
  }

  if (entries.length > MAX_HEADER_COUNT) throw new Error('too many headers');

  const output = {};
  const seen = new Set();
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) {
      throw new Error('invalid header name');
    }
    const lower = key.toLowerCase();
    if (seen.has(lower)) throw new Error('duplicate header');
    seen.add(lower);

    let rejection;
    if (!allowedHeaders.has(lower)) rejection = 'name_not_allowlisted';
    else if (typeof value !== 'string') rejection = 'value_not_string';
    else if (value.length > (lower === 'authorization' || lower === 'signature' ? MAX_CREDENTIAL_HEADER_VALUE_LENGTH : MAX_HEADER_VALUE_LENGTH)) rejection = 'value_too_long';
    else if (/[\r\n\0]/.test(value)) rejection = 'value_contains_control_character';

    if (rejection) {
      // Never include header values: Authorization and Signature may contain credentials.
      try {
        onReject({
          headerName: key,
          reason: rejection,
          valueType: typeof value,
          valueLength: typeof value === 'string' ? value.length : null
        });
      } catch {}
      throw new Error('header not allowed');
    }
    output[key] = value;
  }
  return output;
}

export const limits = Object.freeze({maxFrameBytes: 1024 * 1024, maxQueueBytes: 4 * 1024 * 1024, maxQueueFrames: 512, idleTimeoutMs: 120000, connectTimeoutMs: 10000});
