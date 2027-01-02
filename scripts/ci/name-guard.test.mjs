// node --test scripts/ci/name-guard.test.mjs
// The planted token is built from char codes at run time, so this file never holds the word it looks for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countHits, scan } from './name-guard.mjs';

const token = String.fromCharCode(112, 97, 100, 101, 108);
const cyrillic = String.fromCharCode(0x43f, 0x430, 0x434, 0x435, 0x43b);
const upperFirst = (s) => s[0].toUpperCase() + s.slice(1);
const GUARD = fileURLToPath(new URL('./name-guard.mjs', import.meta.url));

test('the planted token is caught in any case and inside longer words', () => {
  for (const text of [
    token,
    token.toUpperCase(),
    `${upperFirst(token)}App`,
    `https://gateway.${token}app.club/x`,
    `const ${token}Id = 1;`,
    `gatewayx${token}xclub`,
    upperFirst(cyrillic),
  ]) assert.equal(countHits(text), 1, `planted form #${String(text.length)}`);
});

test('every run with the token counts once; clean text has none', () => {
  assert.equal(countHits(`${token} and ${token}app, then ${token}`), 3);
  assert.equal(countHits('CompanyApp · company.io · Acme · shop · part-of=shop'), 0);
  assert.equal(countHits(''), 0);
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'name-guard-'));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir }).status, 0, `git ${args.join(' ')}`);
  git('init', '-q');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'design_handoffs'));
  writeFileSync(join(dir, 'src', 'clean.ts'), "export const name = 'CompanyApp';\n");
  writeFileSync(join(dir, 'src', 'planted.ts'), `export const host = '${token}app.club';\n`);
  writeFileSync(join(dir, 'design_handoffs', 'spec.md'), `${token}\n`);
  writeFileSync(join(dir, 'untracked.txt'), `${token}\n`);
  writeFileSync(join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(token)]));
  git('add', 'src', 'design_handoffs', 'blob.bin');
  return dir;
}

test('scan reports tracked files only, skips design_handoffs and binary files', (t) => {
  const dir = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(scan(dir), [{ file: 'src/planted.ts', hits: 1 }]);
});

test('the CLI fails with the file list and never prints the token', (t) => {
  const dir = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [GUARD, '--root', dir], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/planted\.ts \(1\)/);
  assert.equal(`${r.stdout}${r.stderr}`.toLowerCase().includes(token), false);
  rmSync(join(dir, 'src', 'planted.ts'));
  const clean = spawnSync(process.execPath, [GUARD, '--root', dir], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
});
