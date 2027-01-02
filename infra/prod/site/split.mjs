import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Split a single build into two static sites. Never merge releases into an existing directory.
//   dozor.run       the landing and the legal pages (T-511), in both languages
//   docs.dozor.run  everything under docs/ and en/docs/, moved to the root of its host
//   both hosts      their own copy of the hashed assets (_astro) and of the listed root files (icons, share card), and the 404 page
//                   (T-540) at /404.html and /en/404.html (the build writes 404.html and en/404/index.html)
// Everything else in the build is refused, directories and root files alike (a 404 page, a sitemap, robots.txt): whoever adds one
// places it here for the right host (and in verify.mjs), so nothing is copied to both hosts by accident.
const LANDING_PAGES = ['', 'privacy', 'terms'];
const LANGS = ['', 'en'];
const SHARED_DIRS = ['_astro'];
const SHARED_FILES = ['favicon.ico', 'apple-touch-icon.png', 'og-image-1200x630.png'];
// Root files only the landing uses (T-510: the author's photo)
const LANDING_FILES = ['yunus-ashyrov-600.jpg', 'yunus-ashyrov-600.webp'];

const dist = resolve(process.argv[3] ?? fileURLToPath(new URL('../../../apps/site/dist/', import.meta.url)));
const target = process.argv[2];
if (!target) throw new Error('Supply an unused output directory');
const root = resolve(target);
if (root === dist || root.startsWith(dist + sep)) throw new Error('Choose a directory outside dist');

const page = (lang, name) => join(lang, name, 'index.html');
// The 404 page of both languages (apps/site/src/pages/404.astro, en/404.astro): where the build writes it, where a host serves it.
const NOT_FOUND = { '': { from: '404.html', to: '404.html' }, en: { from: join('en', '404', 'index.html'), to: join('en', '404.html') } };
const required = [...LANGS.flatMap((lang) => [...LANDING_PAGES.map((name) => page(lang, name)), join(lang, 'docs', 'index.html'), NOT_FOUND[lang].from]), '_astro'];
for (const path of required) {
  if (!existsSync(join(dist, path))) throw new Error('Build apps/site first: missing ' + path);
}
const placed = new Set(['index.html', 'docs', ...LANDING_PAGES.filter(Boolean)]);
const notFoundEntry = { '': '404.html', en: '404' };
const shared = new Set([...SHARED_DIRS, ...SHARED_FILES]);
for (const lang of LANGS) {
  for (const entry of readdirSync(join(dist, lang))) {
    if (placed.has(entry) || entry === notFoundEntry[lang] || (lang === '' && (entry === 'en' || shared.has(entry) || LANDING_FILES.includes(entry)))) continue;
    throw new Error('No host for ' + join(lang, entry) + ': place it in infra/prod/site/split.mjs and verify.mjs');
  }
}

mkdirSync(root);
for (const host of ['dozor.run', 'docs.dozor.run']) {
  const base = join(root, host);
  mkdirSync(join(base, 'en'), { recursive: true });
  for (const asset of shared) {
    if (existsSync(join(dist, asset))) cpSync(join(dist, asset), join(base, asset), { recursive: true });
  }
  for (const lang of LANGS) {
    cpSync(join(dist, NOT_FOUND[lang].from), join(base, NOT_FOUND[lang].to));
    if (host === 'dozor.run') {
      if (lang === '') for (const file of LANDING_FILES) if (existsSync(join(dist, file))) cpSync(join(dist, file), join(base, file));
      for (const name of LANDING_PAGES) {
        mkdirSync(join(base, lang, name), { recursive: true });
        cpSync(join(dist, page(lang, name)), join(base, page(lang, name)));
      }
    } else cpSync(join(dist, lang, 'docs'), join(base, lang), { recursive: true });
  }
}
