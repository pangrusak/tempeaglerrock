import http from 'node:http';
import {WebSocketServer} from 'ws';
import {attachProxy} from './proxy.js';

const port = Number(process.env.PORT || 8787);
const server = http.createServer((_, res) => { res.writeHead(404); res.end('Not Found'); });
const wss = new WebSocketServer({noServer: true, maxPayload: 1024 * 1024});
server.on('upgrade', (request, socket, head) => {
  const path = new URL(request.url, 'http://relay').pathname;
  if (!['/__cronus/ws', '/__cronus/udp'].includes(path)) return socket.destroy();
  if (path === '/__cronus/udp' && !process.env.CRONUS_UPSTREAM_URL) return socket.destroy();
  wss.handleUpgrade(request, socket, head, client => attachProxy(client, path === '/__cronus/udp' ? {destination: process.env.CRONUS_UPSTREAM_URL} : {}));
});
server.listen(port, () => console.log(`Cronus WS relay listening on ${port}`));
