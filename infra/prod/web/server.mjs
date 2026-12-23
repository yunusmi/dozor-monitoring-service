// Static server of the browser apps (web, admin, site) for the one-server deployment (T-406). node:http only, no dependencies.
//
// - Serves the build in STATIC_ROOT (GET and HEAD). Hashed assets (/assets/, /_astro/) are cached for a year, everything else
//   is revalidated (no-cache). Dot-files and paths that leave the root are never served.
// - SPA=on: a path without a file gets index.html (client routes of the web and admin apps); SPA=off: 404.html of the build or 404.
// - Every answer carries the security headers the apps require of their production server (apps/web/src/app/build/csp.ts,
//   apps/admin/vite.config.ts): the CSP header form from CSP_FILE (dist/csp.txt, read once at start; a missing file fails the start),
//   X-Content-Type-Options: nosniff, Referrer-Policy: no-referrer, X-Frame-Options: DENY; and Strict-Transport-Security (one year,
//   this host only) on every answer, proxied ones included, to a request the nearest proxy says came over HTTPS (viaHttps, T-435).
// - PROXY_TARGET (http://host:port): requests under PROXY_PREFIXES go to the API unchanged (method, path, headers, body), with
//   the peer address appended to X-Forwarded-For; WebSocket upgrades under WS_PREFIXES are piped through. STRIP_COOKIES=on drops
//   Cookie and Set-Cookie on the proxied path (the admin app, which must never carry the tenant session).
// - Nothing is logged per request: URLs carry tokens (heartbeat pings, reset links). Errors are logged by code only.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { request as httpRequest, createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};
const IMMUTABLE = ['/assets/', '/_astro/'];
// Hop-by-hop headers (RFC 9110 7.6.1) are not forwarded; the proxy sets its own framing.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const MAX_PATH = 2048;
const UPSTREAM_TIMEOUT_MS = 120_000;

export class ServerConfigError extends Error {}

function onOff(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new ServerConfigError(`${name}: on or off`);
}

function prefixes(name, value) {
  if (value === undefined || value.trim() === '') return [];
  const list = value.split(',').map((item) => item.trim());
  if (list.length > 32 || list.some((item) => !/^\/[A-Za-z0-9._~/-]{0,100}$/.test(item))) throw new ServerConfigError(`${name}: comma separated paths starting with /`);
  return list;
}

/** Reads the configuration once; every message names the variable, never a value. */
export function configFrom(env) {
  const root = env.STATIC_ROOT ?? '';
  if (root === '') throw new ServerConfigError('STATIC_ROOT is not set');
  let rootReal;
  try {
    if (!statSync(root).isDirectory()) throw new ServerConfigError('STATIC_ROOT: not a directory');
    rootReal = resolve(root);
  } catch (error) {
    if (error instanceof ServerConfigError) throw error;
    throw new ServerConfigError('STATIC_ROOT: cannot be read');
  }
  let csp = null;
  if ((env.CSP_FILE ?? '') !== '') {
    try {
      csp = readFileSync(env.CSP_FILE, 'utf8').trim();
    } catch {
      throw new ServerConfigError('CSP_FILE: cannot be read');
    }
    if (csp === '' || /[\r\n]/.test(csp)) throw new ServerConfigError('CSP_FILE: one non-empty line expected');
  }
  let target = null;
  if ((env.PROXY_TARGET ?? '') !== '') {
    let url;
    try {
      url = new URL(env.PROXY_TARGET);
    } catch {
      throw new ServerConfigError('PROXY_TARGET: not a URL');
    }
    if (url.protocol !== 'http:' || url.pathname !== '/' || url.search !== '' || url.username !== '' || url.password !== '') {
      throw new ServerConfigError('PROXY_TARGET: http://host:port only');
    }
    target = { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port === '' ? 80 : url.port) };
  }
  const proxied = prefixes('PROXY_PREFIXES', env.PROXY_PREFIXES);
  const websockets = prefixes('WS_PREFIXES', env.WS_PREFIXES);
  if ((proxied.length > 0 || websockets.length > 0) && target === null) throw new ServerConfigError('PROXY_PREFIXES/WS_PREFIXES need PROXY_TARGET');
  const rawPort = env.PORT ?? '';
  if (rawPort !== '' && (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) > 65_535)) throw new ServerConfigError('PORT: not a port number');
  const port = rawPort === '' ? 8080 : Number(rawPort);
  return {
    root: rootReal,
    csp,
    spa: onOff('SPA', env.SPA, false),
    target,
    proxied,
    websockets,
    stripCookies: onOff('STRIP_COOKIES', env.STRIP_COOKIES, false),
    host: env.HOST === undefined || env.HOST === '' ? '0.0.0.0' : env.HOST,
    port,
  };
}

