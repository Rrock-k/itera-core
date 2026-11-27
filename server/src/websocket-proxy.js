'use strict';

const http = require('node:http');
const https = require('node:https');

function proxyRequestHeaders(request, target) {
  const headers = { ...(request.headers || {}) };
  delete headers.host;
  delete headers['content-length'];
  headers.host = target.host;
  if (!headers['x-forwarded-host'] && request.headers?.host) headers['x-forwarded-host'] = request.headers.host;
  return headers;
}

function writeUpgradeResponse(socket, response) {
  socket.write(`HTTP/1.1 ${response.statusCode || 101} ${response.statusMessage || 'Switching Protocols'}\r\n`);
  const rawHeaders = Array.isArray(response.rawHeaders) ? response.rawHeaders : [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    socket.write(`${rawHeaders[index]}: ${rawHeaders[index + 1]}\r\n`);
  }
  socket.write('\r\n');
}

function proxyWebSocketUpgrade({ request, socket, head = Buffer.alloc(0), targetUrl }) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const transport = target.protocol === 'https:' ? https : http;
    const upstreamRequest = transport.request(target, {
      method: 'GET',
      headers: proxyRequestHeaders(request, target)
    });

    upstreamRequest.once('upgrade', (response, upstreamSocket, upstreamHead) => {
      writeUpgradeResponse(socket, response);
      if (head?.length) upstreamSocket.write(head);
      if (upstreamHead?.length) socket.write(upstreamHead);

      socket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => socket.destroy());
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
      resolve();
    });

    upstreamRequest.once('response', (response) => {
      socket.write(`HTTP/1.1 ${response.statusCode || 502} ${response.statusMessage || 'Bad Gateway'}\r\n`);
      for (const [name, value] of Object.entries(response.headers || {})) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) socket.write(`${name}: ${item}\r\n`);
        } else {
          socket.write(`${name}: ${value}\r\n`);
        }
      }
      socket.write('\r\n');
      response.pipe(socket);
      response.once('end', () => socket.end());
      resolve();
    });

    upstreamRequest.once('error', reject);
    upstreamRequest.end();
  });
}

module.exports = { proxyWebSocketUpgrade };
