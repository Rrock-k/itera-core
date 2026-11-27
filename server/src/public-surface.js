'use strict';

const { HttpError } = require('./util');

// Gate listens on 0.0.0.0 inside its container and cloudflared publishes the
// whole origin (docs/telegram-tasks.md), so "the local operator" cannot be
// derived from the socket peer: host→container traffic and tunnel traffic both
// arrive from the docker bridge. What does separate them is how the request was
// addressed — a tunnel visitor reaches Gate through the published hostname and
// carries Cloudflare's forwarding headers, which no local caller sends.
//
// The public surface is therefore an explicit allowlist and everything else
// needs the master token. A route added tomorrow is closed by default.
//
// telegram-tasks-ingress.js carries the same allowlist for a standalone proxy
// that was never deployed — putting it here means the surface holds no matter
// what sits in front of Gate.

const LOCAL_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '::1']);

// Set by the edge in front of Gate. A visitor cannot strip them, so their
// presence is enough to classify a request as public even before the hostname.
const FORWARDING_HEADERS = Object.freeze([
  'cf-ray',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-visitor',
  'cf-worker',
  'forwarded',
  'true-client-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip'
]);

// The Telegram Mini App page plus the assets it loads, the Telegram API it
// calls (Gate verifies initData there), public previews (Gate verifies
// `preview.public` there) and a minimal health probe. Nothing else.
const PUBLIC_SURFACE = Object.freeze([
  { methods: ['GET', 'HEAD'], path: '/telegram/tasks' },
  { methods: ['GET', 'HEAD'], path: '/boundary-transport.js' },
  { methods: ['GET', 'HEAD'], path: '/extension-sidepanel.css' },
  { methods: ['GET', 'HEAD'], path: '/tasks-ui.js' },
  { methods: ['GET', 'HEAD'], path: '/tasks.css' },
  { methods: ['GET', 'HEAD'], path: '/tasks.js' },
  { methods: ['GET', 'HEAD'], path: '/api/health' },
  { methods: ['GET', 'POST'], prefix: '/api/telegram/' },
  { methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], prefix: '/preview/' }
]);

function normalizeHostname(value = '') {
  const host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  const bracketed = host.match(/^\[(.+)\](?::\d+)?$/);
  if (bracketed) return bracketed[1];
  return host.includes(':') && host.split(':').length === 2 ? host.split(':')[0] : host;
}

function publicHostnames(env = process.env) {
  const hosts = [];
  const publicUrl = String(env.ITERA_GATE_PUBLIC_URL || '').trim();
  if (publicUrl) {
    try {
      hosts.push(normalizeHostname(new URL(publicUrl).hostname));
    } catch {
      hosts.push(normalizeHostname(publicUrl));
    }
  }
  for (const host of String(env.ITERA_GATE_PUBLIC_HOSTNAMES || '').split(',')) {
    const normalized = normalizeHostname(host);
    if (normalized) hosts.push(normalized);
  }
  return hosts.filter(Boolean);
}

// 'local' means the request was addressed to Gate's own loopback origin without
// passing an edge — the same trust boundary as reading data/auth.json.
function requestExposure(request = {}, env = process.env) {
  const headers = request.headers || {};
  for (const name of FORWARDING_HEADERS) {
    if (String(headers[name] || '').trim()) return 'public';
  }

  // Absent Host means the request never crossed a network hop we can inspect
  // (in-process callers and tests); handleRequest already treats it as loopback.
  const host = normalizeHostname(headers.host);
  if (!host) return 'local';
  if (publicHostnames(env).includes(host)) return 'public';
  return LOCAL_HOSTNAMES.includes(host) ? 'local' : 'public';
}

function isPublicSurfaceRequest(method = 'GET', pathname = '') {
  const verb = String(method || 'GET').toUpperCase();
  const route = String(pathname || '');
  return PUBLIC_SURFACE.some((entry) => (
    entry.methods.includes(verb) &&
    (entry.path ? route === entry.path : route.startsWith(entry.prefix))
  ));
}

// Returns how the request is trusted: 'local' (loopback origin), 'public' (an
// allowlisted public route) or 'master' (public origin holding the token).
// Throws for everything else, so the operator UI, its API and every future
// route stay invisible from the tunnel.
function assertRequestExposure({ auth, request = {}, method, pathname, env = process.env } = {}) {
  const exposure = requestExposure(request, env);
  if (exposure === 'local') return 'local';

  const verb = String(method || request.method || 'GET').toUpperCase();
  if (isPublicSurfaceRequest(verb, pathname)) return 'public';
  if (auth && auth.isAuthorized(request.headers?.authorization)) return 'master';

  throw new HttpError(
    403,
    'This route is not part of the public surface. Reach it from the Gate host or authorize with the master token.',
    { method: verb, path: String(pathname || '') },
    'PUBLIC_SURFACE_FORBIDDEN'
  );
}

module.exports = {
  FORWARDING_HEADERS,
  LOCAL_HOSTNAMES,
  PUBLIC_SURFACE,
  assertRequestExposure,
  isPublicSurfaceRequest,
  publicHostnames,
  requestExposure
};
