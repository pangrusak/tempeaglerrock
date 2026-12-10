import dns from 'node:dns/promises';
import net from 'node:net';

function validHostname(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 253 || name.endsWith('.')) return false;
  return name.split('.').every(label => label.length >= 1 && label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function unsafeAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b, c] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 88 && c === 99 || b === 168)) ||
      (a === 198 && (b >= 18 && b <= 19 || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  if (!net.isIPv6(address)) return true;
  const normalized = address.toLowerCase();
  if (normalized === '::' || normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb') ||
      normalized.startsWith('ff')) return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? unsafeAddress(mapped[1]) : false;
}

export async function resolveDns(name, v6, max = Infinity, lookup = dns.lookup) {
  if (v6 || !Number.isSafeInteger(max) && max !== Infinity || max < 0 || typeof name !== 'string') return [];
  if (net.isIPv4(name)) return unsafeAddress(name) ? [] : [name].slice(0, max);
  if (!validHostname(name)) return [];
  try {
    const records = await lookup(name, {all: true, verbatim: true});
    if (!Array.isArray(records) || !records.length || records.some(record => !record || unsafeAddress(record.address))) return [];
    return records.filter(record => record.family === 4 && net.isIPv4(record.address)).slice(0, max).map(record => record.address);
  } catch {
    return [];
  }
}

export function encodeIpv4MappedRecords(addresses, max = addresses.length) {
  const output = Buffer.alloc(Math.max(0, Math.min(addresses.length, max)) * 16);
  addresses.slice(0, max).forEach((address, index) => {
    const bytes = address.split('.').map(Number);
    const offset = index * 16;
    output[offset + 10] = 255;
    output[offset + 11] = 255;
    Buffer.from(bytes).copy(output, offset + 12);
  });
  return output;
}

export {unsafeAddress, validHostname};
