import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Split a single build into two static sites. Never merge releases into an existing directory.
//   dozor.run       the landing and the legal pages (T-511), in both languages
//   docs.dozor.run  everything under docs/ and en/docs/, moved to the root of its host
// Every other directory of the build is refused: a new page must be placed here (and in verify.mjs), never copied to both hosts.
const LANDING_PAGES = ['', 'privacy', 'terms'];
const LANGS = ['', 'en'];
const SHARED_DIRS = ['_astro'];

const dist = resolve(process.argv[3] ?? fileURLToPath(new URL('../../../apps/site/dist/', import.meta.url)));
const target = process.argv[2];
if (!target) throw new Error('Supply an unused output directory');
const root = resolve(target);
if (root === dist || root.startsWith(dist + sep)) throw new Error('Choose a directory outside dist');

const page = (lang, name) => join(lang, name, 'index.html');
const required = [...LANGS.flatMap((lang) => [...LANDING_PAGES.map((name) => page(lang, name)), join(lang, 'docs', 'index.html')]), '_astro'];
for (const path of required) {
  if (!existsSync(join(dist, path))) throw new Error('Build apps/site first: missing ' + path);
}
const isDir = (path) => statSync(path).isDirectory();
const placed = new Set(['index.html', 'docs', ...LANDING_PAGES.filter(Boolean)]);
for (const lang of LANGS) {
  for (const entry of readdirSync(join(dist, lang))) {
    if (placed.has(entry) || (lang === '' && (entry === 'en' || SHARED_DIRS.includes(entry) || !isDir(join(dist, entry))))) continue;
    throw new Error('No host for ' + join(lang, entry) + ': place it in infra/prod/site/split.mjs and verify.mjs');
  }
}

mkdirSync(root);
for (const host of ['dozor.run', 'docs.dozor.run']) {
  const base = join(root, host);
  mkdirSync(join(base, 'en'), { recursive: true });
  // Shared files of the root (icons, share card) and the hashed assets: every host gets its own copy.
  for (const asset of readdirSync(dist)) {
    if (SHARED_DIRS.includes(asset) || !isDir(join(dist, asset))) {
      if (asset !== 'index.html') cpSync(join(dist, asset), join(base, asset), { recursive: true });
    }
  }
  for (const lang of LANGS) {
    if (host === 'dozor.run') {
      for (const name of LANDING_PAGES) {
        mkdirSync(join(base, lang, name), { recursive: true });
        cpSync(join(dist, page(lang, name)), join(base, page(lang, name)));
      }
    } else cpSync(join(dist, lang, 'docs'), join(base, lang), { recursive: true });
  }
}
