// Tests of the static server (node:test, no dependencies): node --test infra/prod/web/server.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { configFrom, createServer, fileOf, HSTS, ServerConfigError, viaHttps } from './server.mjs';

const CSP = "default-src 'none'; script-src 'self'; frame-ancestors 'none'";

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** One raw HTTP exchange: the request is written as given, the answer is read until the server closes or `until` matches. */
function raw(port, text, until = null) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (until !== null && until.test(data)) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('end', () => resolve(data));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
    socket.write(text);
  });
}

function get(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('static server', () => {
  let dir;
  let root;
  let outside;
  let upstream;
  let upstreamPort;
  let seen;
  const servers = [];
  const upgraded = [];

  async function start(env) {
    const server = createServer(configFrom({ STATIC_ROOT: root, PORT: '0', ...env }));
    servers.push(server);
    return listen(server);
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dozor-static-'));
    root = join(dir, 'www');
    outside = join(dir, 'secret.txt');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>app</title>');
    writeFileSync(join(root, 'assets', 'app-1a2b.js'), 'console.log(1)');
    writeFileSync(join(root, 'docs', 'index.html'), '<p>docs</p>');
    writeFileSync(join(root, '.hidden'), 'hidden');
    writeFileSync(join(root, 'csp.txt'), `${CSP}\n`);
    writeFileSync(outside, 'outside the root');
    seen = [];
    upstream = createHttpServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        // a header named in Connection is hop-by-hop for this connection only (RFC 9110 7.6.1)
        const extra =
          req.url === '/api/connection-listed'
            ? { connection: 'x-hop, keep-alive', 'x-hop': 'private' }
            : req.url === '/api/upstream-hsts'
              ? { 'strict-transport-security': 'max-age=1' }
              : {};
        res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': 'sid=1; HttpOnly', 'x-api': 'yes', ...extra });
        res.end('{"ok":true}');
      });
    });
    upstream.on('upgrade', (req, socket) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: '' });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      upgraded.push(socket);
      if (req.url === '/ws/reset') {
        // the API fails in the middle of the stream: the connection is reset, the proxy sees ECONNRESET
        socket.on('data', () => socket.resetAndDestroy());
        return;
      }
      socket.on('data', (chunk) => socket.write(`echo:${chunk.toString('latin1')}`));
      socket.on('end', () => socket.destroy());
    });
    upstreamPort = await listen(upstream);
  });

  after(async () => {
    for (const socket of upgraded) socket.destroy();
    for (const server of servers) await close(server);
    await close(upstream);
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves a file with the security headers and the CSP of CSP_FILE', async () => {
    const port = await start({ CSP_FILE: join(root, 'csp.txt'), SPA: 'on' });
    const res = await get(port, '/');
    assert.equal(res.status, 200);
    assert.equal(res.body, '<!doctype html><title>app</title>');
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['content-security-policy'], CSP);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['cache-control'], 'no-cache');
  });

  it('caches hashed assets for a year and revalidates everything else', async () => {
    const port = await start({ SPA: 'on' });
    const asset = await get(port, '/assets/app-1a2b.js');
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(asset.headers['content-security-policy'], undefined);
  });

  it('SPA=on answers client routes with index.html, a missing asset stays 404', async () => {
    const port = await start({ SPA: 'on' });
    const route = await get(port, '/incidents/42?tab=timeline');
    assert.equal(route.status, 200);
    assert.equal(route.body, '<!doctype html><title>app</title>');
    const missing = await get(port, '/assets/missing.js');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['x-content-type-options'], 'nosniff');
  });

  it('SPA=off: a directory gets its index.html, an unknown path 404', async () => {
    const port = await start({ SPA: 'off' });
    assert.equal((await get(port, '/docs')).body, '<p>docs</p>');
    assert.equal((await get(port, '/docs/')).body, '<p>docs</p>');
    assert.equal((await get(port, '/nothing')).status, 404);
  });

  it('never leaves the root and never serves dot-files', async () => {
    const port = await start({ SPA: 'off' });
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/..%2fsecret.txt', '/.hidden', '/%2ehidden', '/a%00b', '/%E0%A4%A', '/..%5csecret.txt']) {
      const answer = await raw(port, `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.match(answer, /^HTTP\/1\.1 404 /, path);
      assert.doesNotMatch(answer, /outside the root|hidden$/, path);
    }
    assert.equal(fileOf(root, '/../secret.txt'), null);
    assert.equal(fileOf(root, `/${'a'.repeat(3000)}`), null);
  });

  it('refuses methods other than GET and HEAD on static paths; HEAD has no body', async () => {
    const port = await start({ SPA: 'on' });
    const post = await get(port, '/', { method: 'POST', body: 'x' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
    const head = await get(port, '/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], String('<!doctype html><title>app</title>'.length));
  });

  it('proxies the API prefixes with method, path, body and X-Forwarded-For; other paths stay static', async () => {
    const port = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, PROXY_PREFIXES: '/api/,/public/' });
    seen.length = 0;
    const res = await get(port, '/api/v1/auth/login?x=1', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'sid=abc', 'x-forwarded-for': '203.0.113.7' }, body: '{"a":1}' });
    assert.equal(res.status, 201);
    assert.equal(res.body, '{"ok":true}');
    assert.equal(res.headers['x-api'], 'yes');
    assert.deepEqual(res.headers['set-cookie'], ['sid=1; HttpOnly']);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/api/v1/auth/login?x=1');
    assert.equal(seen[0].body, '{"a":1}');
    assert.equal(seen[0].headers.cookie, 'sid=abc');
    assert.equal(seen[0].headers['x-forwarded-for'], '203.0.113.7, 127.0.0.1');
    // `/apix` is not under `/api/`, and the static side never reaches the API
    assert.equal((await get(port, '/apix')).body, '<!doctype html><title>app</title>');
    assert.equal(seen.length, 1);
  });

  it('STRIP_COOKIES=on drops Cookie and Set-Cookie on the proxied path', async () => {
    const port = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, PROXY_PREFIXES: '/api/admin/', STRIP_COOKIES: 'on' });
    seen.length = 0;
    const res = await get(port, '/api/admin/x', { headers: { cookie: 'sid=abc' } });
    assert.equal(res.status, 201);
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(seen[0].headers.cookie, undefined);
  });

  it('answers 502 when the API is down', async () => {
    const dead = createHttpServer();
    const deadPort = await listen(dead);
    await close(dead);
    const port = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${deadPort}`, PROXY_PREFIXES: '/api/' });
    const res = await get(port, '/api/v1/x');
    assert.equal(res.status, 502);
    assert.equal(res.headers['cache-control'], 'no-store');
    // T-435: the error answer of an HTTPS request carries HSTS too
    assert.equal((await get(port, '/api/v1/x', { headers: { 'x-forwarded-proto': 'https' } })).headers['strict-transport-security'], HSTS);
  });

  it('HSTS (T-435): one year, this host only, on every answer to a request the nearest proxy says came over HTTPS', async () => {
    assert.equal(HSTS, 'max-age=31536000');
    const port = await start({ SPA: 'off', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, PROXY_PREFIXES: '/api/' });
    const hsts = async (path, headers = {}, method = 'GET') => (await get(port, path, { method, headers })).headers['strict-transport-security'];
    const https = { 'x-forwarded-proto': 'https' };
    // plain HTTP (no proxy, or the proxy says http): never (RFC 6797 7.2)
    assert.equal(await hsts('/'), undefined);
    assert.equal(await hsts('/', { 'x-forwarded-proto': 'http' }), undefined);
    assert.equal(await hsts('/api/v1/x'), undefined);
    // static, 404, 405, proxied
    assert.equal(await hsts('/', https), HSTS);
    assert.equal(await hsts('/missing.js', https), HSTS);
    assert.equal(await hsts('/', https, 'POST'), HSTS);
    assert.equal(await hsts('/api/v1/x', https), HSTS);
    // the API's own value is replaced over HTTPS and left alone otherwise
    assert.equal(await hsts('/api/upstream-hsts', https), HSTS);
    assert.equal(await hsts('/api/upstream-hsts'), 'max-age=1');
    // the bad request answer of a target that is not a path
    const bad = await raw(port, 'GET http://x/ HTTP/1.1\r\nHost: x\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n');
    assert.match(bad, /^HTTP\/1\.1 400 /);
    assert.match(bad, /strict-transport-security: max-age=31536000/i);
  });

  it('viaHttps reads the right-most X-Forwarded-Proto entry (the nearest proxy), bounded, or a TLS socket', () => {
    const of = (headers, encrypted = false) => viaHttps({ headers, socket: { encrypted } });
    assert.equal(of({}), false);
    assert.equal(of({}, true), true);
    assert.equal(of({ 'x-forwarded-proto': 'https' }), true);
    assert.equal(of({ 'x-forwarded-proto': ' HTTPS ' }), true);
    assert.equal(of({ 'x-forwarded-proto': 'http, https' }), true);
    assert.equal(of({ 'x-forwarded-proto': 'https, http' }), false);
    assert.equal(of({ 'x-forwarded-proto': 'httpsx' }), false);
    assert.equal(of({ 'x-forwarded-proto': '' }), false);
    assert.equal(of({ 'x-forwarded-proto': `${'x'.repeat(300)},https` }), false);
  });

  it('pipes a WebSocket upgrade under WS_PREFIXES and refuses it elsewhere', async () => {
    const port = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, PROXY_PREFIXES: '/api/', WS_PREFIXES: '/ws,/agent' });
    seen.length = 0;
    const answer = await new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('latin1');
        if (data.includes('\r\n\r\n') && !data.includes('echo:')) socket.write('ping');
        if (data.includes('echo:ping')) {
          socket.destroy();
          resolve(data);
        }
      });
      socket.on('error', reject);
      socket.write('GET /ws?v=1 HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nX-Forwarded-For: 198.51.100.1\r\n\r\n');
    });
    assert.match(answer, /^HTTP\/1\.1 101 /);
    assert.equal(seen[0].url, '/ws?v=1');
    assert.equal(seen[0].headers.upgrade, 'websocket');
    assert.equal(seen[0].headers['x-forwarded-for'], '198.51.100.1, 127.0.0.1');
    const refused = await raw(port, 'GET /api/v1/x HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n', /\r\n\r\n/);
    assert.match(refused, /^HTTP\/1\.1 404 /);
    const notWebsocket = await raw(port, 'GET /ws HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n', /\r\n\r\n/);
    assert.match(notWebsocket, /^HTTP\/1\.1 404 /);
  });

  it('drops the response headers the API names in its Connection header', async () => {
    const port = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, PROXY_PREFIXES: '/api/' });
    const res = await get(port, '/api/connection-listed');
    assert.equal(res.status, 201);
    assert.equal(res.headers['x-api'], 'yes');
    assert.equal(res.headers['x-hop'], undefined);
  });

  it('answers 502 to an upgrade the API never accepted, but only closes an established WebSocket on an API error', async () => {
    const dead = createHttpServer();
    const deadPort = await listen(dead);
    await close(dead);
    const downPort = await start({ SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${deadPort}`, WS_PREFIXES: '/ws' });
    const refused = await raw(downPort, 'GET /ws HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    assert.match(refused, /^HTTP\/1\.1 502 /);

    const errors = [];
    const server = createServer(configFrom({ STATIC_ROOT: root, PORT: '0', SPA: 'on', PROXY_TARGET: `http://127.0.0.1:${upstreamPort}`, WS_PREFIXES: '/ws' }), (where, error) => errors.push(`${where} ${error.code}`));
    servers.push(server);
    const port = await listen(server);
    const stream = await new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('latin1');
        if (data.endsWith('\r\n\r\n')) socket.write('frame');
      });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      socket.write('GET /ws/reset HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    assert.match(stream, /^HTTP\/1\.1 101 /);
    // nothing after the 101 head: no "HTTP/1.1 502" written into the WebSocket stream
    assert.equal(stream.indexOf('HTTP/1.1', 1), -1);
    assert.deepEqual(errors, ['websocket ECONNRESET']);
  });

  it('refuses a broken configuration at start, naming the variable', () => {
    const refused = (env, pattern) => assert.throws(() => configFrom({ STATIC_ROOT: root, ...env }), (error) => error instanceof ServerConfigError && pattern.test(error.message));
    assert.throws(() => configFrom({}), /STATIC_ROOT is not set/);
    assert.throws(() => configFrom({ STATIC_ROOT: join(dir, 'none') }), /STATIC_ROOT/);
    refused({ CSP_FILE: join(dir, 'none.txt') }, /^CSP_FILE/);
    writeFileSync(join(dir, 'two-lines.txt'), "default-src 'none'\nscript-src 'self'");
    refused({ CSP_FILE: join(dir, 'two-lines.txt') }, /^CSP_FILE/);
    refused({ SPA: 'yes' }, /^SPA/);
    refused({ PORT: '70000' }, /^PORT/);
    refused({ PORT: '80a' }, /^PORT/);
    refused({ PROXY_PREFIXES: '/api/' }, /need PROXY_TARGET/);
    refused({ PROXY_TARGET: 'https://api:3000' }, /^PROXY_TARGET/);
    refused({ PROXY_TARGET: 'http://user:pw@api:3000' }, /^PROXY_TARGET/);
    refused({ PROXY_TARGET: 'http://api:3000/v1' }, /^PROXY_TARGET/);
    refused({ PROXY_TARGET: 'http://api:3000', PROXY_PREFIXES: 'api' }, /^PROXY_PREFIXES/);
    const ok = configFrom({ STATIC_ROOT: root, PROXY_TARGET: 'http://api:3000', PROXY_PREFIXES: '/api/, /public/', WS_PREFIXES: '/ws' });
    assert.deepEqual(ok.target, { host: 'api', port: 3000 });
    assert.deepEqual(ok.proxied, ['/api/', '/public/']);
    assert.equal(ok.port, 8080);
    assert.equal(ok.spa, false);
  });
});
