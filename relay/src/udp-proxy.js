import dgram from 'node:dgram';
import {udpLimits, validateUdpDestination} from './policy.js';

export function attachUdpProxy(client, {
  lookup,
  allowedHosts = [],
  allowedPorts = [19132],
  validateDestinationImpl = validateUdpDestination,
  createSocket = dgram.createSocket,
  timeouts = udpLimits
} = {}) {
  let socket;
  let opened = false;
  let idleTimer;
  const connectTimer = setTimeout(() => fail(1013, 'setup timeout'), timeouts.connectTimeoutMs);
  const fail = (code, reason) => {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
    if (client.readyState === client.OPEN) client.close(code, reason);
    try { socket?.close(); } catch {}
  };
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fail(1001, 'idle timeout'), timeouts.idleTimeoutMs);
  };

  return {
    async open(hostname, port) {
      let destination;
      try {
        destination = await validateDestinationImpl(hostname, port, lookup, allowedHosts, allowedPorts);
      } catch {
        return fail(1008, 'invalid destination');
      }
      if (client.readyState !== client.OPEN) return;
      socket = createSocket('udp4');
      opened = true;
      socket.on('message', (payload) => {
        touch();
        if (client.readyState === client.OPEN) client.send(payload, {binary: true});
      });
      socket.on('error', () => fail(1011, 'upstream failure'));
      socket.on('close', () => {
        clearTimeout(idleTimer);
        if (client.readyState === client.OPEN) client.close(1000, 'upstream closed');
      });
      try {
        await new Promise((resolve, reject) => {
          socket.once('error', reject);
          socket.connect(destination.port, destination.address, () => {
            socket.off('error', reject);
            resolve();
          });
        });
      } catch {
        return fail(1011, 'upstream failure');
      }
      clearTimeout(connectTimer);
      touch();

      client.on('message', (data, isBinary) => {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (!isBinary) return fail(1003, 'binary datagrams only');
        if (bytes.length > timeouts.maxDatagramBytes) return fail(1009, 'datagram too large');
        touch();
        socket.send(bytes);
      });
      client.on('close', () => {
        clearTimeout(connectTimer);
        clearTimeout(idleTimer);
        try { socket.close(); } catch {}
      });
    },
    fail,
    get opened() { return opened; }
  };
}
