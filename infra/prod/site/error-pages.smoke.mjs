// Smoke check of the error pages on the running web servers (T-540): the codes stay, a browser page gets the branded page, the API,
// /ws, /agent, heartbeat pings and get.dozor.run keep their plain answers. Read-only GET requests to made-up addresses only.
//
//   node infra/prod/site/error-pages.smoke.mjs                      the public names over HTTPS
//   node infra/prod/site/error-pages.smoke.mjs --connect 127.0.0.1:5540 --http
//                                                                    every name through one address (a local stand, plain HTTP)
//   --down      the app is stopped on purpose: app. answers a page with 502, 503 or 504 (a local stand, never the live server)
//   --flood N   send N quick requests to docs. and expect a 429 page among them (a stand with a tight limit_req zone)
//   --insecure  accept a self-signed certificate
//   --stand     status. is a stand-in on the stand: its own 404 is not checked
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const connect = value('--connect');
const plain = flag('--http');
const HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const STATIC_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const missing = () => `/smoke-${randomUUID().slice(0, 8)}`;

function ask(host, path, { accept = '*/*', lang } = {}) {
  const [address, port] = connect === undefined ? [host, plain ? 80 : 443] : [connect.split(':')[0], Number(connect.split(':')[1])];
  const send = plain ? httpRequest : httpsRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      { host: address, port, path, method: 'GET', servername: host, rejectUnauthorized: !flag('--insecure'), headers: { host, accept, 'user-agent': 'dozor-smoke', ...(lang ? { 'accept-language': lang } : {}) }, timeout: 15_000 },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${detail})`}\n`);
}
const branded = (r) => r.body.includes('class="dze"');
const type = (r) => String(r.headers['content-type'] ?? '');

