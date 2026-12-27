import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

if (!process.argv[2]) throw Error('Supply the output of split.mjs');
const root = resolve(process.argv[2]);
const hosts = ['dozor.run', 'docs.dozor.run'];
let checked = 0;
for (const host of hosts) {
  const dir = join(root, host);
  const pages = readdirSync(dir, { recursive: true }).filter((p) => p.endsWith('.html'));
  assert.ok(pages.includes('index.html') && pages.includes(join('en', 'index.html')), host);
  for (const page of pages) {
    const html = readFileSync(join(dir, page), 'utf8');
    const base = new URL('https://' + host + '/' + page.split(sep).join('/'));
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
