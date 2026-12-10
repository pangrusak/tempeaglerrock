const MAX_URL = 2048;
const MAX_BODY = 4 * 1024 * 1024;
const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const trustedHostSuffixes = ['xboxlive.com', 'minecraft-services.net', 'playfabapi.com'];
const trustedExactHosts = new Set([
  'play.enchanted.gg',
  'play.inpvp.net',
  'content1.prod.catalog.playfab.com',
  'nethernet.playhive.com',
  'play.megasmp.gg',
  'mco.lbsg.net',
  'mco.cubecraft.net',
  'play.galaxite.net'
]);

function decode(value, label, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value) || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error(`invalid ${label}`);
  return Buffer.from(value, 'base64').toString('utf8');
}

function parseHeaders(lines) {
  const headers = Object.create(null);
  if (!lines) return headers;
  for (const line of lines.split(/\r?\n/)) {
    // WASM emits LF-delimited headers and includes a final newline.
    if (line === '') continue;
    const at = line.indexOf(':');
    if (at <= 0) throw new Error('invalid request headers');
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\u0000-\u0008\u000A-\u001F\u007F]/.test(value)) throw new Error('invalid request headers');
    headers[name] = value;
  }
  return headers;
}

function validateUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || raw.length > MAX_URL) throw new Error('invalid destination');
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('invalid destination');
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const exactMatch = allowedHosts.some((host) => host === '*' || host.toLowerCase().replace(/\.$/, '') === hostname);
  const trustedProviderMatch = trustedHostSuffixes.some((suffix) => hostname === suffix || hostname.endsWith('.' + suffix));
  const bedrockPortRequest = url.port === '19132';
  if (!bedrockPortRequest && !exactMatch && !trustedProviderMatch && !trustedExactHosts.has(hostname)) throw new Error('destination host not allowlisted');
  return url;
}

export async function handleHttpProxy(request, {allowedHosts = [], fetchImpl = fetch, logger = () => {}} = {}) {
  const startedAt = Date.now();
  let hostname = null, method = null, signalingDetails = {};
  try {
    method = request.headers.get('x-cronus-method');
    if (!allowedMethods.has(method)) throw new Error('invalid method');
    const url = validateUrl(decode(request.headers.get('x-cronus-url'), 'URL'), allowedHosts);
    hostname = url.hostname;
    const headers = parseHeaders(decode(request.headers.get('x-cronus-headers') ?? '', 'headers', true));
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
    // Record NetherNet signaling without exposing the opaque NetworkID or SDP identity assertion.
    const isNetherNetSignaling = url.pathname === '/v1/join' || /^\/v1\/join\/[^/]+\/?$/.test(url.pathname);
    const diagnosticPath = isNetherNetSignaling
      ? (url.pathname === '/v1/join' ? '/v1/join' : '/v1/join/:networkId')
      : undefined;
    const requestContentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] || null;
    signalingDetails = isNetherNetSignaling
      ? {signaling: 'nethernet', path: diagnosticPath, requestContentType, requestBytes: body?.byteLength || 0}
      : {};
    logger('http.upstream_start', {method, hostname, ...signalingDetails});
    if (body && body.byteLength > MAX_BODY) throw new Error('request body too large');
    // Never let fetch follow an unchecked redirect to a different destination.
    // The guest can inspect Location and issue a new request, which is revalidated here.
    const upstream = await fetchImpl(url.toString(), {method, headers, body, redirect: 'manual'});
    const responseHeaders = [];
    upstream.headers.forEach((value, name) => responseHeaders.push(`${name}: ${value}`));
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const responseContentType = upstream.headers.get('content-type');
    logger('http.upstream_response', {method, hostname, status: upstream.status, bytes: bytes.byteLength, durationMs: Date.now() - startedAt,
      ...signalingDetails, ...(isNetherNetSignaling ? {responseContentType} : {})});
    return new Response(bytes, {
      status: 200,
      headers: {'x-cronus-status': String(upstream.status), 'x-cronus-headers': Buffer.from(responseHeaders.join('\n')).toString('base64')}
    });
  } catch (error) {
    // Fetch errors often wrap the useful socket/TLS/DNS failure in error.cause.
    // Log only diagnostic fields: never request headers, bodies, or credentials.
    logger('http.upstream_error', {method, hostname, durationMs: Date.now() - startedAt, ...signalingDetails,
      name: error?.name || 'Error', message: String(error?.message || 'unknown error').slice(0, 160),
      causeName: error?.cause?.name || null, causeCode: error?.cause?.code || null,
      causeMessage: String(error?.cause?.message || '').slice(0, 160)});
    return new Response(String(error.message || error), {status: 400, headers: {'x-cronus-error': String(error.message || error)}});
  }
}

export async function handleNodeHttpProxy(req, res, options) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) { res.writeHead(413); res.end('request body too large'); return; } chunks.push(chunk); }
  const request = new Request(`http://${req.headers.host || 'relay'}${req.url}`, {method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined, duplex: 'half'});
  const response = await handleHttpProxy(request, options);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}
