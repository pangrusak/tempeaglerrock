import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_URL = 2048;
const allowedHeaders = new Set(['authorization', 'user-agent', 'accept', 'origin', 'x-request-id']);
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function publicIpv4Address(address) {
  const version = net.isIP(address);
  if (version !== 4) return false;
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

function publicAddress(address) {
  // Existing WS policy remains public-only (IPv4/IPv6). UDP uses publicIpv4Address.
  const version = net.isIP(address);
  if (version === 4) return publicIpv4Address(address);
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

function normalizeAndValidateHostname(hostname) {
  const normalized = normalizeHost(hostname);
  if (!normalized || !hostnamePattern.test(normalized)) throw new Error('invalid hostname');
  return normalized;
}

function parsePort(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) throw new Error('invalid port');
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  return port;
}

export async function validateDestination(raw, lookup = dns.lookup, allowedHosts = []) {
  if (typeof raw !== 'string' || raw.length > MAX_URL) throw new Error('invalid destination');
  let url;
  try { url = new URL(raw); } catch { throw new Error('invalid destination'); }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('destination must be ws/wss with no credentials or fragment');
  }
  const hostname = normalizeHost(url.hostname);
  if (!allowedHosts.some((host) => normalizeHost(host) === hostname)) throw new Error('destination host not allowlisted');
  const records = net.isIP(hostname)
    ? [{address: hostname, family: net.isIP(hostname)}]
    : await lookup(hostname, {all: true, verbatim: true});
  if (!records.length || records.some(({address}) => !publicAddress(address))) throw new Error('non-public destination blocked');
  return {url, address: records[0].address, family: records[0].family || net.isIP(records[0].address)};
}

export async function validateUdpDestination(hostname, port, lookup = dns.lookup, allowedHosts = [], allowedPorts = [19132]) {
  const normalizedHost = normalizeAndValidateHostname(hostname);
  const normalizedPort = parsePort(port);
  if (!Array.isArray(allowedPorts) || !allowedPorts.includes(normalizedPort)) throw new Error('destination UDP port not allowlisted');
  if (!allowedHosts.some((host) => normalizeHost(host) === normalizedHost)) throw new Error('destination host not allowlisted');
  const records = net.isIP(normalizedHost)
    ? [{address: normalizedHost, family: net.isIP(normalizedHost)}]
    : await lookup(normalizedHost, {all: true, verbatim: true});
  if (!records.length) throw new Error('non-public destination blocked');
  const ipv4 = records.find(({address}) => publicIpv4Address(address));
  if (!ipv4 || records.some(({address}) => !publicIpv4Address(address))) throw new Error('non-public destination blocked');
  return {hostname: normalizedHost, port: normalizedPort, address: ipv4.address, family: 4};
}

export function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') callback = options;
    const record = {address, family};
    if (options && typeof options === 'object' && options.all) callback(null, [record]);
    else callback(null, address, family);
  };
}

export function sanitizeHeaders(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid headers');
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (!allowedHeaders.has(lower) || typeof value !== 'string' || value.length > 512 || /[\r\n\0]/.test(value)) throw new Error('header not allowed');
    output[key] = value;
  }
  return output;
}

export const limits = Object.freeze({maxFrameBytes: 1024 * 1024, maxQueueBytes: 4 * 1024 * 1024, maxQueueFrames: 512, idleTimeoutMs: 120000, connectTimeoutMs: 10000});
export const udpLimits = Object.freeze({maxDatagramBytes: 1400, idleTimeoutMs: 120000, connectTimeoutMs: 10000});
