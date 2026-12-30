import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('./audit.mjs', import.meta.url));

test('scan NUL and UTF-16 fixtures without printing matches or paths', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dozor-t464-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  };
  const scan = (...args) => spawnSync(process.execPath, [scanner, ...args], { cwd, encoding: 'utf8' });
  writeFileSync(join(cwd, 'safe.ts'), 'const data = 1;\0');
  commit();
  assert.equal(scan().status, 0);
  const clean = git('rev-parse', 'HEAD').toString().trim();
  const marker = 'dz_ak_' + 'X'.repeat(43);
  const utf16 = Buffer.from('\ufeff' + marker, 'utf16le');
  writeFileSync(join(cwd, 'fixture.ts'), 'x\0' + marker + ' ' + marker);
  writeFileSync(join(cwd, 'le.bin'), utf16);
  writeFileSync(join(cwd, 'be.bin'), Buffer.from(utf16).swap16());
  commit();
  const result = scan();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /hits: 3\b/);
  assert.match(result.stdout, /occurrences: 4\b/);
  assert.ok(!result.stdout.includes(marker));
  git('branch', 'other');
  git('switch', '--detach', clean);
  assert.equal(scan().status, 0);
  const all = scan('--all-refs');
  assert.equal(all.status, 1);
  assert.match(all.stdout, /hits: 3\b/);
  assert.doesNotMatch(all.stdout, /fixture\.ts|le\.bin|be\.bin/);
  assert.ok(!all.stdout.includes(marker));
  assert.doesNotMatch(result.stdout, /fixture\.ts|le\.bin|be\.bin/);
});

test('a shared blob under a second, restricted basename fails before content scanning', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dozor-t464-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  const marker = 'dz_ak_' + 'X'.repeat(43);
  writeFileSync(join(cwd, 'a.txt'), marker);
  git('add', 'a.txt');
  const id = git('rev-parse', ':a.txt').toString().trim();
  for (const alias of ['.env.example', 'nested/z fixture.key']) git('update-index', '--add', '--cacheinfo', '100644', id, alias);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'alias');
  const result = spawnSync(process.execPath, [scanner], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /restricted: 1\b/);
  assert.match(result.stdout, /hits: 0\b/);
  assert.doesNotMatch(result.stdout, /fixture|\.key|\.env|a\.txt/);
  assert.ok(!result.stdout.includes(marker));
});
