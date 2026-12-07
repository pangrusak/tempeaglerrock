import http from 'node:http';
import {WebSocketServer} from 'ws';
import {attachProxy} from './proxy.js';
import {handleNodeHttpProxy} from './http-proxy.js';

const port = Number(process.env.PORT || 8787);
const allowedHosts = (process.env.CRONUS_WS_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);
const httpAllowedHosts = (process.env.CRONUS_HTTP_ALLOWED_HOSTS || process.env.CRONUS_WS_ALLOWED_HOSTS || '')
  .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
const server = http.createServer((request, response) => {
  if (new URL(request.url, 'http://relay').pathname === '/__cronus/http' && request.method === 'POST') {
    handleNodeHttpProxy(request, response, {allowedHosts: httpAllowedHosts}).catch(() => { if (!response.headersSent) { response.writeHead(502); response.end('proxy failure'); } });
    return;
  }
  response.writeHead(404); response.end('Not Found');
});
const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});

server.on('upgrade', (request, socket, head) => {
  let path;
  try { path = new URL(request.url, 'http://relay').pathname; } catch { return socket.destroy(); }
  if (!['/__cronus/ws', '/__cronus/udp'].includes(path)) return socket.destroy();
  const destination = path === '/__cronus/udp' ? process.env.CRONUS_UPSTREAM_URL : undefined;
  if (!allowedHosts.length || (path === '/__cronus/udp' && !destination)) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(request, socket, head, client => attachProxy(client, {allowedHosts, destination}));
});

server.listen(port, () => console.log('Cronus WS relay listening on ' + port + '; ' + allowedHosts.length + ' destination hosts allowlisted'));