/** A branded page: the code, HTML, the language, not indexed. */
async function page(name, host, path, code, lang, options = {}) {
  const r = await ask(host, path, { accept: HTML, ...options });
  check(`${name}: ${code}`, r.status === code, `got ${r.status}`);
  check(`${name}: branded page`, branded(r) && type(r).startsWith('text/html'), type(r));
  check(`${name}: language ${lang}`, r.body.includes(`<html lang="${lang}"`), /<html lang="(\w+)"/.exec(r.body)?.[1] ?? 'none');
  check(`${name}: noindex`, /<meta name="robots" content="noindex/.test(r.body), 'no robots meta');
  return r;
}

/** A plain answer of a program: not the branded page, and the expected type. */
async function program(name, host, path, accept, expectType, expectCode) {
  const r = await ask(host, path, { accept });
  check(`${name}: no error page`, !branded(r), 'branded page');
  if (expectType !== undefined) check(`${name}: ${expectType}`, type(r).startsWith(expectType), type(r) || 'no content-type');
  if (expectCode !== undefined) check(`${name}: ${expectCode}`, r.status === expectCode, `got ${r.status}`);
}

// an unknown address on every site
const site = await page('dozor.run unknown', 'dozor.run', missing(), 404, 'ru');
await page('dozor.run /en/ unknown', 'dozor.run', `/en${missing()}`, 404, 'en');
await page('dozor.run unknown, Accept-Language en', 'dozor.run', missing(), 404, 'en', { lang: 'en-US,en;q=0.9' });
check('dozor.run 404: CSP of the static page', site.headers['content-security-policy'] === STATIC_CSP, String(site.headers['content-security-policy']));
const docs = await page('docs unknown', 'docs.dozor.run', missing(), 404, 'ru');
check('docs 404: CSP of the static page', docs.headers['content-security-policy'] === STATIC_CSP, String(docs.headers['content-security-policy']));
check('docs 404: X-Robots-Tag noindex', docs.headers['x-robots-tag'] === 'noindex', String(docs.headers['x-robots-tag']));
await page('docs /en/ unknown', 'docs.dozor.run', `/en${missing()}`, 404, 'en');
const demo = await page('demo unknown', 'demo.dozor.run', missing(), 404, 'ru');
check('demo 404: CSP of the static page', demo.headers['content-security-policy'] === STATIC_CSP, String(demo.headers['content-security-policy']));
await page('demo unknown, Accept-Language en', 'demo.dozor.run', `/incidentsx${missing()}`, 404, 'en', { lang: 'en-US,en;q=0.9' });
// the demo's own routes keep its page: the SPA shell, 200
for (const path of ['/', '/incidents', '/services/svc_smoke/checks/new', '/settings/team?tab=1']) {
  const r = await ask('demo.dozor.run', path, { accept: HTML });
  check(`demo route ${path}: 200`, r.status === 200, `got ${r.status}`);
  check(`demo route ${path}: the demo's page`, !branded(r) && r.body.includes('id="root"'), branded(r) ? 'branded page' : 'no root');
}
if (!flag('--stand')) {
  const status = await page('status unknown page', 'status.dozor.run', missing(), 404, 'ru');
  check('status 404: the variant of a status address', status.body.includes('Такой статус-страницы нет'), 'other text');
}

// programs keep their answers
await program('API unknown route', 'app.dozor.run', `/api/v1${missing()}`, 'application/json', undefined);
await program('API unknown route, browser Accept', 'app.dozor.run', `/api/v1${missing()}`, HTML, undefined);
await program('heartbeat ping', 'app.dozor.run', `/api/v1/heartbeat${missing()}`, '*/*', undefined);
await program('public API', 'app.dozor.run', `/public/v1${missing()}/status`, 'application/json', undefined);
await program('/ws without upgrade', 'app.dozor.run', '/ws', HTML, undefined);
await program('/agent without upgrade', 'app.dozor.run', '/agent', HTML, undefined);
await program('get.dozor.run installer', 'get.dozor.run', '/', HTML, 'text/plain', 200);
// nginx's own bare 404 of get.dozor.run, as before
await program('get.dozor.run unknown', 'get.dozor.run', missing(), HTML, undefined, 404);
await program('demo API stub', 'demo.dozor.run', `/api${missing()}`, HTML, undefined, 404);

if (flag('--down')) {
  for (const accept of [HTML]) {
    const r = await ask('app.dozor.run', '/overview', { accept });
    check('app down: 502, 503 or 504', [502, 503, 504].includes(r.status), `got ${r.status}`);
    check('app down: branded page', branded(r), type(r));
    check('app down: Cache-Control no-store', r.headers['cache-control'] === 'no-store', String(r.headers['cache-control']));
    check('app down: CSP of the static page', r.headers['content-security-policy'] === STATIC_CSP, String(r.headers['content-security-policy']));
    check('app down: meta refresh 10', r.body.includes('<meta http-equiv="refresh" content="10">'), 'no refresh');
    check('app down: code in the footer', r.body.includes(`Ошибка ${r.status}`), 'other code');
  }
  await program('app down: a program gets no page', 'app.dozor.run', '/overview', '*/*', undefined);
  await program('app down: API', 'app.dozor.run', `/api/v1${missing()}`, 'application/json', undefined);
}

const flood = Number(value('--flood') ?? 0);
if (flood > 0) {
  let limited = null;
  for (let i = 0; i < flood && limited === null; i++) {
    const r = await ask('docs.dozor.run', '/', { accept: HTML });
    if (r.status === 429) limited = r;
  }
  check('flood: 429', limited !== null, 'no 429');
  if (limited !== null) {
    check('flood: branded 429 page', branded(limited) && limited.body.includes('Ошибка 429'), type(limited));
    check('flood: Retry-After', limited.headers['retry-after'] === '20', String(limited.headers['retry-after']));
  }
}

process.stdout.write(failed === 0 ? 'error pages: all checks passed\n' : `error pages: ${failed} check(s) failed\n`);
process.exit(failed === 0 ? 0 : 1);
