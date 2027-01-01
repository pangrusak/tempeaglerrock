const MAX_URL = 2048;
const MAX_BODY = 4 * 1024 * 1024;
const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const trustedHostSuffixes = ['xboxlive.com', 'minecraft-services.net', 'playfabapi.com', 'minecraft.net'];
// Microsoft account sign-in: the device code, the token exchange, and the
// Bedrock login chain. The guest sends these over the HTTP bridge.
const trustedAccountHosts = new Set([
  'login.live.com',
  'login.microsoftonline.com',
  'multiplayer.minecraft.net'
]);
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


function takeHeader(headers, name) {
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);
  if (!key) return null;
  const value = headers[key];
  delete headers[key];
  return value;
}

function mediaType(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

export function extractNetherNetCandidates(value) {
  const text = typeof value === 'string' ? value : '';
  const candidates = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const fields = line.slice(2).trim().split(/\s+/);
    if (fields.length < 8 || fields[6] !== 'typ') continue;
    const priority = Number(fields[3]);
    const port = Number(fields[5]);
    const transport = String(fields[2] || '').toLowerCase();
    if (transport !== 'udp' || !Number.isSafeInteger(priority) || priority < 0 ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !fields[4]) continue;
    candidates.push({
      address: fields[4],
      port,
      priority,
      type: String(fields[7]).toLowerCase(),
      transport
    });
  }
  return candidates;
}

function summarizeNetherNetSdp(value) {
  const text = typeof value === 'string' ? value : '';
  const candidates = extractNetherNetCandidates(text);
  const candidateTypes = new Set(candidates.map(candidate => candidate.type));
  const candidatePorts = new Set(candidates.map(candidate => candidate.port));
  const sctpPortMatch = text.match(/^a=sctp-port:(\d+)$/m);
  return {
    candidateCount: candidates.length,
    candidateTypes: [...candidateTypes].sort(),
    candidatePorts: [...candidatePorts].sort((a, b) => a - b),
    fingerprintCount: (text.match(/^a=fingerprint:/gm) || []).length,
    hasIdentity: /^a=identity:/m.test(text),
    hasApplicationMedia: /^m=application\s/m.test(text),
    hasEndOfCandidates: /^a=end-of-candidates$/m.test(text),
    hasIceOptionsTrickle: /^a=ice-options:.*\btrickle\b/m.test(text),
    sctpPort: sctpPortMatch ? Number(sctpPortMatch[1]) : null
  };
}

function validateUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || raw.length > MAX_URL) throw new Error('invalid destination');
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('invalid destination');
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const exactMatch = allowedHosts.some((host) => host === '*' || host.toLowerCase().replace(/\.$/, '') === hostname);
  const trustedProviderMatch = trustedHostSuffixes.some((suffix) => hostname === suffix || hostname.endsWith('.' + suffix));
  const bedrockPortRequest = url.port === '19132';
  if (!bedrockPortRequest && !exactMatch && !trustedProviderMatch && !trustedExactHosts.has(hostname) &&
      !trustedAccountHosts.has(hostname)) {
    // Name the rejected host: the guest only gets a generic error, and this is the
    // same hostname the success path already logs.
    const error = new Error('destination host not allowlisted');
    error.destinationHost = hostname;
    throw error;
  }
  return url;
}


const RETRYABLE_NETWORK_CODES = new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT']);
function networkFailureCodes(error, found = new Set(), seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) return [...found];
  seen.add(error); if (typeof error.code === 'string') found.add(error.code);
  if (error.cause) networkFailureCodes(error.cause, found, seen);
  if (Array.isArray(error.errors)) for (const item of error.errors) networkFailureCodes(item, found, seen);
  return [...found];
}
function isBedrockTlsFallback(url, error) {
  if (url.protocol !== 'https:' || url.port !== '19132') return false;
  const codes = networkFailureCodes(error);
  return codes.includes('ECONNRESET') || codes.includes('EPROTO') || codes.includes('ECONNREFUSED');
}
const retryDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fetchWithSafeRetries(fetchImpl, url, init, {method, hostname, logger}) {
  // Catalog/Search is a read-only PlayFab operation despite using POST. Retry
  // only this exact endpoint on connection failures; other POSTs may mutate state.
  const safePlayFabSearch = method === 'POST' &&
    hostname.toLowerCase() === '20ca2.playfabapi.com' &&
    /^\/catalog\/search\/?$/i.test(new URL(url).pathname);
  const maxAttempts = method === 'GET' || method === 'HEAD' || safePlayFabSearch ? 3 : 1;
  for (let attempt=1;;attempt++) { try { return await fetchImpl(url,init); } catch(error) {
    const codes=networkFailureCodes(error);
    if(!codes.some(code=>RETRYABLE_NETWORK_CODES.has(code))||attempt>=maxAttempts)throw error;
    logger('http.upstream_retry',{method,hostname,attempt,nextAttempt:attempt+1,networkCodes:codes.slice(0,8)});
    await retryDelay(150*attempt);
  }}
}

