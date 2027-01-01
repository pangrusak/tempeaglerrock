import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;

function xmlText(xml, name) {
  const match = xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
  if (!match) return '';
  return match[1].trim()
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
  })[character]);
}

function discoverGateway(timeoutMs = 3500, logger = () => {}) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const locations = new Set();
    let settled = false;
    const targets = [
      'ssdp:all',
      'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      'urn:schemas-upnp-org:service:WANIPConnection:1',
      'urn:schemas-upnp-org:service:WANPPPConnection:1'
    ];
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const socket of sockets) {
        socket.removeAllListeners();
        try { socket.close(); } catch {}
      }
      if (error) reject(error);
      else if (locations.size) {
        logger('udp.upnp_ssdp_response', {locationCount: locations.size});
        resolve([...locations]);
      } else {
        logger('udp.upnp_ssdp_empty', {waitMs: timeoutMs, targetCount: targets.length});
        reject(new Error('no UPnP gateway answered SSDP discovery'));
      }
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    const interfaces = Object.values(os.networkInterfaces()).flat().filter(item => item &&
      (item.family === 'IPv4' || item.family === 4) && !item.internal &&
      !item.address.startsWith('127.') && !item.address.startsWith('169.254.'));
    for (const item of interfaces) {
      const socket = dgram.createSocket('udp4');
      sockets.add(socket);
      socket.on('error', error => {
        logger('udp.upnp_ssdp_interface_error', {code: error?.code || null});
        sockets.delete(socket);
        try { socket.close(); } catch {}
      });
      socket.on('message', message => {
        const text = message.toString('utf8');
        const match = text.match(/^location:\s*(\S+)/im);
        if (match) locations.add(match[1]);
      });
      socket.bind(0, item.address, () => {
        try { socket.setMulticastInterface(item.address); }
        catch (error) {
          logger('udp.upnp_ssdp_interface_error', {code: error?.code || null});
          return;
        }
        for (const target of targets) {
          const request = Buffer.from([
            'M-SEARCH * HTTP/1.1',
            `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
            'MAN: "ssdp:discover"',
            'MX: 2',
            `ST: ${target}`,
            '', ''
          ].join('\r\n'));
          socket.send(request, SSDP_PORT, SSDP_ADDRESS, error => {
            if (error) logger('udp.upnp_ssdp_send_error', {code: error.code || null});
          });
        }
      });
    }
    if (!interfaces.length) {
      finish(new Error('no active IPv4 interface available for UPnP discovery'));
    }
  });
}

async function localAddressFor(gatewayAddress) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', error => {
      try { socket.close(); } catch {}
      reject(error);
    });
    socket.connect(9, gatewayAddress, () => {
      const address = socket.address().address;
      socket.close();
      if (!net.isIPv4(address) || address.startsWith('127.')) {
        reject(new Error('could not determine the PC LAN IPv4 address'));
      } else resolve(address);
    });
  });
}

async function findControlService(location) {
  const response = await fetch(location, {signal: AbortSignal.timeout(4000)});
  if (!response.ok) throw new Error(`UPnP gateway description returned HTTP ${response.status}`);
  const description = await response.text();
  const base = xmlText(description, 'URLBase') || location;
  const services = description.match(/<service\b[^>]*>[\s\S]*?<\/service>/gi) || [];
  for (const service of services) {
    const serviceType = xmlText(service, 'serviceType');
    const controlURL = xmlText(service, 'controlURL');
    if (!controlURL || !/(?:WANIPConnection|WANPPPConnection):\d+$/i.test(serviceType)) continue;
    const control = new URL(controlURL, base).toString();
    const address = new URL(location).hostname;
    return {serviceType, control, gatewayAddress: address};
  }
  throw new Error('UPnP gateway has no WANIPConnection or WANPPPConnection service');
}

function soapEnvelope(serviceType, action, fields) {
  const values = Object.entries(fields).map(([name, value]) =>
    `<${name}>${xmlEscape(value)}</${name}>`).join('');
  return `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${xmlEscape(serviceType)}">${values}</u:${action}></s:Body></s:Envelope>`;
}

async function soapRequest(service, action, fields) {
  const body = soapEnvelope(service.serviceType, action, fields);
  const response = await fetch(service.control, {
    method: 'POST',
    headers: {
      'content-type': 'text/xml; charset="utf-8"',
      soapaction: `"${service.serviceType}#${action}"`
    },
    body,
    signal: AbortSignal.timeout(4000)
  });
  if (response.ok) return;
  const responseBody = await response.text().catch(() => '');
  const code = responseBody.match(/<errorCode>(\d+)<\/errorCode>/i)?.[1];
  const description = responseBody.match(/<errorDescription>([^<]*)<\/errorDescription>/i)?.[1];
  throw new Error(`UPnP ${action} failed${code ? ` (${code}${description ? ` ${description}` : ''})` : ` with HTTP ${response.status}`}`);
}

export async function createUpnpPortMapper({logger = () => {}} = {}) {
  const locations = await discoverGateway(3500, logger);
  let service;
  let localAddress;
  let lastError;
  for (const location of locations) {
    try {
      const candidate = await findControlService(location);
      const address = await localAddressFor(candidate.gatewayAddress);
      service = candidate;
      localAddress = address;
      break;
    } catch (error) { lastError = error; }
  }
  if (!service) throw lastError || new Error('could not find a usable UPnP gateway');
  logger('udp.upnp_gateway_found', {service: service.serviceType, localAddress});

  return {
    async map(externalPort, internalPort, description) {
      await soapRequest(service, 'AddPortMapping', {
        NewRemoteHost: '',
        NewExternalPort: externalPort,
        NewProtocol: 'UDP',
        NewInternalPort: internalPort,
        NewInternalClient: localAddress,
        NewEnabled: 1,
        NewPortMappingDescription: description,
        NewLeaseDuration: 0
      });
      logger('udp.upnp_mapped', {port: externalPort, localPort: internalPort});
    },
    async unmap(externalPort) {
      try {
        await soapRequest(service, 'DeletePortMapping', {
          NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'UDP'
        });
        logger('udp.upnp_unmapped', {port: externalPort});
      } catch (error) {
        logger('udp.upnp_unmap_error', {port: externalPort, message: String(error?.message || error).slice(0, 100)});
      }
    }
  };
}