/** One year for exactly this host: no includeSubDomains, no preload (infra/prod/caddy/Caddyfile says why). */
export const HSTS = 'max-age=31536000';
const MAX_PROTO_HEADER = 256;

/**
 * Did the visitor reach us over HTTPS. This server speaks plain HTTP only, so that is what the nearest proxy says in
 * X-Forwarded-Proto (its right-most entry; Caddy writes its own and drops what the client sent). The header is taken as it is: a
 * client that writes it itself on a plain HTTP request only gets Strict-Transport-Security on a plain HTTP answer, which a browser
 * ignores (RFC 6797 8.1), and over HTTPS the header is what we want anyway.
 */
export function viaHttps(req) {
  if (req.socket?.encrypted === true) return true;
  const header = req.headers['x-forwarded-proto'];
  if (typeof header !== 'string' || header.length > MAX_PROTO_HEADER) return false;
  return header.slice(header.lastIndexOf(',') + 1).trim().toLowerCase() === 'https';
}

function securityHeaders(config, req) {
  return {
    ...(config.csp === null ? {} : { 'content-security-policy': config.csp }),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    ...(viaHttps(req) ? { 'strict-transport-security': HSTS } : {}),
  };
}

const under = (path, list) => list.some((prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));

/** The file of a request path inside the root, or null. Never leaves the root, never a dot-file. */
export function fileOf(root, rawPath) {
  if (rawPath.length > MAX_PATH) return null;
  let path;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (path.includes('\0') || path.includes('\\')) return null;
  const segments = path.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment.startsWith('.'))) return null;
  const candidate = resolve(join(root, ...segments));
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  for (const file of [candidate, join(candidate, 'index.html')]) {
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // not there: try the next form
    }
  }
  return null;
}

