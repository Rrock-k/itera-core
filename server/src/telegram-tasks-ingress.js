'use strict';

const http = require('node:http');
const transport = require('./boundary-transport');

// Narrow proxy for the Telegram Mini App. Nothing starts it today — cloudflared
// publishes Gate directly (docs/telegram-tasks.md) — so the surface it describes
// is now enforced inside Gate by public-surface.js. Keep the two lists in step
// if this process is ever put in front of Gate again.


const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 17375;
const DEFAULT_UPSTREAM_URL = 'http://itera:17373';
const MAX_REQUEST_BYTES = 1024 * 1024;
const PREVIEW_PATH_PATTERN = /^\/preview\/[^/]+\/\d+-[a-f0-9]{32}(?:\/.*)?$/;

const ROUTE_METHODS = new Map([
  ['/telegram/tasks', new Set(['GET', 'HEAD'])],
  ['/boundary-transport.js', new Set(['GET', 'HEAD'])],
  ['/tasks.js', new Set(['GET', 'HEAD'])],
  ['/tasks.css', new Set(['GET', 'HEAD'])],
  ['/tasks-ui.js', new Set(['GET', 'HEAD'])],
  ['/extension-sidepanel.css', new Set(['GET', 'HEAD'])],
  ['/api/telegram/tasks', new Set(['GET', 'POST'])]
]);

function routeAllowed(method = '', pathname = '') {
  const normalizedMethod = String(method || '').toUpperCase();
  const normalizedPath = String(pathname || '');
  if ((normalizedMethod === 'GET' || normalizedMethod === 'HEAD') && PREVIEW_PATH_PATTERN.test(normalizedPath)) {
    return true;
  }
  return ROUTE_METHODS.get(normalizedPath)?.has(normalizedMethod) === true;
}

function sendJson(response, statusCode, body) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow'
  });
  response.end(data);
}

async function readBody(request, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      const error = new Error('Request body is too large.');
      error.status = 413;
      error.code = 'TELEGRAM_INGRESS_BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function upstreamHeaders(request) {
  const headers = {};
  for (const name of ['accept', 'content-type', 'user-agent', 'x-telegram-init-data']) {
    const value = request.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  headers['x-forwarded-proto'] = 'https';
  return headers;
}

function responseHeaders(upstreamResponse, bodyLength) {
  const headers = {
    'Content-Length': bodyLength,
    'Cache-Control': upstreamResponse.headers.get('cache-control') || 'no-store',
    'X-Content-Type-Options': upstreamResponse.headers.get('x-content-type-options') || 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow'
  };
  for (const name of [
    'content-type',
    'content-security-policy',
    'cross-origin-opener-policy',
    'cross-origin-embedder-policy',
    'cross-origin-resource-policy',
    'referrer-policy'
  ]) {
    const value = upstreamResponse.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

function createTelegramTasksIngress(options = {}) {
  const upstreamUrl = new URL(
    options.upstreamUrl || process.env.ITERA_TELEGRAM_TASKS_UPSTREAM_URL || DEFAULT_UPSTREAM_URL
  );

  return http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url || '/', 'http://telegram-tasks-ingress.local');
    if (!routeAllowed(request.method, requestUrl.pathname)) {
      sendJson(response, 404, {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Not found.' }
      });
      return;
    }

    try {
      const body = request.method === 'POST' ? await readBody(request) : undefined;
      const target = new URL(`${requestUrl.pathname}${requestUrl.search}`, upstreamUrl);
      const upstreamResponse = await transport.http(target, {
        method: request.method,
        headers: upstreamHeaders(request),
        body
      });
      const data = request.method === 'HEAD'
        ? Buffer.alloc(0)
        : Buffer.from(await upstreamResponse.arrayBuffer());
      response.writeHead(
        upstreamResponse.status,
        responseHeaders(upstreamResponse, data.length)
      );
      response.end(data);
    } catch (error) {
      sendJson(response, Number(error.status || 502), {
        ok: false,
        error: {
          code: error.code || 'TELEGRAM_INGRESS_UPSTREAM_FAILED',
          message: error.status
            ? error.message
            : 'Telegram Tasks upstream is unavailable.'
        }
      });
    }
  });
}

if (require.main === module) {
  const host = process.env.HOST || DEFAULT_HOST;
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const server = createTelegramTasksIngress();
  server.listen(port, host, () => {
    console.log(`Itera Telegram Tasks ingress listening on http://${host}:${port}`);
  });
}

module.exports = {
  MAX_REQUEST_BYTES,
  PREVIEW_PATH_PATTERN,
  ROUTE_METHODS,
  createTelegramTasksIngress,
  routeAllowed
};
