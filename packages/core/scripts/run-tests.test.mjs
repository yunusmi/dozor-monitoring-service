// The runner itself: every way to "pass" without proof must be red. Cases run in throwaway packages.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./run-tests.mjs', import.meta.url));
const base = mkdtempSync(path.join(tmpdir(), 'core runner '));
after(() => rmSync(base, { recursive: true, force: true }));

const T = "import { test, describe, it } from 'node:test';\n";
const INDEX = 'export const a: number = 1;\n';
const GOOD = `${T}import { a } from './index.ts';\ntest('ok', () => { if (a !== 1) throw new Error('x'); });\n`;
const BAD = `${T}test('bad', () => { throw new Error('x'); });\n`;
let n = 0;
function exit(files) {
  const dir = path.join(base, String(n++));
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), body);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', RUNNER, dir], { encoding: 'utf8', env }).status;
}
const good = { 'src/a/index.ts': INDEX, 'src/a/a.test.ts': GOOD };

const GREEN = {
  'a domain with a passing test': good,
  'it inside describe': { ...good, 'src/a/a.test.ts': `${T}describe('s', () => { it('deep', () => {}); });\n` },
  'the word test in product code': { ...good, 'src/a/kind.ts': 'export type Kind = "test" | "live";\n' },
  'a nested directory': { ...good, 'src/a/sub/b.test.ts': `${T}test('b', () => {});\n` },
};
const RED = {
  'no src': { 'package.json': '{}' },
  'no tests': { 'src/a/index.ts': INDEX },
  'a domain without tests': { ...good, 'src/b/index.ts': INDEX },
  'a failing test': { ...good, 'src/a/a.test.ts': BAD },
  'one failing file of two': { ...good, 'src/a/b.test.ts': BAD },
  'a syntax error': { ...good, 'src/a/a.test.ts': 'const x: = ;' },
  'an enum in an imported file': { ...good, 'src/a/index.ts': `${INDEX}enum E { A }\n` },
  'an empty test file': { ...good, 'src/a/a.test.ts': '// nothing\n' },
  'an empty suite': { ...good, 'src/a/a.test.ts': `${T}describe('s', () => {});\n` },
  'only skipped': { ...good, 'src/a/a.test.ts': `${T}test.skip('s', () => {});\n` },
  'a skipped subtest': { ...good, 'src/a/a.test.ts': `${T}test('p', async (t) => { await t.test('s', { skip: true }, () => {}); });\n` },
  'a skipped suite next to a passing test': { ...good, 'src/a/a.test.ts': `${T}test('p', () => {});\ndescribe.skip('s', () => { it('x', () => { throw new Error('x'); }); });\n` },
  'a todo test': { ...good, 'src/a/a.test.ts': `${T}test('p', () => {});\ntest.todo('later');\n` },
  'a spec file': { ...good, 'src/a/b.spec.ts': BAD },
  'tests.ts': { ...good, 'src/a/tests.ts': BAD },
  '__tests__/x.ts': { ...good, 'src/a/__tests__/x.ts': BAD },
  'a helper that registers tests': { ...good, 'src/a/a.test.helper.ts': BAD },
  'a dynamic import of node:test': { ...good, 'src/a/h.ts': "const { test } = await import('node:test');\ntest('bad', () => { throw new Error('x'); });\n" },
  'a .mts test': { ...good, 'src/a/b.test.mts': BAD },
  'a loose file in src': { ...good, 'src/z.ts': INDEX },
  'process.exit(0) in the only test': { ...good, 'src/a/a.test.ts': `${T}test('p', () => { process.exit(0); });\n` },
  'process.exit(0) after a passed test': { ...good, 'src/a/a.test.ts': `${T}const w = () => new Promise((r) => setTimeout(r, 100));\ntest('p', w);\ntest('q', async () => { await w(); process.exit(0); });\ntest('bad', () => { throw new Error('x'); });\n` },
  'process.reallyExit(0) after a passed test': { ...good, 'src/a/a.test.ts': `${T}const w = () => new Promise((r) => setTimeout(r, 100));\ntest('p', w);\ntest('q', async () => { await w(); (process as any).reallyExit(0); });\ntest('bad', () => { throw new Error('x'); });\n` },
  'a late rejection': { ...good, 'src/a/a.test.ts': `${T}test('p', () => { setTimeout(() => { Promise.reject(new Error('x')); }, 20); });\n` },
  'a throw after the tests': { ...good, 'src/a/a.test.ts': `${T}test('p', () => {});\nthrow new Error('x');\n` },
};
for (const [name, files] of Object.entries(GREEN)) test(`green: ${name}`, () => assert.equal(exit(files), 0));
for (const [name, files] of Object.entries(RED)) test(`red: ${name}`, () => assert.equal(exit(files), 1));