export async function handleHttpProxy(request, {allowedHosts = [], fetchImpl = fetch, logger = () => {}, onNetherNetOffer = null, onNetherNetAnswer = null, deferNetherNetAnswer = false} = {}) {
  const startedAt = Date.now();
  let hostname = null, method = null, signalingDetails = {};
  try {
    method = request.headers.get('x-cronus-method');
    if (!allowedMethods.has(method)) throw new Error('invalid method');
    const url = validateUrl(decode(request.headers.get('x-cronus-url'), 'URL'), allowedHosts);
    hostname = url.hostname;
    const headers = parseHeaders(decode(request.headers.get('x-cronus-headers') ?? '', 'headers', true));
    // The launcher also carries its correlation ID inside the encoded header block
    // for runtimes where custom transport headers are not preserved by XHR wrappers.
    const embeddedSession = takeHeader(headers, 'x-cronus-session');
    const transportSession = request.headers.get('x-cronus-session') || '';
    if (transportSession && embeddedSession && transportSession !== embeddedSession) {
      throw new Error('conflicting network session identifiers');
    }
    const networkSession = transportSession || embeddedSession || '';
    let body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
    // Record NetherNet signaling without exposing the opaque NetworkID or SDP identity assertion.
    const isNetherNetSignaling = url.pathname === '/v1/join' || /^\/v1\/join\/[^/]+\/?$/.test(url.pathname);
    const diagnosticPath = isNetherNetSignaling
      ? (url.pathname === '/v1/join' ? '/v1/join' : '/v1/join/:networkId')
      : undefined;
    const requestContentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] || null;
    const requestMediaType = mediaType(requestContentType);
    const sessionValid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(networkSession);
    let requestText = isNetherNetSignaling && requestMediaType === 'application/sdp' && body
      ? new TextDecoder('utf-8', {fatal: false}).decode(body)
      : '';
    signalingDetails = isNetherNetSignaling
      ? {signaling: 'nethernet', path: diagnosticPath, sessionValid,
          sessionSource: transportSession ? 'transport-header' : embeddedSession ? 'encoded-header-block' : 'missing',
          requestContentType, requestBytes: body?.byteLength || 0,
          ...(requestText ? {requestSdp: summarizeNetherNetSdp(requestText)} : {})}
      : {};
    logger('http.upstream_start', {method, hostname, ...signalingDetails});
    if (body && body.byteLength > MAX_BODY) throw new Error('request body too large');
    const isNetherNetOffer = method === 'POST' && /^\/v1\/join\/[^/]+\/?$/.test(url.pathname) &&
      requestMediaType === 'application/sdp' && sessionValid;
    if (isNetherNetOffer && typeof onNetherNetOffer === 'function') {
      try {
        const offerRoute = await onNetherNetOffer({session: networkSession, hostname, sdp: requestText});
        if (typeof offerRoute?.sdp === 'string' && offerRoute.sdp !== requestText) {
          requestText = offerRoute.sdp;
          body = new TextEncoder().encode(requestText);
          for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-length') delete headers[name];
          signalingDetails.requestBytes = body.byteLength;
          signalingDetails.requestSdp = summarizeNetherNetSdp(requestText);
          signalingDetails.offerCandidateRewritten = true;
          logger('nethernet.offer_candidate_rewritten', {hostname, sessionValid, candidateCount: 1});
        }
      }
      catch (error) {
        logger('nethernet.offer_tracking_error', {name: error?.name || 'Error'});
        if (error?.fatal) throw error;
      }
    }
    // Never let fetch follow an unchecked redirect to a different destination.
    // The guest can inspect Location and issue a new request, which is revalidated here.
    // Bedrock NetherNet servers on port 19132 serve signaling over plain HTTP. The guest asks for https,
    // which fails the TLS handshake (ECONNRESET) before any request is sent. Retry once over http only
    // in that case, so no request body is ever sent twice.
    const init = {method,headers,body,redirect:'manual'};
    const ctx = {method,hostname,logger};
    let upstream;
    try {
      upstream = await fetchWithSafeRetries(fetchImpl,url.toString(),init,ctx);
    } catch (error) {
      if (!isBedrockTlsFallback(url, error)) throw error;
      const plain = new URL(url.toString()); plain.protocol = 'http:';
      logger('http.bedrock_plain_fallback',{method,hostname,from:'https',to:'http'});
      upstream = await fetchWithSafeRetries(fetchImpl,plain.toString(),init,ctx);
    }
    const responseHeaders = [];
    upstream.headers.forEach((value, name) => responseHeaders.push(`${name}: ${value}`));
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const responseContentType = upstream.headers.get('content-type');
    const responseMediaType = mediaType(responseContentType);
    let responseDetails = {};
    let deferredNetherNetAnswer = null;
    if (isNetherNetSignaling && responseMediaType === 'application/sdp') {
      const responseSdp = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
      responseDetails.responseSdp = summarizeNetherNetSdp(responseSdp);
      if (isNetherNetOffer && upstream.status >= 200 && upstream.status < 300 && typeof onNetherNetAnswer === 'function') {
        const answer = {
            session: networkSession,
            hostname,
            secure: url.protocol === 'https:',
            candidates: extractNetherNetCandidates(responseSdp)
          };
        if (deferNetherNetAnswer) {
          deferredNetherNetAnswer = answer;
          responseDetails.udpCandidateRoute = {deferredUntilHttpResponseSent: true};
        } else {
          try {
            const route = await onNetherNetAnswer(answer);
            if (route && typeof route === 'object') {
              responseDetails.udpCandidateRoute = {
                accepted: route.accepted === true,
                reason: typeof route.reason === 'string' ? route.reason.slice(0, 80) : null,
                candidateType: typeof route.candidateType === 'string' ? route.candidateType : null,
                port: Number.isInteger(route.port) ? route.port : null,
                candidateCount: Number.isInteger(route.candidateCount) ? route.candidateCount : 1,
                authorization: typeof route.authorization === 'string' ? route.authorization : null
              };
            }
          } catch (error) {
            logger('nethernet.answer_tracking_error', {name: error?.name || 'Error'});
          }
        }
      }
    } else if (isNetherNetSignaling && url.pathname === '/v1/join' && responseMediaType === 'application/json') {
      try {
        const metadata = JSON.parse(new TextDecoder('utf-8', {fatal: false}).decode(bytes));
        responseDetails.serverMetadata = {
          valid: typeof metadata?.name === 'string' && Number.isFinite(metadata?.protocol) &&
            typeof metadata?.version === 'string' && Number.isFinite(metadata?.players) &&
            Number.isFinite(metadata?.maxPlayers),
          protocol: Number.isFinite(metadata?.protocol) ? metadata.protocol : null,
          version: typeof metadata?.version === 'string' ? metadata.version.slice(0, 32) : null,
          players: Number.isFinite(metadata?.players) ? metadata.players : null,
          maxPlayers: Number.isFinite(metadata?.maxPlayers) ? metadata.maxPlayers : null
        };
      } catch { responseDetails.serverMetadata = {valid: false}; }
    }
    logger('http.upstream_response', {method, hostname, status: upstream.status, bytes: bytes.byteLength, durationMs: Date.now() - startedAt,
      ...signalingDetails, ...(isNetherNetSignaling ? {responseContentType, ...responseDetails} : {})});
    const proxiedResponse = new Response(bytes, {
      status: 200,
      headers: {'x-cronus-status': String(upstream.status), 'x-cronus-headers': Buffer.from(responseHeaders.join('\n')).toString('base64')}
    });
    if (deferredNetherNetAnswer) proxiedResponse.cronusNetherNetAnswer = deferredNetherNetAnswer;
    return proxiedResponse;
  } catch (error) {
    // Fetch errors often wrap the useful socket/TLS/DNS failure in error.cause.
    // Log only diagnostic fields: never request headers, bodies, or credentials.
    const codes = networkFailureCodes(error);
    const upstreamNetworkFailure = codes.some(code => RETRYABLE_NETWORK_CODES.has(code)) ||
      (error?.name === 'TypeError' && /^fetch failed$/i.test(String(error?.message || '')));
    const status = upstreamNetworkFailure ? 502 : 400;
    const message = upstreamNetworkFailure ? 'upstream connection failed' : String(error.message || error);
    logger('http.upstream_error', {method, hostname: hostname || error?.destinationHost || null, status,
      durationMs: Date.now() - startedAt, ...signalingDetails,
      name: error?.name || 'Error', message: String(error?.message || 'unknown error').slice(0, 160),
      causeName: error?.cause?.name || null, causeCode: error?.cause?.code || null,
      causeMessage: String(error?.cause?.message || '').slice(0, 160), networkCodes: codes.slice(0, 8)});
    return new Response(message, {
      status,
      headers: {
        'x-cronus-error': message,
        ...(upstreamNetworkFailure ? {'x-cronus-status': '502'} : {})
      }
    });
  }
}

