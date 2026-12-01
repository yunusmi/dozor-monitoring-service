// Test runner of packages/core: red when there is nothing to run, so "no tests" never looks like "tests passed".
// Usage: node scripts/run-tests.mjs [packageDir]
import { run } from 'node:test';
import { readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spec } from 'node:test/reporters';

const root = path.resolve(process.argv[2] ?? '.');
const src = path.join(root, 'src');
const problems = [];
const files = [];
const all = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? all(p) : [p];
});

const domains = existsSync(src) ? readdirSync(src, { withFileTypes: true }) : [];
for (const e of domains) {
  if (!e.isDirectory()) { problems.push(`src/${e.name}: files live in src/<domain>/`); continue; }
  const own = all(path.join(src, e.name));
  const tests = own.filter((f) => f.endsWith('.test.ts'));
  if (!tests.length) problems.push(`src/${e.name}: no *.test.ts`);
  // a test under another name would silently never run
  for (const f of own) {
    if (/[._-](test|spec)\.[cm]?[jt]sx?$/i.test(f) && !f.endsWith('.test.ts')) problems.push(`${path.relative(root, f)}: name tests *.test.ts`);
    else if (!f.endsWith('.ts')) problems.push(`${path.relative(root, f)}: only .ts files in src`);
  }
  files.push(...tests);
}
if (!files.length) problems.push('no test files in src');

if (problems.length) {
  console.error(problems.map((p) => `core tests: ${p}`).join('\n'));
  process.exit(1);
}

const passed = new Map(files.map((f) => [f, 0]));
let failed = 0;
const stream = run({ files: files.sort(), concurrency: true });
stream.on('test:pass', (t) => {
  const f = t.file && path.resolve(t.file);
  // skipped, todo, suites and the file-level entry prove nothing
  if (!f || !passed.has(f) || t.skip !== undefined || t.todo !== undefined || t.details?.type === 'suite') return;
  if (path.resolve(root, t.name) === f || path.resolve(t.name) === f) return;
  passed.set(f, passed.get(f) + 1);
});
stream.on('test:fail', () => { failed++; });
stream.compose(new spec()).pipe(process.stdout);
stream.on('end', () => {
  const empty = [...passed].filter(([, n]) => n === 0).map(([f]) => path.relative(root, f));
  for (const f of empty) console.error(`core tests: ${f}: no passed test`);
  if (failed || empty.length) process.exitCode = 1;
});
