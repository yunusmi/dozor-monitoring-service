import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

if (!process.argv[2]) throw Error('Supply the output of split.mjs');
const root = resolve(process.argv[2]);
const hosts = ['dozor.run', 'docs.dozor.run'];
// dozor.run serves exactly the landing and the legal pages (T-511) in both languages; docs.dozor.run never serves a legal page.
const LANDING_PAGES = ['', 'privacy', 'terms'].flatMap((name) => ['', 'en'].map((lang) => join(lang, name, 'index.html'))).sort();
const LEGAL = new Set(['privacy', 'terms']);
// Besides pages, a host holds only the hashed assets and the shared root files that split.mjs lists.
const SHARED_FILES = new Set(['favicon.ico', 'apple-touch-icon.png', 'og-image-1200x630.png']);
// The 404 page of each language (T-540): self-contained (no script, no file of its own), not indexed, no canonical link.
const NOT_FOUND = new Map([['404.html', 'ru'], [join('en', '404.html'), 'en']]);
// Root files only dozor.run serves (T-510: the author's photo)
const LANDING_FILES = new Set(['yunus-ashyrov-600.jpg', 'yunus-ashyrov-600.webp']);
let checked = 0;
for (const host of hosts) {
  const dir = join(root, host);
  const files = readdirSync(dir, { recursive: true }).filter((p) => statSync(join(dir, p)).isFile());
  for (const file of files) {
    assert.ok(file.endsWith('.html') || file.split(sep)[0] === '_astro' || SHARED_FILES.has(file) || (host === 'dozor.run' && LANDING_FILES.has(file)), 'unexpected file on ' + host + ': ' + file);
  }
  for (const [file, lang] of NOT_FOUND) {
    assert.ok(files.includes(file), host + ': missing ' + file);
    const html = readFileSync(join(dir, file), 'utf8');
    assert.ok(html.startsWith('<!doctype html>\n<html lang="' + lang + '">'), host + '/' + file + ': language');
    assert.match(html, /<meta name="robots" content="noindex">/, host + '/' + file);
    assert.doesNotMatch(html, /<script|<link |\bsrc=|url\((?!#)/i, host + '/' + file + ': loads something');
  }
  const pages = files.filter((p) => p.endsWith('.html') && !NOT_FOUND.has(p));
  assert.ok(pages.includes('index.html') && pages.includes(join('en', 'index.html')), host);
  if (host === 'dozor.run') assert.deepEqual([...pages].sort(), LANDING_PAGES, 'pages of dozor.run');
  for (const page of pages) {
    const parts = page.split(sep);
    if (host === 'docs.dozor.run') assert.ok(!LEGAL.has(parts[0] === 'en' ? parts[1] : parts[0]), 'legal page on docs.dozor.run: ' + page);
    const html = readFileSync(join(dir, page), 'utf8');
    const base = new URL('https://' + host + '/' + parts.join('/'));
    // Each page must live on the host and path its canonical link names.
    const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
    assert.equal(canonical, new URL('./', base).href, 'canonical of ' + host + '/' + parts.join('/'));
    for (const [, href] of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
      const url = new URL(href, base);
      if (!hosts.includes(url.hostname)) continue;
      assert.equal(url.protocol, 'https:', href);
      const target = resolve(root, url.hostname, '.' + decodeURIComponent(url.pathname));
      assert.ok(target === join(root, url.hostname) || target.startsWith(join(root, url.hostname) + sep));
      const file = statSync(target).isDirectory() ? join(target, 'index.html') : target;
      assert.ok(statSync(file).isFile(), href);
      if (url.hash) {
        const id = decodeURIComponent(url.hash.slice(1));
        assert.ok(readFileSync(file, 'utf8').includes('id="' + id + '"'), page + ' -> ' + href);
      }
      checked++;
    }
  }
  console.log(host, pages.length, 'pages');
}
console.log(checked, 'local links and assets verified');
