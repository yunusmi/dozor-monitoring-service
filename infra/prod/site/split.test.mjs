// Placement of the split build (T-511): node --test infra/prod/site/. A synthetic build, so no Astro run is needed; the real build is split
// and verified by apps/site (i18n.test.ts) and by the commands of README.md.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const here = import.meta.dirname;
const LANDING = { '': 'https://dozor.run/', privacy: 'https://dozor.run/privacy/', terms: 'https://dozor.run/terms/' };
let work;
let dist;

const page = (file, canonical) => {
  mkdirSync(dirname(join(dist, file)), { recursive: true });
  writeFileSync(join(dist, file), `<!doctype html><html><head><link rel="canonical" href="${canonical}"></head><body><a href="/">home</a></body></html>`);
};
const run = (script, ...args) => execFileSync(process.execPath, [join(here, script), ...args], { stdio: 'pipe' }).toString();
const fails = (script, ...args) => {
  try {
    run(script, ...args);
  } catch (error) {
    return error.stderr.toString();
  }
  assert.fail(script + ' passed');
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'dozor-split-'));
  dist = join(work, 'dist');
  for (const [name, url] of Object.entries(LANDING)) {
    page(join(name, 'index.html'), url);
    page(join('en', name, 'index.html'), url.replace('dozor.run/', 'dozor.run/en/'));
  }
  page(join('docs', 'index.html'), 'https://docs.dozor.run/');
  page(join('docs', 'api', 'index.html'), 'https://docs.dozor.run/api/');
  page(join('en', 'docs', 'index.html'), 'https://docs.dozor.run/en/');
  page(join('en', 'docs', 'api', 'index.html'), 'https://docs.dozor.run/en/api/');
  // the 404 pages (T-540) as the build writes them: 404.html and en/404/index.html
  for (const [file, lang] of [['404.html', 'ru'], [join('en', '404', 'index.html'), 'en']]) {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    writeFileSync(join(dist, file), `<!doctype html>\n<html lang="${lang}">\n<head>\n<meta name="robots" content="noindex">\n</head><body><a href="/">home</a></body></html>`);
  }
  mkdirSync(join(dist, '_astro'));
  writeFileSync(join(dist, '_astro', 'site.css'), 'body{}');
  writeFileSync(join(dist, 'favicon.ico'), '');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

test('the landing and the legal pages go to dozor.run only, the docs to docs.dozor.run, shared files to both', () => {
  const out = join(work, 'release');
  run('split.mjs', out, dist);
  assert.match(run('verify.mjs', out), /dozor\.run 6 pages/);
  for (const lang of ['', 'en']) {
    for (const name of ['', 'privacy', 'terms']) assert.ok(existsSync(join(out, 'dozor.run', lang, name, 'index.html')), join(lang, name));
    for (const name of ['privacy', 'terms']) assert.ok(!existsSync(join(out, 'docs.dozor.run', lang, name)), 'docs ' + join(lang, name));
    assert.ok(existsSync(join(out, 'docs.dozor.run', lang, 'api', 'index.html')));
    assert.ok(!existsSync(join(out, 'dozor.run', lang, 'docs')));
  }
  for (const host of ['dozor.run', 'docs.dozor.run']) {
    assert.ok(existsSync(join(out, host, 'favicon.ico')) && existsSync(join(out, host, '_astro', 'site.css')), host);
    // T-540: each host serves the 404 page of each language at /404.html and /en/404.html, never as a page of its own
    assert.ok(existsSync(join(out, host, '404.html')) && existsSync(join(out, host, 'en', '404.html')), host + ' 404');
    assert.ok(!existsSync(join(out, host, 'en', '404')), host + ' en/404/');
  }
});

test('split refuses a build without the 404 page of a language; verify refuses a 404 page that loads something', () => {
  rmSync(join(dist, 'en', '404'), { recursive: true });
  assert.match(fails('split.mjs', join(work, 'release'), dist), /missing en[\\/]404[\\/]index\.html/);
  mkdirSync(join(dist, 'en', '404'));
  writeFileSync(join(dist, 'en', '404', 'index.html'), '<!doctype html>\n<html lang="en">\n<meta name="robots" content="noindex"><script></script>');
  const out = join(work, 'release');
  run('split.mjs', out, dist);
  assert.match(fails('verify.mjs', out), /en[\\/]404\.html: loads something/);
});

test('split refuses a page directory it has no host for, before writing anything', () => {
  page(join('pricing', 'index.html'), 'https://dozor.run/pricing/');
  assert.match(fails('split.mjs', join(work, 'release'), dist), /No host for pricing/);
  assert.ok(!existsSync(join(work, 'release')));
  rmSync(join(dist, 'pricing'), { recursive: true });
  page(join('en', 'pricing', 'index.html'), 'https://dozor.run/en/pricing/');
  assert.match(fails('split.mjs', join(work, 'release'), dist), /No host for en[\\/]pricing/);
});

test('split refuses root files it has no host for (sitemap, robots.txt, another error page) and files under en/', () => {
  for (const file of ['500.html', 'sitemap-index.xml', 'robots.txt']) {
    writeFileSync(join(dist, file), '');
    assert.match(fails('split.mjs', join(work, 'release'), dist), new RegExp('No host for ' + file.replace('.', '\\.')));
    rmSync(join(dist, file));
  }
  writeFileSync(join(dist, 'en', 'robots.txt'), '');
  assert.match(fails('split.mjs', join(work, 'release'), dist), /No host for en[\\/]robots\.txt/);
  assert.ok(!existsSync(join(work, 'release')));
});

test('verify refuses a file outside the pages, the hashed assets and the shared root files', () => {
  const out = join(work, 'release');
  run('split.mjs', out, dist);
  writeFileSync(join(out, 'docs.dozor.run', 'robots.txt'), '');
  assert.match(fails('verify.mjs', out), /unexpected file on docs\.dozor\.run: robots\.txt/);
});

test('split refuses a build without a legal page', () => {
  rmSync(join(dist, 'en', 'terms'), { recursive: true });
  assert.match(fails('split.mjs', join(work, 'release'), dist), /missing en[\\/]terms[\\/]index\.html/);
});

test('verify refuses a legal page on docs.dozor.run and a missing one on dozor.run', () => {
  const out = join(work, 'release');
  run('split.mjs', out, dist);
  cpSync(join(out, 'dozor.run', 'en', 'privacy'), join(out, 'docs.dozor.run', 'en', 'privacy'), { recursive: true });
  assert.match(fails('verify.mjs', out), /legal page on docs\.dozor\.run/);
  rmSync(join(out, 'docs.dozor.run', 'en', 'privacy'), { recursive: true });
  rmSync(join(out, 'dozor.run', 'terms'), { recursive: true });
  assert.match(fails('verify.mjs', out), /pages of dozor\.run/);
});

test('verify refuses a page whose canonical names another place', () => {
  const out = join(work, 'release');
  run('split.mjs', out, dist);
  writeFileSync(join(out, 'dozor.run', 'privacy', 'index.html'), '<link rel="canonical" href="https://docs.dozor.run/privacy/">');
  assert.match(fails('verify.mjs', out), /canonical of dozor\.run\/privacy\/index\.html/);
});
