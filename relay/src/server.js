import http from 'node:http';
import {WebSocketServer} from 'ws';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {attachProxy} from './proxy.js';
import {handleNodeHttpProxy} from './http-proxy.js';
import {resolveDns} from './dns.js';
import {attachUdpProxy} from './udp.js';

function csv(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

export function createRelayServer({env = process.env, attachProxyImpl = attachProxy, attachUdpProxyImpl = attachUdpProxy, httpProxyImpl = handleNodeHttpProxy} = {}) {
  const allowedHosts = csv(env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const httpAllowedHosts = csv(env.CRONUS_HTTP_ALLOWED_HOSTS || env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  const allowedOrigins = new Set(csv(env.CRONUS_CORS_ORIGINS ?? env.CRONUS_ALLOWED_ORIGINS ?? 'https://eaglerrock.vercel.app'));
  const udpAllowedHosts = csv(env.CRONUS_UDP_ALLOWED_HOSTS ?? '*');
  const udpAllowedPorts = csv(env.CRONUS_UDP_ALLOWED_PORTS ?? '19132');

  function originAllowed(origin) {
    return !origin || allowedOrigins.has('*') || allowedOrigins.has(origin);
  }

  function applyCors(request, response) {
    const origin = request.headers.origin;
    if (!originAllowed(origin)) return false;
    if (!origin) return true;
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'content-type, x-cronus-method, x-cronus-url, x-cronus-headers');
    response.setHeader('Access-Control-Expose-Headers', 'x-cronus-status, x-cronus-headers, x-cronus-error');
    response.setHeader('Access-Control-Max-Age', '600');
    return true;
  }

  const server = http.createServer(async (request, response) => {
    let pathname;
    try { pathname = new URL(request.url, 'http://relay').pathname; }
    catch { response.writeHead(400); response.end('Bad Request'); return; }

    if (pathname === '/healthz' && request.method === 'GET') {
      response.writeHead(200, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
      response.end('ok');
      return;
    }

    if (pathname === '/__cronus/dns' && request.method === 'GET') {
      const url = new URL(request.url, 'http://relay');
      const addresses = await resolveDns(url.searchParams.get('name'), Number(url.searchParams.get('v6') || 0));
      response.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      response.end(JSON.stringify(addresses));
      return;
    }

    if (pathname === '/__cronus/http' && (request.method === 'OPTIONS' || request.method === 'POST')) {
      if (!applyCors(request, response)) {
        response.writeHead(403); response.end('origin not allowed'); return;
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204); response.end(); return;
      }
      httpProxyImpl(request, response, {allowedHosts: httpAllowedHosts}).catch(() => {
        if (!response.headersSent) { response.writeHead(502); response.end('proxy failure'); }
      });
      return;
    }

    response.writeHead(404); response.end('Not Found');
  });

  const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});
  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://relay'); }
    catch { return socket.destroy(); }
    const pathname = url.pathname;
    if (!['/__cronus/ws', '/__cronus/udp'].includes(pathname)) return socket.destroy();

    if (!originAllowed(request.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }

    if (pathname === '/__cronus/udp') {
      const host = url.searchParams.get('host');
      const port = url.searchParams.get('port');
      const destination = host === null && port === null ? undefined : {host, port: Number(port)};
      wss.handleUpgrade(request, socket, head, client => attachUdpProxyImpl(client, {destination, allowedHosts: udpAllowedHosts, allowedPorts: udpAllowedPorts}));
      return;
    }

    if (!allowedHosts.length) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(request, socket, head, client => attachProxyImpl(client, {allowedHosts}));
  });

  return {server, allowedHosts, httpAllowedHosts, allowedOrigins, udpAllowedHosts, udpAllowedPorts};
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const {server, allowedHosts} = createRelayServer();
  server.listen(port, () => console.log('Cronus WS relay listening on ' + port + '; ' + allowedHosts.length + ' destination hosts allowlisted'));
}
