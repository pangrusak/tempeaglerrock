import http from 'node:http';
import {WebSocketServer} from 'ws';
import {attachProxy} from './proxy.js';
import {attachUdpProxy} from './udp-proxy.js';
import {handleNodeHttpProxy} from './http-proxy.js';
import {udpLimits} from './policy.js';

const port = Number(process.env.PORT || 8787);
const allowedHosts = (process.env.CRONUS_WS_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);
const udpAllowedHosts = (process.env.CRONUS_UDP_ALLOWED_HOSTS || '')
  .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
const httpAllowedHosts = (process.env.CRONUS_HTTP_ALLOWED_HOSTS || process.env.CRONUS_WS_ALLOWED_HOSTS || '')
  .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
const allowedOrigins = new Set((process.env.CRONUS_ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean));
const rateWindowMs = Number(process.env.CRONUS_RATE_WINDOW_MS || 60000);
const rateMax = Number(process.env.CRONUS_RATE_MAX || 60);
const rate = new Map();
function rateAllowed(ip) {
  const now = Date.now();
  const entry = rate.get(ip) || {count: 0, reset: now + rateWindowMs};
  if (now > entry.reset) { entry.count = 0; entry.reset = now + rateWindowMs; }
  entry.count += 1;
  rate.set(ip, entry);
  if (rate.size > 10000) for (const [k, v] of rate) if (now > v.reset) rate.delete(k);
  return entry.count <= rateMax;
}
function originAllowed(request) {
  if (!allowedOrigins.size) return true;
  const origin = request.headers.origin;
  return typeof origin === 'string' && allowedOrigins.has(origin);
}
function deny(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

const server = http.createServer((request, response) => {
  if (new URL(request.url, 'http://relay').pathname === '/__cronus/http' && request.method === 'POST') {
    handleNodeHttpProxy(request, response, {allowedHosts: httpAllowedHosts}).catch(() => { if (!response.headersSent) { response.writeHead(502); response.end('proxy failure'); } });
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
    if (!udpAllowedHosts.length) return deny(socket, 503, 'Service Unavailable');
    const host = url.searchParams.get('host');
    const portParam = url.searchParams.get('port');
    return udpWss.handleUpgrade(request, socket, head, (client) => {
      const proxy = attachUdpProxy(client, {allowedHosts: udpAllowedHosts});
      proxy.open(host, portParam);
    });
  }
  return socket.destroy();
});

server.listen(port, () => console.log(`Cronus relay listening on ${port}; ws hosts=${allowedHosts.length} udp hosts=${udpAllowedHosts.length}`));
