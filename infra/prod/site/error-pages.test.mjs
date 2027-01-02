// The static error pages of the web server (T-540): node --test infra/prod/site/. The pages are fresh (error-pages.mjs --check), they
// are self-contained and say the words of ERRORS.md, and nginx and Caddy show them only for a page a browser asks for, never on the
// API, /ws, /agent, heartbeat pings or get.dozor.run. The running web servers are checked by error-pages.smoke.mjs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CADDY_BEGIN, CADDY_CODE, CADDY_END, LANGS, STATIC_CODES, STATIC_CSP, stale } from './error-pages.mjs';

const repo = join(import.meta.dirname, '..', '..', '..');
const read = (file) => readFileSync(join(repo, file), 'utf8').replace(/\r\n/g, '\n');
const pagesDir = 'infra/prod/shared/nginx/_dozor_error';
const page = (code, lang) => read(`${pagesDir}/${code}.${lang}.html`);

test('every generated copy is what the generator writes from packages/ui now', async () => {
  assert.deepEqual(await stale(), []);
  assert.deepEqual(readdirSync(join(repo, pagesDir)).sort(), Object.keys(STATIC_CODES).flatMap((code) => LANGS.map((lang) => `${code}.${lang}.html`)).sort());
});

test('a static page is self-contained: inline style only, no script, no file, no address; not indexed; its own CSP', () => {
  for (const code of Object.keys(STATIC_CODES)) {
    for (const lang of LANGS) {
      const html = page(code, lang);
      const where = `${code}.${lang}`;
      assert.ok(html.startsWith(`<!doctype html>\n<html lang="${lang}">\n<head>\n<meta charset="utf-8">`), where);
      assert.ok(html.includes('<meta name="robots" content="noindex">'), where);
      assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}">`), where);
      assert.equal(STATIC_CSP, "default-src 'none'; style-src 'unsafe-inline'");
      assert.doesNotMatch(html, /<script|<link|<img|<iframe|<object|\bsrc=|@import|@font-face/i, where);
      assert.doesNotMatch(html, /https?:\/\//, where);
      // the only url() is the glow filter of the logo, inside the page
      for (const [ref] of html.matchAll(/url\([^)]*\)/g)) assert.match(ref, /^url\(#[\w-]+\)$/, where);
      assert.equal((html.match(/<style>/g) ?? []).length, 1, where);
      assert.match(html, /<title>[^<]+ · Dozor<\/title>/, where);
      assert.ok(html.includes('class="dze"') && html.includes('class="dze-bars"'), where);
      assert.ok(html.includes(lang === 'ru' ? `Ошибка ${code}` : `Error ${code}`), where);
      assert.equal(html.includes('<meta http-equiv="refresh" content="10">'), code.startsWith('5'), where);
      // both themes, without a switch: the light tokens follow the system
      assert.ok(html.includes('@media (prefers-color-scheme: light){:root{--color-bg:#e4e7f5'), where);
      assert.doesNotMatch(html, /data-theme/, where);
    }
  }
});

test('the words are the ones of ERRORS.md; 5xx says what the page without script does, as the handoff sample', () => {
  const copy = (html) => /<h1[^>]*>([^<]+)<\/h1><p>([^<]+)<\/p>/.exec(html)?.slice(1);
  assert.deepEqual(copy(page(404, 'ru')), ['Такой страницы нет', 'Возможно, в адресе опечатка или страница переехала']);
  assert.deepEqual(copy(page(404, 'en')), ['This page doesn’t exist', 'There may be a typo in the address, or the page has moved']);
  assert.deepEqual(copy(page(429, 'ru')), ['Слишком много запросов', 'Мы ненадолго притормозили. Продолжить можно через 0:20']);
  assert.deepEqual(copy(page(429, 'en')), ['Too many requests', 'We’ve slowed things down for a moment. You can continue in 0:20']);
  for (const lang of LANGS) {
    const sample = readFileSync(join(repo, `design_handoffs/design_handoff_dozor/designs/errors-static/503.${lang}.html`), 'utf8');
    for (const code of [502, 503, 504]) {
      assert.deepEqual(copy(page(code, lang)), copy(sample), `${code}.${lang}`);
      assert.equal(/<title>([^<]+)<\/title>/.exec(page(code, lang))?.[1], /<title>([^<]+)<\/title>/.exec(sample)?.[1]);
    }
  }
  // the ways out: home and the other language on 404, a reload on 429 and 5xx (no "Назад": it needs a script)
  assert.ok(page(404, 'ru').includes('<a class="dz-btn dz-btn-primary" href="/">На главную</a>'));
  assert.ok(page(404, 'en').includes('<a class="dz-btn dz-btn-primary" href="/en/">Go home</a>'));
  assert.ok(page(404, 'ru').includes('<a class="dze-lang" href="/en/" hrefLang="en" lang="en">English</a>'));
  assert.ok(page(503, 'ru').includes('<a class="dz-btn dz-btn-primary" href="">Проверить сейчас</a>'));
  assert.ok(page(429, 'en').includes('<a class="dz-btn dz-btn-primary" href="">Try again</a>'));
  assert.doesNotMatch(page(503, 'ru'), /class="dze-lang"/);
  // the Dozor logo on every 5xx page, a customer's status domain included (owner decision 2027-01-01)
  for (const code of [502, 503, 504]) for (const lang of LANGS) assert.ok(page(code, lang).includes('class="dz-brand dz-mark dz-brand-theme"'));
});

// ---- nginx -------------------------------------------------------------------------------------------------------------------

const conf = read('infra/prod/shared/nginx/dozor.conf');
const servers = conf.split(/^server \{/m).slice(1).map((block) => block.split(/^\}/m)[0]);
const server = (name) => {
  const found = servers.filter((block) => new RegExp(`server_name ${name.replace(/\./g, '\\.')};`).test(block));
  assert.equal(found.length, 1, name);
  return found[0];
};
/** The locations of a server block: `{ head, body }`, head like `/api/` or `@dozor_app_page`. */
const locations = (block) => [...block.matchAll(/^ {2}location ([^{\n]+)\{\n([\s\S]*?)^ {2}\}|^ {2}location ([^{\n]+)\{(.*)\}$/gm)].map((m) => ({ head: (m[1] ?? m[3]).trim(), body: m[2] ?? m[4] }));
/** The server block without its locations: what every location inherits. */
const serverLevel = (block) => block.replace(/^ {2}location [^{\n]+\{\n[\s\S]*?^ {2}\}$/gm, '').replace(/^ {2}location [^{\n]+\{.*\}$/gm, '');

test('nginx: the pages only on a page a browser asks for, and only the failures of nginx itself on app. and status.', () => {
  assert.ok(conf.includes('map "$request_method:$http_accept" $dozor_error_html {\n  default 0;\n  "~^(?:GET|HEAD):.*text/html" 1;\n}'));
  // no map regex captures: it would replace $1 of a location's regex (the rewrite of dozor-error-pages.inc names its group)
  for (const [, regex] of conf.matchAll(/^\s+"~\*?([^"]+)" \S+;$/gm)) assert.doesNotMatch(regex.replace(/\(\?:/g, ''), /\((?!\?)/, regex);
  for (const [name, named, codes, intercept] of [
    // no 503 there: without proxy_intercept_errors a 503 is Caddy's or the app's own answer, nginx itself answers only 502 and 504
    ['app.dozor.run', '@dozor_app_page', [502, 504], false],
    ['status.dozor.run', '@dozor_status_page', [502, 504], false],
    ['dozor.run', '@dozor_site_page', [404, 429, 502, 503, 504], true],
  ]) {
    const block = server(name);
    assert.doesNotMatch(serverLevel(block), /error_page|proxy_intercept_errors/, `${name}: an error page at the server level reaches the API`);
    assert.ok(block.includes('include /etc/nginx/sites/dozor/dozor-error-pages.inc;'), name);
    const all = locations(block);
    const root = all.find((l) => l.head === '/');
    assert.equal(root.body.replace(/^\s*#.*$/gm, '').trim().replace(/\s+/g, ' '), `recursive_error_pages on; error_page 418 = ${named}; if ($dozor_error_html) { return 418; } proxy_pass http://$dozor_upstream;`, name);
    const page = all.find((l) => l.head === named);
    assert.ok(page, `${name}: ${named}`);
    assert.match(page.body, /recursive_error_pages on;/);
    assert.equal(/proxy_intercept_errors on;/.test(page.body), intercept, `${name}: intercepts the answers of the upstream`);
    assert.deepEqual([...page.body.matchAll(/error_page (\d+) \/_dozor_error\/(\d+)\.html;/g)].map((m) => [Number(m[1]), Number(m[2])]), codes.map((c) => [c, c]), name);
    assert.match(page.body, /proxy_pass http:\/\/\$dozor_upstream;/);
    for (const other of all.filter((l) => l.head !== '/' && l.head !== named)) {
      assert.doesNotMatch(other.body, /error_page|proxy_intercept_errors/, `${name} ${other.head}`);
    }
  }
  // the API, heartbeat pings, /ws and /agent are untouched locations of app.
  const app = locations(server('app.dozor.run')).map((l) => l.head);
  for (const head of ['/api/', '^~ /api/v1/heartbeat/', '/public/', '= /ws', '= /agent']) assert.ok(app.includes(head), head);
});

test('nginx: docs gets 404 and 429 pages; get.dozor.run keeps its answers', () => {
  const docs = server('docs.dozor.run');
  assert.match(serverLevel(docs), /error_page 404 \/_dozor_error\/404\.html;\n {2}error_page 429 \/_dozor_error\/429\.html;/);
  assert.ok(docs.includes('include /etc/nginx/sites/dozor/dozor-error-pages.inc;'));
  for (const name of ['get.dozor.run', 'www.dozor.run']) {
    assert.doesNotMatch(server(name), /error_page|_dozor_error|proxy_intercept_errors|dozor-error-pages/, name);
  }
  assert.ok(server('get.dozor.run').includes('location = / { try_files /install.sh =503; }'));
});

test('nginx: get.dozor.run serves agent.sh and its Cosign bundle before the final 404, with the server headers', () => {
  const block = server('get.dozor.run');
  const all = locations(block);
  const heads = all.map((l) => l.head);
  for (const [path, type] of [['/agent.sh', 'text/plain'], ['/agent.sh.sigstore.json', 'application/json']]) {
    const index = heads.indexOf('= ' + path);
    assert.ok(index >= 0, path);
    assert.ok(index < heads.indexOf('/'), `${path} comes before location /`);
    assert.equal(all[index].body.trim(), `default_type ${type}; try_files ${path} =404;`, path);
  }
  // an add_header inside a location would drop the inherited no-store, nosniff and HSTS headers
  assert.match(serverLevel(block), /add_header Cache-Control "no-store" always;/);
  for (const { head, body } of all) assert.doesNotMatch(body, /add_header|expires/, head);
});

/** A map of dozor.conf evaluated like nginx does (the first regex that matches, in order; ~* ignores case). */
function nginxMap(name, value) {
  const body = new RegExp(`map \\$[\\w]+ \\$${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(conf)[1];
  const entries = body.split('\n').map((line) => /^\s*(?:"([^"]+)"|(\S+))\s+(\S+);$/.exec(line)).map((m) => ({ key: m[1] ?? m[2], value: m[3] }));
  for (const { key, value: result } of entries) {
    if (key === 'default') continue;
    const insensitive = key.startsWith('~*');
    if (new RegExp(key.slice(insensitive ? 2 : 1), insensitive ? 'i' : '').test(value)) return result;
  }
  return entries.find((e) => e.key === 'default').value;
}

test('nginx: demo serves its page only for its root and client routes, any other address gets 404 and the page; its stubs stay bare', () => {
  const demo = server('demo.dozor.run');
  assert.ok(demo.includes('include /etc/nginx/sites/dozor/dozor-error-pages.inc;'));
  assert.doesNotMatch(serverLevel(demo), /error_page|proxy_intercept_errors/, 'an error page at the server level reaches the stubs');
  const all = locations(demo);
  const shell = all.find((l) => l.head === '= /index.html');
  assert.equal(shell.body.replace(/^\s*#.*$/gm, '').trim().replace(/\s+/g, ' '), 'error_page 404 /_dozor_error/404.html; if ($dozor_demo_route = 0) { return 404; } try_files $uri =404;');
  for (const other of all.filter((l) => l !== shell)) assert.doesNotMatch(other.body, /error_page/, other.head);
  assert.ok(all.some((l) => l.head === '/' && l.body.trim() === 'try_files $uri /index.html;'));
  assert.ok(all.some((l) => l.head === '~* ^/(api|ws|agent|public)(/|$)' && l.body.trim() === 'return 404;'));
  // $request_uri as the visitor sent it (the route list itself is kept fresh by the generator: the first test)
  for (const uri of ['/', '/?x=1', '/index.html', '/incidents', '/incidents/inc_1', '/services/svc_1/checks/new', '/settings/team?tab=1', '/login', '/status-pages']) {
    assert.equal(nginxMap('dozor_demo_route', uri), '1', uri);
  }
  for (const uri of ['/nope', '/incidentsx', '/dev/error-pages', '/wp-login.php', '/index.htmlx', '//incidents', '/Incidents']) {
    assert.equal(nginxMap('dozor_demo_route', uri), '0', uri);
  }
});

test('nginx: the error location is internal, serves the pages of one language with the headers of ERRORS.md', () => {
  const inc = read('infra/prod/shared/nginx/dozor-error-pages.inc');
  assert.match(inc, /location \^~ \/_dozor_error\/ \{\n {2}internal;\n {2}root \/etc\/nginx\/sites\/dozor;\n/);
  assert.ok(inc.includes('rewrite "^/_dozor_error/(?<dozor_error_code>[0-9]{3})\\.html$" /_dozor_error/$dozor_error_code.$dozor_error_lang.html break;'));
  assert.ok(inc.includes(`add_header Content-Security-Policy "${STATIC_CSP}" always;`));
  for (const header of ['Strict-Transport-Security "max-age=31536000"', 'X-Robots-Tag noindex', 'Cache-Control $dozor_error_cache', 'X-Content-Type-Options nosniff']) {
    assert.ok(inc.includes(`add_header ${header} always;`), header);
  }
  assert.match(conf, /map \$status \$dozor_error_cache \{\n {2}default "";\n {2}"~\^5" no-store;\n\}/);
});

/** The language maps of dozor.conf, evaluated like nginx does. */
function nginxLang(requestUri, acceptLanguage) {
  const chosen = nginxMap('dozor_error_lang', requestUri);
  return chosen === '$dozor_error_lang_header' ? nginxMap('dozor_error_lang_header', acceptLanguage) : chosen;
}

test('nginx: the language is /en/ or ?lang=en, then Accept-Language: its first language if English, else Russian if named, else English if named, else Russian', () => {
  const cases = [
    ['/en/', '', 'en'],
    ['/en', 'ru', 'en'],
    ['/en/docs/x?y=1', 'ru-RU', 'en'],
    ['/acme?lang=en', 'ru', 'en'],
    ['/acme?theme=light&lang=en', '', 'en'],
    ['/english', '', 'ru'],
    ['/acme?lang=eng', '', 'ru'],
    ['/', '', 'ru'],
    ['/', 'en-US,en;q=0.9', 'en'],
    ['/', 'ru-RU,ru;q=0.9,en-US;q=0.8', 'ru'],
    ['/', 'de-DE,de;q=0.9,en;q=0.8', 'en'],
    ['/', 'de-DE,en;q=0.9,ru;q=0.8', 'ru'],
    ['/', 'en;q=0.9,ru;q=1', 'en'],
    ['/', 'uk-UA,ru;q=0.9,en;q=0.8', 'ru'],
    ['/', 'fr-FR', 'ru'],
    ['/', 'EN-gb', 'en'],
  ];
  for (const [uri, header, expected] of cases) assert.equal(nginxLang(uri, header), expected, `${uri} | ${header}`);
});

// ---- Caddy -------------------------------------------------------------------------------------------------------------------

test('Caddy: the same generated block in both Caddyfiles, imported by every site and by nothing else', () => {
  const blockOf = (text) => text.slice(text.indexOf(CADDY_BEGIN), text.indexOf(CADDY_END) + CADDY_END.length);
  const shared = read('infra/prod/shared/Caddyfile');
  const own = read('infra/prod/caddy/Caddyfile');
  assert.equal(blockOf(shared), blockOf(own));
  const block = blockOf(shared);
  assert.match(block, /handle_errors 502 503 504 \{/);
  assert.match(block, /@dozor_error_html \{\n\t+method GET HEAD\n\t+header Accept \*text\/html\*\n\t+not path \/api\/\* \/public\/\* \/ws \/agent\n\t+\}/);
  assert.ok(block.includes(`Content-Security-Policy "${STATIC_CSP}"`));
  assert.ok(block.includes('Cache-Control no-store') && block.includes('X-Robots-Tag noindex'));
  assert.equal(block.split(`HTML ${CADDY_CODE}`).length - 1, 2);
  for (const [file, text, sites] of [['shared', shared, 3], ['caddy', own, 2]]) {
    const siteBlocks = text.slice(text.indexOf(CADDY_END)).split(/^(?=\S[^\n]*\{$)/m).filter((b) => /^\S[^\n]*\{$/m.test(b));
    const served = siteBlocks.filter((b) => b.includes('reverse_proxy'));
    assert.equal(served.length, sites, file);
    for (const site of served) assert.match(site, /^\timport dozor_error_pages$/m, `${file}: ${site.split('\n')[0]}`);
    assert.equal(text.split('import dozor_error_pages').length - 1, sites, file);
  }
});
