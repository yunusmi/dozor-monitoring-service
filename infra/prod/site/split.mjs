import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Split a single build into two static sites. Never merge releases into an existing directory.
const dist = resolve(process.argv[3] ?? fileURLToPath(new URL('../../../apps/site/dist/', import.meta.url)));
const target = process.argv[2];
if (!target) throw new Error('Supply an unused output directory');
const root = resolve(target);
if (root === dist || root.startsWith(dist + sep)) throw new Error('Choose a directory outside dist');
const paths = ['index.html', 'en/index.html', 'docs/index.html', 'en/docs/index.html', '_astro'];
for (const path of paths) {
  if (!existsSync(join(dist, path))) throw new Error('Build apps/site first: missing ' + path);
}
mkdirSync(root);
for (const host of ['dozor.run', 'docs.dozor.run']) {
  const base = join(root, host);
  mkdirSync(join(base, 'en'), { recursive: true });
  for (const asset of readdirSync(dist)) {
    if (!['index.html', 'docs', 'en'].includes(asset)) cpSync(join(dist, asset), join(base, asset), { recursive: true });
  }
  for (const lang of ['', 'en']) {
    if (host === 'dozor.run') cpSync(join(dist, lang, 'index.html'), join(base, lang, 'index.html'));
    else cpSync(join(dist, lang, 'docs'), join(base, lang), { recursive: true });
  }
}