function send(res, status, headers, file, method) {
  res.writeHead(status, headers);
  if (method === 'HEAD' || file === null) {
    res.end();
    return;
  }
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function serveStatic(config, req, res, pathname) {
  const base = securityHeaders(config, req);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...base, allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed\n');
    return;
  }
  let file = fileOf(config.root, pathname);
  let status = 200;
  if (file === null && config.spa && extname(pathname) === '') {
    // A client route of the app (no extension) gets the app; a missing asset stays a 404.
    file = fileOf(config.root, '/index.html');
  } else if (file === null) {
    status = 404;
    file = fileOf(config.root, '/404.html');
  }
  if (file === null) {
    res.writeHead(404, { ...base, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : 'Not Found\n');
    return;
  }
  const size = statSync(file).size;
  const cache = status === 200 && under(pathname, IMMUTABLE) ? 'public, max-age=31536000, immutable' : 'no-cache';
  send(res, status, { ...base, 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-length': size, 'cache-control': cache }, file, req.method);
}

/** The header names listed in a Connection header (they are hop-by-hop for this one connection, RFC 9110 7.6.1). */
function connectionTokensOf(value) {
  const list = Array.isArray(value) ? value.join(',') : String(value ?? '');
  return new Set(list.toLowerCase().split(',').map((token) => token.trim()).filter((token) => token !== ''));
}

/** Request headers for the API: hop-by-hop dropped, X-Forwarded-For extended with the peer, cookies dropped when asked. */
export function forwardHeaders(config, req, keepUpgrade) {
  const headers = {};
  const connectionTokens = connectionTokensOf(req.headers.connection);
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];
    const lower = name.toLowerCase();
    if (lower === 'x-forwarded-for') continue;
    if (config.stripCookies && lower === 'cookie') continue;
    if (!keepUpgrade && (HOP_BY_HOP.has(lower) || connectionTokens.has(lower))) continue;
    if (keepUpgrade && lower !== 'connection' && lower !== 'upgrade' && (HOP_BY_HOP.has(lower) || connectionTokens.has(lower))) continue;
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  const previous = req.headers['x-forwarded-for'];
  const peer = req.socket.remoteAddress ?? '';
  const chain = [previous, peer].filter((part) => part !== undefined && part !== '').join(', ');
  if (chain !== '') headers['X-Forwarded-For'] = chain;
  return headers;
}

function proxy(config, req, res, onError) {
  const upstream = httpRequest(
    { host: config.target.host, port: config.target.port, method: req.method, path: req.url, headers: forwardHeaders(config, req, false), timeout: UPSTREAM_TIMEOUT_MS },
    (answer) => {
      const headers = {};
      const connectionTokens = connectionTokensOf(answer.headers.connection);
      for (const [name, value] of Object.entries(answer.headers)) {
        if (HOP_BY_HOP.has(name) || connectionTokens.has(name)) continue;
        if (config.stripCookies && name === 'set-cookie') continue;
        headers[name] = value;
      }
      if (viaHttps(req)) headers['strict-transport-security'] = HSTS;
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    },
  );
  upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
  upstream.on('error', (error) => {
    onError('proxy', error);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { ...securityHeaders(config, req), 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('Bad Gateway\n');
  });
  // The client went away before the answer was complete: the API request is cancelled too.
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}

function upgrade(config, req, socket, head, onError) {
  const pathname = (req.url ?? '/').split('?')[0] ?? '/';
  if (config.target === null || !under(pathname, config.websockets) || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const upstream = connect({ host: config.target.host, port: config.target.port });
  // Once the API has sent a byte, the client is inside its answer (or the WebSocket stream): an error then only closes the
  // connection; a 502 head written into the stream would be read as WebSocket frames.
  let answered = false;
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.on('error', (error) => {
    onError('websocket', error);
    if (!answered && !socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
    upstream.destroy();
  });
  socket.on('error', close);
  upstream.on('connect', () => {
    // node's parser has already refused CR/LF in the request line and the header values, so the head is rebuilt safely.
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(forwardHeaders(config, req, true))) lines.push(`${name}: ${value}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
    upstream.once('data', () => {
      answered = true;
    });
  });
  upstream.on('close', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
}

/** The server (not listening yet). `onError(where, error)` receives upstream failures. */
export function createServer(config, onError = () => undefined) {
  const server = createHttpServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (!pathname.startsWith('/')) {
      res.writeHead(400, { ...securityHeaders(config, req), 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request\n');
      return;
    }
    if (config.target !== null && under(pathname, config.proxied)) proxy(config, req, res, onError);
    else serveStatic(config, req, res, pathname);
  });
  server.on('upgrade', (req, socket, head) => upgrade(config, req, socket, head, onError));
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  return server;
}

function main() {
  let config;
  try {
    config = configFrom(process.env);
  } catch (error) {
    process.stderr.write(`[static] configuration error: ${error instanceof ServerConfigError ? error.message : 'unexpected'}\n`);
    process.exit(1);
  }
  // One line per failure kind and code, never a URL or an address.
  const onError = (where, error) => process.stderr.write(`[static] ${where} upstream error ${typeof error?.code === 'string' ? error.code : 'unknown'}\n`);
  const server = createServer(config, onError);
  server.listen(config.port, config.host, () => process.stdout.write(`[static] listening on ${config.host}:${config.port}\n`));
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
