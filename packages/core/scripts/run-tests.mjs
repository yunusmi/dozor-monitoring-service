// Test runner of packages/core: red when there is nothing to run, so "no tests" never looks like "tests passed".
// Usage: node scripts/run-tests.mjs [packageDir]
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// Red until the run has ended and everything is proven.
process.exitCode = 1;

const root = path.resolve(process.argv[2] ?? '.');
const src = path.join(root, 'src');
const problems = [];
const files = [];
const all = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? all(p) : [p];
});

for (const e of existsSync(src) ? readdirSync(src, { withFileTypes: true }) : []) {
  if (!e.isDirectory()) { problems.push(`src/${e.name}: files live in src/<domain>/`); continue; }
  const own = all(path.join(src, e.name));
  const tests = own.filter((f) => f.endsWith('.test.ts'));
  if (!tests.length) problems.push(`src/${e.name}: no *.test.ts`);
  for (const f of own) {
    const rel = path.relative(root, f);
    if (!f.endsWith('.ts')) problems.push(`${rel}: only .ts files in src`);
    // judged by content, not by name: a test in any other file would silently never run
    else if (!f.endsWith('.test.ts') && /['"`](node:)?test(\/[\w/]*)?['"`]/.test(readFileSync(f, 'utf8'))) problems.push(`${rel}: node:test only in *.test.ts`);
  }
  files.push(...tests);
}
if (!files.length) problems.push('no test files in src');

if (problems.length) {
  console.error(problems.map((p) => `core tests: ${p}`).join('\n'));
  process.exit(1);
}

// A test that ends the process would hide the tests after it: ending the process is an error.
const noExit = `for (const k of ['exit', 'reallyExit', 'abort', 'kill']) process[k] = () => { throw new Error('process.' + k + ' in a test'); };`;

const passed = new Map(files.map((f) => [f, 0]));
let failed = 0;
const unproven = [];
const stream = run({
  files: files.sort(),
  concurrency: true,
  timeout: 60_000,
  execArgv: [...process.execArgv, '--import', `data:text/javascript,${encodeURIComponent(noExit)}`],
});
stream.on('test:pass', (t) => {
  const f = t.file && path.resolve(t.file);
  if (t.skip !== undefined || t.todo !== undefined) { unproven.push(t.name); return; }
  // suites and the file-level entry prove nothing
  if (!f || !passed.has(f) || t.details?.type === 'suite') return;
  if (path.resolve(root, t.name) === f || path.resolve(t.name) === f) return;
  passed.set(f, passed.get(f) + 1);
});
stream.on('test:fail', () => { failed++; });
stream.compose(new spec()).pipe(process.stdout);
stream.on('end', () => {
  const empty = [...passed].filter(([, n]) => n === 0).map(([f]) => path.relative(root, f));
  for (const f of empty) console.error(`core tests: ${f}: no passed test`);
  for (const n of unproven) console.error(`core tests: skipped or todo: ${n}`);
  if (!failed && !empty.length && !unproven.length) process.exitCode = 0;
});
