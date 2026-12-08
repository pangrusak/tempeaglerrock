import http from 'node:http';
import {WebSocketServer} from 'ws';
import {attachProxy} from './proxy.js';
import {attachUdpProxy} from './udp-proxy.js';
import {handleNodeHttpProxy} from './http-proxy.js';
import {udpLimits} from './policy.js';
import {resolveDns} from './dns.js';

const port = Number(process.env.PORT || 8787);
const csv = (value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
const allowedHosts = csv(process.env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
const udpAllowedHosts = csv(process.env.CRONUS_UDP_ALLOWED_HOSTS).map((host) => host.toLowerCase());
const httpAllowedHosts = csv(process.env.CRONUS_HTTP_ALLOWED_HOSTS || process.env.CRONUS_WS_ALLOWED_HOSTS).map((host) => host.toLowerCase());
const configuredUdpPorts = csv(process.env.CRONUS_UDP_ALLOWED_PORTS || '19132').map((value) => /^\d+$/.test(value) ? Number(value) : NaN);
const udpAllowedPorts = configuredUdpPorts.length && configuredUdpPorts.every((value) => Number.isInteger(value) && value >= 1 && value <= 65535)
  ? configuredUdpPorts
  : [];
const allowedOrigins = new Set(csv(process.env.CRONUS_ALLOWED_ORIGINS || 'https://eaglerrock.vercel.app'));
const rateWindowMs = Number(process.env.CRONUS_RATE_WINDOW_MS || 60000);
const rateMax = Number(process.env.CRONUS_RATE_MAX || 60);
const rate = new Map();

function rateAllowed(ip) {
  const now = Date.now();
  const entry = rate.get(ip) || {count: 0, reset: now + rateWindowMs};
  if (now > entry.reset) { entry.count = 0; entry.reset = now + rateWindowMs; }
  entry.count += 1;
  rate.set(ip, entry);
  if (rate.size > 10000) for (const [key, value] of rate) if (now > value.reset) rate.delete(key);
  return entry.count <= rateMax;
}

function originAllowed(request) {
  const origin = request.headers.origin;
  return !origin || allowedOrigins.has(origin);
}

function applyHttpCors(request, response) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) return false;
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Vary', 'Origin');
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'content-type, x-cronus-method, x-cronus-url, x-cronus-headers');
  response.setHeader('Access-Control-Expose-Headers', 'x-cronus-status, x-cronus-headers, x-cronus-error');
  response.setHeader('Access-Control-Max-Age', '600');
  return true;
}

function deny(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url, 'http://relay').pathname;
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
    if (!applyHttpCors(request, response)) {
      response.writeHead(403); response.end('origin not allowed'); return;
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204); response.end(); return;
    }
    handleNodeHttpProxy(request, response, {allowedHosts: httpAllowedHosts}).catch(() => {
      if (!response.headersSent) { response.writeHead(502); response.end('proxy failure'); }
    });
    return;
  }
  response.writeHead(404); response.end('Not Found');
});

const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});
const udpWss = new WebSocketServer({noServer: true, maxPayload: udpLimits.maxDatagramBytes});

server.on('upgrade', (request, socket, head) => {
  let url;
  try { url = new URL(request.url, 'http://relay'); } catch { return socket.destroy(); }
  if (!originAllowed(request)) return deny(socket, 403, 'Forbidden');
  const ip = request.socket.remoteAddress || 'unknown';
  if (!rateAllowed(ip)) return deny(socket, 429, 'Too Many Requests');
  if (url.pathname === '/__cronus/ws') {
    if (!allowedHosts.length) return deny(socket, 503, 'Service Unavailable');
    return wss.handleUpgrade(request, socket, head, client => attachProxy(client, {allowedHosts}));
  }
  if (url.pathname === '/__cronus/udp') {
    if (!udpAllowedHosts.length || !udpAllowedPorts.length) return deny(socket, 503, 'Service Unavailable');
    const host = url.searchParams.get('host');
    const portParam = url.searchParams.get('port');
    return udpWss.handleUpgrade(request, socket, head, (client) => {
      const proxy = attachUdpProxy(client, {allowedHosts: udpAllowedHosts, allowedPorts: udpAllowedPorts});
      proxy.open(host, portParam);
    });
  }
  return socket.destroy();
});

server.listen(port, () => console.log(`Cronus relay listening on ${port}; ws hosts=${allowedHosts.length} udp hosts=${udpAllowedHosts.length} udp ports=${udpAllowedPorts.join(',')}`));