export async function handleNodeHttpProxy(req, res, options) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) { res.writeHead(413); res.end('request body too large'); return; } chunks.push(chunk); }
  const request = new Request(`http://${req.headers.host || 'relay'}${req.url}`, {method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined, duplex: 'half'});
  const response = await handleHttpProxy(request, {...options, deferNetherNetAnswer: true});
  const deferredNetherNetAnswer = response.cronusNetherNetAnswer;
  res.writeHead(response.status, Object.fromEntries(response.headers));
  const responseBody = Buffer.from(await response.arrayBuffer());
  await new Promise(resolveResponse => res.end(responseBody, resolveResponse));
  if (deferredNetherNetAnswer && typeof options?.onNetherNetAnswer === 'function') {
    await new Promise(resolveSettle => setTimeout(resolveSettle, 50));
    try {
      const route = await options.onNetherNetAnswer(deferredNetherNetAnswer);
      options?.logger?.('nethernet.answer_tracking_after_response', {
        accepted: route?.accepted === true,
        candidateType: route?.candidateType || null,
        port: Number.isInteger(route?.port) ? route.port : null,
        candidateCount: Number.isInteger(route?.candidateCount) ? route.candidateCount : null
      });
    } catch (error) {
      options?.logger?.('nethernet.answer_tracking_error', {name: error?.name || 'Error'});
    }
  }
}
