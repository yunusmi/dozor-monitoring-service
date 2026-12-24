import { test as nodeTest } from 'node:test';

// The gate tests run in SHARDS processes (T-190): `node --test` runs files in parallel but the tests of one file in order, and these
// tests spend their time in child processes. Each gate.test.mjs / gate.<k>.test.mjs imports this module as `gate.cases.mjs?shard=i/n`
// and registers every n-th test from the i-th; the query also gives each shard its own module instance. Imported without a query
// (or run directly) it registers every test. gate.test.mjs checks that the shard files cover 0..n-1 exactly once.
// Register tests ONLY through `test` below, at the top level: `nodeTest`, `describe` or `it` would run in every shard.
export const SHARDS = 6;
const shardSpec = new URL(import.meta.url).searchParams.get('shard');
const [shardIndex, shardCount] = shardSpec === null ? [0, 1] : shardSpec.split('/').map(Number);
if (!Number.isInteger(shardIndex) || !Number.isInteger(shardCount) || shardCount < 1 || shardIndex < 0 || shardIndex >= shardCount) {
  throw new Error(`gate.cases.mjs: bad shard "${shardSpec}", expected i/n with 0 <= i < n`);
}
let ordinal = 0;
const test = (...args) => (ordinal++ % shardCount === shardIndex ? nodeTest(...args) : undefined);

process.env.HARNESS_ALLOW_CONFIG_OVERRIDE = '1'; // tests set HARNESS_CONFIG ad hoc (honoured only with this flag)
process.env.GATE_MIN_FREE_MB = '0'; // real runs must not depend on the free space of the test machine (the disk test sets its own)
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classify, plan, changedFiles, repoRoot, resolveBase, fingerprint, spawnable, stopHookDecision as decideStop, parseRunArgs, diskTooLow, isEntry, minFreeMb, watchDisk, diskPaths, diskTooLowAny, diskPollMs } from '../gate.mjs';

const changedFilesOf = (dir) => changedFiles(repoRoot(dir));
const GATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'gate.mjs');
const sh = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const NODE = process.execPath;

// Test config: an extraCheck for a native app and a manualCheck for deploy files. Applied through HARNESS_CONFIG.
const BASE_CFG = {
  git: { integrationBranch: 'development' },
  gate: {
    extraChecks: [{ name: 'mobile: unit tests', paths: ['apps/mobile/**'], cmd: [NODE, '-e', '0'], native: true }],
    manualChecks: [{ name: 'deploy: manual review', paths: ['deploy/**'], note: 'review deploy files by hand' }],
  },
};
const cfgDir = mkdtempSync(join(tmpdir(), 'gate-cfg-'));
let cfgN = 0;
function useConfig(obj) {
  const f = join(cfgDir, `c${cfgN++}.json`);
  writeFileSync(f, JSON.stringify(obj));
  process.env.HARNESS_CONFIG = f;
  return f;
}
function withConfig(obj, fn) {
  const prev = process.env.HARNESS_CONFIG;
  useConfig(obj);
  try { return fn(); } finally { process.env.HARNESS_CONFIG = prev; }
}
useConfig(BASE_CFG);

function repo(name = 'my repo', files = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'gate-')), name);
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'trunk');
  sh(dir, 'config', 'user.email', 't@t');
  sh(dir, 'config', 'user.name', 't');
  const w = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
  w('package.json', '{"name":"root"}');
  w('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
  w('pnpm-lock.yaml', '');
  w('turbo.json', '{}');
  // Every workspace has a check script: a workspace without one is a red check of its own (I6).
  w('apps/api/package.json', '{"name":"@x/api","scripts":{"test":"t"},"dependencies":{"@x/shared":"workspace:*"}}');
  w('apps/web/package.json', '{"name":"@x/web","scripts":{"test":"t"}}');
  w('packages/shared/package.json', '{"name":"@x/shared","scripts":{"test":"t"}}');
  w('README.md', '#');
  for (const [p, c] of Object.entries(files)) w(p, c);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'init');
  sh(dir, 'branch', 'development');
  sh(dir, 'switch', '-qc', 'work');
  // the work branch is ahead of its base; with HEAD on the base of a one-commit repo the whole content counts as changed
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
  return { dir, w };
}
const run = (dir, fake, extra = []) => spawnSync(NODE, [GATE, 'run', ...extra], { cwd: dir, encoding: 'utf8', env: { ...process.env, GATE_FAKE_RUNNER: fake } });
// Fake run + removing the fake mark: imitates a real green gate.json (tests only).
const green = (dir) => {
  const r = run(dir, 'pass');
  const p = join(dir, '.claude/state/gate.json');
  const g = JSON.parse(readFileSync(p, 'utf8'));
  delete g.fake;
  writeFileSync(p, JSON.stringify(g));
  return r;
};
const stop = (dir, sid = 's1', extra = {}) =>
  spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ cwd: dir, session_id: sid, ...extra }) });

test('docs-only: stop-hook allows, run needs no checks', () => {
  const { dir, w } = repo();
  w('docs/a.md', 'x'); w('.claude/tasks/T.json', '{}');
  assert.equal(stop(dir).status, 0);
  const r = run(dir, 'fail');
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).checks, []);
});

test('no changes -> 0', () => {
  const { dir } = repo();
  assert.equal(stop(dir).status, 0);
});

test('code without gate.json -> 2; after run pass -> 0; edit after -> 2', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const s1 = stop(dir);
  assert.equal(s1.status, 2);
  assert.match(s1.stderr, /quality gate has not passed/);
  assert.equal(green(dir).status, 0);
  assert.equal(stop(dir).status, 0); // gate.json itself does not change the fingerprint
  w('apps/web/src/a.ts', '2');
  assert.equal(stop(dir, 's2').status, 2);
});

test('run fail -> exit 1, stop-hook 2 with red checks', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  assert.equal(run(dir, 'fail').status, 1);
  const s = stop(dir);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /Red checks/);
});

test('budget: the 3rd block of the same fingerprint -> 0 escalated', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  assert.equal(stop(dir).status, 2);
  assert.equal(stop(dir, 's1', { stop_hook_active: true }).status, 2);
  const s3 = stop(dir, 's1', { stop_hook_active: true });
  assert.equal(s3.status, 0);
  assert.match(s3.stderr, /retry budget \(2\) exhausted/);
  const st = JSON.parse(readFileSync(join(dir, '.claude/state/gate-stops.json'), 'utf8'));
  assert.ok(Object.values(st).some((e) => e.escalated === true));
  assert.equal(stop(dir, 'other').status, 2); // another session has its own counter
});

test('internal stop-hook error -> fail-open 0', () => {
  const t = mkdtempSync(join(tmpdir(), 'nogit-'));
  const r = spawnSync(NODE, [GATE, 'stop-hook'], { cwd: t, encoding: 'utf8', input: JSON.stringify({ cwd: t }) });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /internal stop-hook error/);
  const r2 = spawnSync(NODE, [GATE, 'stop-hook'], { cwd: t, encoding: 'utf8', input: '{not json' });
  assert.equal(r2.status, 0);
});

test('non-ASCII in file and repo names', () => {
  const { dir, w } = repo('日本語 dir (x)');
  w('apps/web/src/über file.ts', '1');
  assert.equal(stop(dir).status, 2);
  assert.equal(green(dir).status, 0);
  assert.equal(stop(dir).status, 0);
});

test('a deleted file changes the fingerprint', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'a');
  w('apps/web/src/a.ts', '2');
  green(dir);
  assert.equal(stop(dir).status, 0);
  rmSync(join(dir, 'apps/web/src/a.ts'));
  assert.equal(stop(dir, 's9').status, 2);
});

test('classification of workspaces and root config files; turbo plan with filters', () => {
  const { dir } = repo();
  let c = classify(dir, ['apps/web/src/a.ts', 'packages/shared/x.css']);
  assert.deepEqual(c.workspaces, ['@x/shared', '@x/web']);
  assert.equal(c.rootConfig, false);
  const p = plan(dir, ['apps/web/src/a.ts'], {});
  assert.deepEqual(p.checks[0].cmd, ['pnpm', 'exec', 'turbo', 'run', 'lint', 'typecheck', 'test', '--filter=...@x/web']);
  for (const f of ['package.json', 'pnpm-lock.yaml', 'turbo.json', 'tsconfig.base.json', '.prettierrc.json', '.prettierignore', 'pnpm-workspace.yaml']) {
    const pc = plan(dir, [f], {});
    assert.equal(classify(dir, [f]).rootConfig, true, f);
    assert.ok(!pc.checks[0].cmd.some((a) => a.startsWith('--filter')), f);
  }
  c = classify(dir, ['docs/x.ts', 'a.md']);
  assert.equal(c.docsOnly, true);
  assert.equal(plan(dir, ['a.md'], {}).checks.length, 0);
});

test('workspaceTasks from config end up in the turbo command', () => {
  const { dir } = repo('my repo', { 'apps/web/package.json': '{"name":"@x/web","scripts":{"build":"b"}}' });
  withConfig({ gate: { workspaceTasks: ['build'] } }, () => {
    assert.deepEqual(plan(dir, ['apps/web/a.ts'], {}).checks[0].cmd.slice(-3), ['run', 'build', '--filter=...@x/web']);
  });
});

test('harness paths -> node --test of the harness test files', () => {
  const { dir, w } = repo();
  w('scripts/harness/tests/a.test.mjs', ''); w('.claude/hooks/tests/b.test.mjs', '');
  for (const f of ['scripts/harness/x.mjs', '.claude/hooks/g.mjs', '.claude/settings.json']) {
    const p = plan(dir, [f], {});
    assert.equal(p.checks.length, 1, f);
    assert.ok(p.checks[0].cmd.includes('scripts/harness/tests/a.test.mjs') && p.checks[0].cmd.includes('.claude/hooks/tests/b.test.mjs'), f);
  }
});

test('extraChecks: covered, run in the config cwd/env, native skipped with --skip-native', () => {
  const { dir } = repo();
  const f = 'apps/mobile/app/X.java';
  assert.deepEqual(classify(dir, [f]).uncovered, []);
  const a = plan(dir, [f], { skipNative: true });
  assert.equal(a.checks.length, 1);
  assert.equal(a.checks[0].skipped, true);
  assert.equal(a.checks[0].note, '--skip-native');
  const a2 = plan(dir, [f, 'apps/mobile/Y.kt'], {});
  assert.equal(a2.checks.length, 1); // one check per extraCheck, not per file
  assert.equal(a2.checks[0].skipped, undefined);
  assert.deepEqual(a2.checks[0].cmd, [NODE, '-e', '0']);
  withConfig({ gate: { extraChecks: [{ name: 'lint py', paths: ['tools/**/*.py'], cmd: ['ruff', 'check'], cwd: 'tools', env: { A: '1' } }] } }, () => {
    const p = plan(dir, ['tools/x/a.py'], { skipNative: true });
    assert.equal(p.checks[0].skipped, undefined); // not native: --skip-native does not apply
    assert.equal(p.checks[0].cwd, join(dir, 'tools'));
    assert.deepEqual(p.checks[0].env, { A: '1' });
  });
});

test('extraChecks run for real: a green and a red command', () => {
  const { dir, w } = repo();
  w('apps/mobile/a.txt', '1');
  assert.equal(run(dir, '').status, 0);
  withConfig({ gate: { extraChecks: [{ name: 'always red', paths: ['apps/mobile/**'], cmd: [NODE, '-e', 'process.exit(3)'] }] } }, () => {
    const r = run(dir, '');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL\s+always red/);
  });
});

test('manualChecks: reported as SKIPPED with the note, covered, stop-hook lists them', () => {
  const { dir, w } = repo();
  const p = plan(dir, ['deploy/prod.yml'], {});
  assert.deepEqual(p.classification.uncovered, []);
  assert.equal(p.checks.length, 1);
  assert.equal(p.checks[0].skipped, true);
  assert.equal(p.checks[0].note, 'review deploy files by hand');
  w('deploy/prod.yml', '1');
  const s = stop(dir);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /SKIPPED[^\n]*deploy: manual review/);
  const r = run(dir, '');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /SKIPPED deploy: manual review — review deploy files by hand/);
});

// Read-only agents work in the shared checkout with other people's edits — the gate does not hold them.
test('stop-hook: reviewer/Explore are not blocked by other people\'s changes', () => {
  for (const agent_type of ['reviewer', 'Explore', 'plugin:reviewer'])
    assert.equal(decideStop({ agent_type, cwd: process.cwd(), session_id: 's' }).code, 0);
});

test('a fake gate.json (fake:true) is rejected by stop-hook', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  assert.equal(run(dir, 'pass').status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).fake, true);
  assert.equal(stop(dir).status, 2);
});

test('base: on the roadmap.json integration branch committed code is checked', () => {
  const { dir, w } = repo();
  w('.claude/tasks/roadmap.json', '{"branch":"feat/int"}');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'roadmap');
  sh(dir, 'switch', '-qc', 'feat/int');
  w('apps/web/src/a.ts', '1');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'code');
  // We stand on the integration branch itself: merge-base == HEAD, but development lags -> the code is visible.
  assert.equal(stop(dir).status, 2);
  assert.ok(changedFilesOf(dir).includes('apps/web/src/a.ts'));
});

test('base: HEAD on the base itself, no upstream -> HEAD~1..HEAD, not "no changes"', () => {
  const { dir, w } = repo();
  sh(dir, 'switch', '-q', 'development');
  w('apps/web/src/a.ts', '1');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'code');
  assert.ok(changedFilesOf(dir).includes('apps/web/src/a.ts'));
  assert.equal(stop(dir).status, 2);
  const r = run(dir, 'pass');
  assert.match(r.stderr, /base not determined/);
});

test('base: the configured integrationBranch is used, with main/master as a fallback', () => {
  const { dir, w } = repo();
  sh(dir, 'branch', 'integ', 'trunk');
  sh(dir, 'branch', '-D', 'development');
  w('apps/web/src/a.ts', '1');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'code');
  // no "development" -> HEAD~1 fallback (warning)
  assert.match(run(dir, 'pass').stderr, /base not determined/);
  withConfig({ git: { integrationBranch: 'integ' } }, () => {
    assert.equal(run(dir, 'pass').stderr, '');
    assert.equal(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).base, sh(dir, 'rev-parse', 'integ').stdout.trim());
  });
  // main/master fallback
  sh(dir, 'branch', 'main', 'trunk');
  assert.equal(run(dir, 'pass').stderr, '');
});

test('base: the green head from gate.json serves as the base on the base itself', () => {
  const { dir, w } = repo();
  sh(dir, 'switch', '-q', 'development');
  w('apps/web/src/a.ts', '1');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'one');
  const head = sh(dir, 'rev-parse', 'HEAD').stdout.trim();
  w('apps/web/src/b.ts', '2');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'two');
  w('.claude/state/gate.json', JSON.stringify({ head })); // service file is not code
  const f = changedFilesOf(dir);
  assert.ok(f.includes('apps/web/src/b.ts') && !f.includes('apps/web/src/a.ts'));
});

test('session-wide block cap (4) and cleanup of old entries', () => {
  const { dir, w } = repo();
  for (let i = 0; i < 4; i++) { w('apps/web/src/a.ts', String(i)); assert.equal(stop(dir, 'S').status, 2, 'block ' + i); }
  w('apps/web/src/a.ts', 'x');
  const s5 = stop(dir, 'S', { stop_hook_active: true });
  assert.equal(s5.status, 0);
  assert.match(s5.stderr, /session-wide block limit/);
  const p = join(dir, '.claude/state/gate-stops.json');
  const st = JSON.parse(readFileSync(p, 'utf8'));
  assert.ok(Object.values(st).some((e) => e.escalated === true));
  st['old:key'] = { blocks: 1, ts: Date.now() - 25 * 3600 * 1000 };
  writeFileSync(p, JSON.stringify(st));
  stop(dir, 'T');
  assert.equal(JSON.parse(readFileSync(p, 'utf8'))['old:key'], undefined);
});

test('stop-hook lists SKIPPED checks (native extraCheck cannot be skipped there, manualCheck can)', () => {
  const { dir, w } = repo();
  w('deploy/a.yml', '1');
  const s = stop(dir);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /SKIPPED[^\n]*deploy/);
});

test('.github yaml -> a yaml check (or skipped when no parser)', () => {
  const { dir, w } = repo();
  w('.github/workflows/ci.yml', 'a: 1');
  const pg = plan(dir, ['.github/workflows/ci.yml'], {});
  assert.equal(pg.checks.length, 1);
  assert.ok(pg.checks[0].skipped === true || ['ruby', 'python3'].includes(pg.checks[0].cmd[0]));
  if (!pg.checks[0].skipped) assert.ok(pg.checks[0].cmd.includes('.github/workflows/ci.yml'));
});

// A path with no category must not give an empty GREEN.
test('a root *.mjs -> node --check (+ the neighbouring test)', () => {
  const { dir, w } = repo();
  w('tool.mjs', 'export {};'); w('tool.test.mjs', '');
  const p = plan(dir, ['tool.mjs'], {});
  assert.deepEqual(p.classification.uncovered, []);
  assert.deepEqual(p.checks[0].cmd.slice(1), ['--check', 'tool.mjs']);
  assert.ok(p.checks[1].cmd.includes('tool.test.mjs'));
});

test('scripts/foo.mjs is covered', () => {
  const { dir, w } = repo();
  w('scripts/foo.mjs', 'export {};'); w('scripts/tests/foo.test.mjs', '');
  const p = plan(dir, ['scripts/foo.mjs'], {});
  assert.deepEqual(p.classification.uncovered, []);
  assert.ok(p.checks.some((c) => c.cmd.includes('--check')));
  assert.ok(p.checks.some((c) => c.cmd.includes('scripts/tests/foo.test.mjs')));
});

test('noCheck defaults: png, .md, docs, dot-files -> no checks; custom noCheck replaces them', () => {
  const { dir } = repo();
  for (const f of ['logo.png', 'a/b.svg', 'README.md', 'docs/a.html', 'design/x.css', '.editorconfig', '.gitattributes', '.dockerignore', '.gitignore', '.vscode/settings.json'])
    assert.deepEqual(plan(dir, [f], {}).checks.map((c) => c.name), [], f);
  withConfig({ gate: { noCheck: ['mockups/**'] } }, () => {
    assert.deepEqual(plan(dir, ['mockups/a.html'], {}).checks, []);
    assert.equal(plan(dir, ['logo.png'], {}).checks[0].uncovered, true);
  });
});

test('an unknown path -> RED, the fake pass does not green it', () => {
  const { dir, w } = repo();
  w('weird/file.xyz', '1');
  const p = plan(dir, ['weird/file.xyz'], {});
  assert.equal(p.checks[0].name, 'uncovered paths');
  assert.equal(p.checks[0].ok, false);
  const r = run(dir, 'pass');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /gate: RED/);
  assert.match(r.stdout, /weird\/file\.xyz/);
  assert.equal(stop(dir).status, 2);
});

test('roadmap.json -> tasks.mjs validate; other .claude/tasks files are docs', () => {
  const { dir } = repo();
  const pr = plan(dir, ['.claude/tasks/roadmap.json'], {});
  assert.equal(pr.checks.length, 1);
  assert.ok(pr.checks[0].cmd[1].endsWith('tasks.mjs') && pr.checks[0].cmd[2] === 'validate');
  assert.deepEqual(plan(dir, ['.claude/tasks/other.json'], {}).checks, []);
});

test('roadmap.json is outside the fingerprint; only it changed -> stop-hook does not block, code still does', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const root = repoRoot(dir);
  const before = fingerprint(root, ['apps/web/src/a.ts']);
  w('.claude/tasks/roadmap.json', '{"a":1}');
  assert.equal(fingerprint(root, ['apps/web/src/a.ts', '.claude/tasks/roadmap.json']), before);
  w('.claude/tasks/roadmap.json', '{"a":2}');
  assert.equal(fingerprint(root, ['apps/web/src/a.ts', '.claude/tasks/roadmap.json']), before);
  assert.equal(stop(dir).status, 2); // code without gate — block
  green(dir);
  w('.claude/tasks/roadmap.json', '{"a":3}');
  assert.equal(stop(dir).status, 0); // a tracker edit does not stale the proof
});

test('stop-hook: only roadmap.json changed -> 0', () => {
  const { dir, w } = repo();
  w('.claude/tasks/roadmap.json', '{"a":1}');
  assert.equal(stop(dir).status, 0);
});

test('harness definitions (.claude/agents|skills|rules|commands) are not docs: harness tests and fingerprint', () => {
  const { dir, w } = repo();
  w('scripts/harness/tests/a.test.mjs', '');
  const root = repoRoot(dir);
  for (const f of ['.claude/agents/x.md', '.claude/skills/s/SKILL.md', '.claude/rules/r.md', '.claude/commands/a/b.md']) {
    const p = plan(dir, [f], {});
    assert.equal(p.classification.docsOnly, false, f);
    assert.equal(p.classification.harness, true, f);
    assert.ok(p.checks[0].cmd.includes('scripts/harness/tests/a.test.mjs'), f);
    w(f, 'a'); const a = fingerprint(root, [f]);
    w(f, 'b'); assert.notEqual(fingerprint(root, [f]), a, f);
  }
  assert.equal(plan(dir, ['README.md', 'docs/x.md'], {}).checks.length, 0);
});

test('a deleted script outside workspaces -> skipped with a note, not a green check', () => {
  const { dir } = repo();
  const p = plan(dir, ['gone.mjs'], {});
  assert.equal(p.checks.length, 1);
  assert.equal(p.checks[0].skipped, true);
  assert.match(p.checks[0].note, /deleted: check references by hand/);
  assert.deepEqual(p.classification.uncovered, []);
});

test('gate.json: base and checks {name, ok, skipped}; an explicit --base does not move head', () => {
  const { dir, w } = repo();
  w('tool.mjs', 'export {};');
  const gj = () => JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8'));
  const headNow = sh(dir, 'rev-parse', 'HEAD').stdout.trim();
  assert.equal(run(dir, '').status, 0);
  let g = gj();
  assert.equal(g.ok, true);
  assert.ok(g.base && g.head === headNow);
  assert.ok(g.checks.every((c) => typeof c.name === 'string' && typeof c.ok === 'boolean'));
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'tool');
  const r = run(dir, '', ['--base', 'HEAD']);
  assert.equal(r.status, 0);
  g = gj();
  assert.equal(g.base, 'HEAD');
  assert.equal(g.head, headNow); // head unchanged, not the new HEAD
  w('del.mjs', 'x'); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'del'); sh(dir, 'rm', '-q', 'del.mjs');
  run(dir, '');
  assert.ok(gj().checks.some((c) => c.skipped === true && /del\.mjs/.test(c.name)));
});

test('stop-hook: png/noCheck changes do not block', () => {
  const { dir, w } = repo();
  w('logo.png', 'x'); w('design/b.html', '<p>');
  assert.equal(stop(dir).status, 0);
});

// ---------- package managers without turbo, packageManager: none ----------
const npmFiles = {
  'turbo.json': null,
  'pnpm-workspace.yaml': null,
  'pnpm-lock.yaml': null,
  'package-lock.json': '{}',
  'package.json': JSON.stringify({ name: 'root', workspaces: ['apps/*', 'packages/*'] }),
  'apps/api/package.json': JSON.stringify({ name: '@x/api', scripts: { lint: 'x', test: 'x' }, dependencies: { '@x/shared': '*' } }),
  'apps/web/package.json': JSON.stringify({ name: '@x/web', scripts: { typecheck: 'x' } }),
  'packages/shared/package.json': JSON.stringify({ name: '@x/shared', scripts: { test: 'x' } }),
};
function npmRepo(manager = 'npm') {
  const { dir, w } = repo();
  for (const [p, c] of Object.entries(npmFiles)) {
    if (c === null) { rmSync(join(dir, p), { force: true }); continue; }
    w(p, c);
  }
  if (manager === 'yarn') { rmSync(join(dir, 'package-lock.json')); w('yarn.lock', ''); }
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'npm');
  sh(dir, 'branch', '-f', 'development');
  return { dir, w };
}

test('npm workspaces without turbo: per-workspace scripts, missing scripts skipped, dependents included', () => {
  const { dir } = npmRepo('npm');
  const p = plan(dir, ['packages/shared/x.ts'], {});
  assert.deepEqual(p.classification.workspaces, ['@x/shared']);
  // shared has "test"; api depends on shared and has lint+test; web does not depend on it
  assert.deepEqual(p.checks.map((c) => c.name).sort(), ['npm run lint (@x/api)', 'npm run test (@x/api)', 'npm run test (@x/shared)']);
  assert.deepEqual(p.checks.find((c) => /shared/.test(c.name)).cmd, ['npm', 'run', 'test']);
  assert.equal(p.checks.find((c) => /shared/.test(c.name)).cwd, join(dir, 'packages/shared'));
  // root config -> every workspace
  const all = plan(dir, ['package.json'], {});
  assert.equal(all.checks.length, 4);
  assert.ok(all.checks.some((c) => c.name === 'npm run typecheck (@x/web)'));
});

test('yarn workspaces without turbo', () => {
  const { dir } = npmRepo('yarn');
  const p = plan(dir, ['apps/web/a.ts'], {});
  assert.deepEqual(p.checks.map((c) => c.cmd), [['yarn', 'run', 'typecheck']]);
});

test('turbo with yarn/npm uses the matching launcher', () => {
  const { dir, w } = npmRepo('npm');
  w('turbo.json', '{}');
  // --no: npm must never download a missing turbo (CI=1 and no TTY would otherwise mean --yes)
  assert.deepEqual(plan(dir, ['apps/web/a.ts'], {}).checks[0].cmd.slice(0, 6), ['npm', 'exec', '--no', '--', 'turbo', 'run']);
  withConfig({ gate: { packageManager: 'yarn' } }, () => {
    assert.deepEqual(plan(dir, ['apps/web/a.ts'], {}).checks[0].cmd.slice(0, 3), ['yarn', 'turbo', 'run']);
  });
});

test('packageManager none: no workspaces, root config files are not a category, sources are uncovered', () => {
  const { dir } = repo();
  withConfig({ gate: { ...BASE_CFG.gate, packageManager: 'none' } }, () => {
    const p = plan(dir, ['apps/web/src/a.ts', 'package.json'], {});
    assert.deepEqual(p.classification.workspaces, []);
    assert.equal(p.classification.rootConfig, false);
    assert.deepEqual(p.classification.uncovered, ['apps/web/src/a.ts', 'package.json']);
    assert.equal(p.checks.length, 1);
    assert.equal(p.checks[0].uncovered, true);
    // extraChecks still work
    assert.equal(plan(dir, ['apps/mobile/x.kt'], {}).checks[0].name, 'mobile: unit tests');
  });
});

test('auto package manager detection from lockfiles', async () => {
  const { detectPackageManager } = await import('../gate.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const { dir } = npmRepo('yarn');
  assert.equal(detectPackageManager(dir, loadConfig(dir)), 'yarn');
  const { dir: d2 } = npmRepo('npm');
  assert.equal(detectPackageManager(d2, loadConfig(d2)), 'npm');
  const { dir: d3 } = repo();
  assert.equal(detectPackageManager(d3, loadConfig(d3)), 'pnpm');
});

// ---------- config errors ----------
test('invalid config: gate run and stop-hook report a clear error and exit non-zero', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const bad = join(cfgDir, 'bad.json');
  const spawn = (args, input) => spawnSync(NODE, [GATE, ...args], { cwd: dir, encoding: 'utf8', input, env: { ...process.env, HARNESS_CONFIG: bad } });
  writeFileSync(bad, '{ not json');
  let r = spawn(['run']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /invalid config.*invalid JSON/s);
  writeFileSync(bad, JSON.stringify({ gate: { packageManager: 'bazel' } }));
  r = spawn(['run']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gate\.packageManager.*auto\|pnpm\|npm\|yarn\|none/);
  writeFileSync(bad, JSON.stringify({ gate: { extraChecks: [{ name: 'x', paths: ['a'], cmd: 'not-an-array' }] } }));
  r = spawn(['stop-hook'], JSON.stringify({ cwd: dir, session_id: 's' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gate\.extraChecks\[0\]\.cmd/);
});

test('a missing config file means defaults', () => {
  const { dir } = repo();
  const prev = process.env.HARNESS_CONFIG;
  process.env.HARNESS_CONFIG = join(cfgDir, 'does-not-exist.json');
  try {
    assert.equal(plan(dir, ['apps/web/a.ts'], {}).checks[0].cmd[0], 'pnpm');
    assert.equal(plan(dir, ['apps/mobile/a.kt'], {}).checks[0].uncovered, true); // no extraChecks in defaults
  } finally { process.env.HARNESS_CONFIG = prev; }
});

test('config in <root>/.claude/harness.config.json is used when HARNESS_CONFIG is unset', () => {
  const { dir, w } = repo();
  w('.claude/harness.config.json', JSON.stringify({ gate: { noCheck: ['weird/**'] } }));
  const prev = process.env.HARNESS_CONFIG;
  delete process.env.HARNESS_CONFIG;
  try {
    assert.deepEqual(plan(dir, ['weird/file.xyz'], {}).checks, []);
  } finally { process.env.HARNESS_CONFIG = prev; }
});

// ---------- config override guard, configHash ----------
test('HARNESS_CONFIG is ignored without HARNESS_ALLOW_CONFIG_OVERRIDE=1', () => {
  const { dir, w } = repo();
  w('weird/file.xyz', '1');
  const lax = join(cfgDir, 'lax.json');
  writeFileSync(lax, JSON.stringify({ gate: { noCheck: ['weird/**'] } }));
  const env = { ...process.env, HARNESS_CONFIG: lax, GATE_FAKE_RUNNER: 'pass' };
  delete env.HARNESS_ALLOW_CONFIG_OVERRIDE;
  const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(r.status, 1); // the lax config was NOT applied: the path is uncovered
  assert.match(r.stdout, /uncovered paths/);
  const r2 = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env: { ...env, HARNESS_ALLOW_CONFIG_OVERRIDE: '1' } });
  assert.equal(r2.status, 0);
});

test('gate.json records configHash: "defaults" without a file, sha256 of the file otherwise', async () => {
  const { configHash } = await import('../lib/config.mjs');
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const gj = () => JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8'));
  const prev = process.env.HARNESS_CONFIG;
  process.env.HARNESS_CONFIG = join(cfgDir, 'nope.json');
  try {
    run(dir, 'pass');
    assert.equal(gj().configHash, 'defaults');
  } finally { process.env.HARNESS_CONFIG = prev; }
  run(dir, 'pass');
  assert.match(gj().configHash, /^[0-9a-f]{64}$/);
  assert.equal(gj().configHash, configHash(dir));
});

// ---------- single-package repos ----------
function singleRepo(files) {
  const dir = join(mkdtempSync(join(tmpdir(), 'gate1-')), 'single');
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'trunk');
  sh(dir, 'config', 'user.email', 't@t'); sh(dir, 'config', 'user.name', 't');
  const w = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
  for (const [p, c] of Object.entries(files)) w(p, c);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'init');
  return { dir, w };
}

test('single-package npm repo: the root package is the only workspace and covers src/', () => {
  const { dir } = singleRepo({ 'package.json': JSON.stringify({ name: 'solo', scripts: { lint: 'x', test: 'x' } }), 'package-lock.json': '{}' });
  const p = plan(dir, ['src/x.ts'], {});
  assert.deepEqual(p.classification.uncovered, []);
  assert.deepEqual(p.classification.workspaces, ['solo']);
  assert.deepEqual(p.checks.map((c) => c.cmd), [['npm', 'run', 'lint'], ['npm', 'run', 'test']]); // typecheck has no script
  assert.equal(p.checks[0].cwd, dir);
  // root config files run the same tasks
  assert.equal(plan(dir, ['package.json'], {}).checks.length, 2);
  // other categories still win: manual/extra paths and noCheck
  assert.deepEqual(plan(dir, ['docs/a.html', 'logo.png'], {}).checks, []);
  assert.equal(plan(dir, ['deploy/a.yml'], {}).checks[0].name, 'deploy: manual review');
});

test('single-package repo without package.json: no JS checks, uncovered message says how to fix', () => {
  const { dir } = singleRepo({ 'main.py': 'print(1)' });
  const p = plan(dir, ['src/x.py'], {});
  assert.deepEqual(p.classification.uncovered, ['src/x.py']);
  assert.equal(p.checks[0].uncovered, true);
  assert.match(p.checks[0].note, /gate\.extraChecks/);
  // an extraCheck makes it green-able
  withConfig({ gate: { extraChecks: [{ name: 'pytest', paths: ['**/*.py'], cmd: ['pytest'] }] } }, () => {
    assert.deepEqual(plan(dir, ['src/x.py'], {}).checks.map((c) => c.name), ['pytest']);
  });
  // packageManager none with a package.json keeps meaning "no JS checks"
  const { dir: d2 } = singleRepo({ 'package.json': '{"name":"s","scripts":{"test":"x"}}' });
  withConfig({ gate: { packageManager: 'none' } }, () => {
    assert.equal(plan(d2, ['src/x.ts'], {}).checks[0].uncovered, true);
  });
});

// ---------- base precedence ----------
test('base: the configured integrationBranch wins over roadmap.json branch (fallback only)', () => {
  const { dir, w } = repo();
  sh(dir, 'branch', 'rm-branch');
  w('docs/early.md', '1'); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'early');
  sh(dir, 'branch', '-f', 'rm-branch');
  w('.claude/tasks/roadmap.json', '{"branch":"rm-branch"}');
  w('apps/web/src/a.ts', '1'); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'code');
  const root = repoRoot(dir);
  const init = sh(dir, 'rev-parse', 'development').stdout.trim();
  assert.equal(run(dir, 'pass').status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).base, init); // development, not rm-branch
  sh(dir, 'branch', '-D', 'development');
  run(dir, 'pass');
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).base, sh(dir, 'rev-parse', 'rm-branch').stdout.trim());
  assert.ok(root);
});

// ---------- Markdown snapshot of the roadmap ----------
test('TASKS.md change -> tasks.mjs validate check, outside the fingerprint; hand edits turn the gate red', () => {
  const { dir, w } = repo();
  const road = { version: 1, name: 'R', statuses: ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'CHANGES_REQUESTED', 'VERIFIED', 'CONFIGURED', 'BLOCKED', 'FAILED', 'NOT_APPLICABLE'],
    markdown: { path: 'TASKS.md', scope: 'open' }, tasks: [{ id: 'T-1', phase: 1, title: 'x', agent: 'a', model: 'm', deps: [], owns: ['a/**'], status: 'TODO' }] };
  w('.claude/tasks/roadmap.json', JSON.stringify(road));
  const TASKS = join(dirname(GATE), 'tasks.mjs');
  assert.equal(spawnSync(NODE, [TASKS, 'render', '--out', 'TASKS.md'], { cwd: dir }).status, 0);
  const p = plan(dir, ['TASKS.md'], {});
  assert.equal(p.classification.docsOnly, false);
  assert.equal(p.checks.length, 1);
  assert.ok(p.checks[0].cmd[1].endsWith('tasks.mjs') && p.checks[0].cmd[2] === 'validate');
  const root = repoRoot(dir);
  assert.equal(fingerprint(root, ['apps/web/a.ts', 'TASKS.md']), fingerprint(root, ['apps/web/a.ts']));
  assert.equal(stop(dir).status, 0); // only tracker files changed -> Stop is not held
  assert.equal(run(dir, '').status, 0); // fresh snapshot: validate is green
  writeFileSync(join(dir, 'TASKS.md'), readFileSync(join(dir, 'TASKS.md'), 'utf8') + 'hand edit\n');
  const r = run(dir, '');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL\s+tasks\.mjs validate/);
});

// ---------- override marker, unsafe markdown.path, single package without scripts ----------
test('gate.json carries configOverride:true only when HARNESS_CONFIG was honoured', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const gj = () => JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8'));
  run(dir, 'pass');
  assert.equal(gj().configOverride, true); // the test environment sets HARNESS_CONFIG + ALLOW
  const env = { ...process.env, GATE_FAKE_RUNNER: 'pass' };
  delete env.HARNESS_CONFIG; delete env.HARNESS_ALLOW_CONFIG_OVERRIDE;
  spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(gj().configOverride, undefined);
});

test('an unsafe markdown.path is not a tracker file: the file is classified normally', () => {
  const { dir, w } = repo();
  const road = (p) => JSON.stringify({ markdown: { path: p } });
  for (const bad of ['../x.md', 'src/notes.txt', '.claude/NOTES.md', 'scripts/harness/N.md']) {
    w('.claude/tasks/roadmap.json', road(bad));
    const f = bad.startsWith('..') ? 'x.md' : bad;
    const p = plan(dir, [f], {});
    assert.ok(!p.checks.some((c) => /tasks\.mjs validate/.test(c.name)) || bad === '.claude/NOTES.md' || bad === 'scripts/harness/N.md', bad);
  }
  // a code file named as markdown.path stays a code file
  w('.claude/tasks/roadmap.json', road('src/notes.txt'));
  assert.equal(plan(dir, ['src/notes.txt'], {}).checks[0].uncovered, true);
  // a symlinked TASKS.md is not a tracker file either
  w('.claude/tasks/roadmap.json', road('TASKS.md'));
  writeFileSync(join(dir, 'real.md'), 'x');
  symlinkSync('real.md', join(dir, 'TASKS.md')); // not `ln -s`: Git Bash copies the file instead of linking it
  assert.equal(plan(dir, ['TASKS.md'], {}).classification.docsOnly, true);
});

test('single-package root without any workspaceTasks script -> red check, not zero checks', () => {
  const { dir } = singleRepo({ 'package.json': '{"name":"solo","scripts":{"start":"x"}}', 'package-lock.json': '{}' });
  const p = plan(dir, ['src/x.ts'], {});
  assert.equal(p.checks.length, 1);
  assert.equal(p.checks[0].name, 'no checks for root package (add scripts or gate.extraChecks)');
  assert.equal(p.checks[0].ok, false);
});

// ---------- T-005: a git failure or a missing base must never look like "no changes" ----------
/** A repo with no commits, branch main, no upstream. */
function bare(initArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-bare-'));
  assert.equal(sh(dir, 'init', '-q', '-b', 'main', ...initArgs).status, 0);
  sh(dir, 'config', 'user.email', 't@t');
  sh(dir, 'config', 'user.name', 't');
  const w = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
  const commit = (m) => { sh(dir, 'add', '-A', '--', ':!.claude/state'); assert.equal(sh(dir, 'commit', '-qm', m).status, 0); };
  return { dir, w, commit };
}

for (const fmt of ['sha1', 'sha256']) {
  test(`base: a single commit -> the whole committed content is checked (${fmt})`, () => {
    const { dir, w, commit } = bare([`--object-format=${fmt}`]);
    w('src/committed.ts', '1');
    commit('init');
    assert.deepEqual(changedFilesOf(dir), ['src/committed.ts']);
    assert.equal(stop(dir).status, 2);
  });
}

test('base: no commits yet -> staged and untracked files are both checked', () => {
  const { dir, w } = bare();
  w('src/staged.ts', '1');
  sh(dir, 'add', 'src/staged.ts');
  w('src/untracked.ts', '1');
  assert.deepEqual(changedFilesOf(dir), ['src/staged.ts', 'src/untracked.ts']);
});

test('base: a green run before the first commit does not hide that commit', () => {
  const { dir, w, commit } = bare();
  w('tools/a.mjs', '1;');
  spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GATE_FAKE_RUNNER: '' } });
  const state = JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8'));
  assert.equal(state.ok, true);
  assert.equal(state.head, undefined);
  commit('init');
  assert.deepEqual(changedFilesOf(dir), ['tools/a.mjs']);
  // a "HEAD" left over in gate.json by older versions is not a base either
  writeFileSync(join(dir, '.claude/state/gate.json'), JSON.stringify({ ...state, head: 'HEAD' }));
  assert.deepEqual(changedFilesOf(dir), ['tools/a.mjs']);
});

test('base: an upstream with unrelated history -> the whole content, not "no changes"', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('init');
  sh(dir, 'switch', '-q', '--orphan', 'other');
  w('src/other.ts', '1');
  commit('unrelated');
  sh(dir, 'switch', '-q', 'main');
  assert.equal(sh(dir, 'branch', '-q', '--set-upstream-to=other').status, 0);
  assert.deepEqual(changedFilesOf(dir), ['src/a.ts']);
});

test('base: an unknown --base is an error, not a green run', () => {
  const { dir, w } = repo();
  w('apps/web/src/a.ts', '1');
  const r = run(dir, 'pass', ['--base', 'no-such-ref']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no-such-ref/);
  assert.doesNotMatch(r.stdout, /GREEN/);
});

test('spawnable: package managers go through cmd.exe on Windows only', () => {
  assert.deepEqual(spawnable(['pnpm', 'run', 'test'], 'linux'), ['pnpm', ['run', 'test'], {}]);
  assert.deepEqual(spawnable(['node', '--test', 'a b.mjs'], 'win32'), ['node', ['--test', 'a b.mjs'], {}]);
  const [file, args, o] = spawnable(['pnpm', 'exec', 'turbo', 'run', 'test', '--filter=...@dozor/core'], 'win32');
  assert.match(file, /cmd(\.exe)?$/i);
  assert.deepEqual(args, ['/d', '/s', '/c', '"pnpm exec turbo run test --filter=...@dozor/core"']);
  assert.equal(o.windowsVerbatimArguments, true);
});

test('spawnable: nothing cmd.exe could interpret gets through', () => {
  for (const a of ['a&calc', 'a|b', '%PATH%', 'a^b', 'a"b', 'a b', '>x', '<x', '(a)', 'a\nb', '!x!', ';', ''])
    assert.throws(() => spawnable(['pnpm', 'run', a], 'win32'), /not safe/, JSON.stringify(a));
});

test('gate: the package manager really starts (a green script is green, a red one is red)', () => {
  const { dir, w } = repo();
  for (const f of ['turbo.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) rmSync(join(dir, f));
  w('package-lock.json', '{}');
  w('package.json', '{"name":"root","workspaces":["apps/*","packages/*"]}');
  const gate = (code) => {
    // double quotes: npm runs scripts through sh on Linux, where an unquoted ( is a syntax error; cmd.exe accepts both
    w('apps/web/package.json', JSON.stringify({ name: '@x/web', scripts: { test: 'node -e "process.exit(' + code + ')"' } }));
    return spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GATE_FAKE_RUNNER: '' } }).stdout;
  };
  assert.match(gate(0), /OK +npm run test \(@x\/web\)/);
  assert.match(gate(1), /FAIL +npm run test \(@x\/web\)/);
});

test('gate: a package manager planted in the workspace does not replace the real one', { skip: process.platform !== 'win32' }, () => {
  const { dir, w } = repo();
  for (const f of ['turbo.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) rmSync(join(dir, f));
  w('package-lock.json', '{}');
  w('package.json', '{"name":"root","workspaces":["apps/*","packages/*"]}');
  w('apps/web/package.json', JSON.stringify({ name: '@x/web', scripts: { test: 'node -e process.exit(1)' } }));
  w('apps/web/npm.cmd', '@exit /b 0\r\n');
  const env = { ...process.env, GATE_FAKE_RUNNER: '' };
  for (const k of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(k)) delete env[k];
  const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env });
  assert.match(r.stdout, /FAIL +npm run test \(@x\/web\)/);
});

// A git that fails for one subcommand only: -c style configuration through the environment, no changes to the repository.
const brokenDiff = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.orderFile', GIT_CONFIG_VALUE_0: '/no/such/order/file' };

test('stop-hook: a git failure blocks within the budget, then escalates', () => {
  const { dir, w } = repo();
  w('apps/web/package.json', '{"name":"@x/web","x":1}'); // tracked: git reads diff.orderFile only when there is something to print
  const go = () => spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ cwd: dir, session_id: 'gf' }), env: { ...process.env, ...brokenDiff } });
  const first = go();
  assert.equal(first.status, 2);
  assert.match(first.stderr, /could not read the changes: git diff failed/);
  assert.equal(go().status, 2);
  const third = go();
  assert.equal(third.status, 0);
  assert.match(third.stdout, /systemMessage.*retry budget/);
});

test('run: a failing git diff is an error, never GREEN', () => {
  const { dir, w } = repo();
  w('apps/web/package.json', '{"name":"@x/web","x":1}'); // tracked: git reads diff.orderFile only when there is something to print
  const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GATE_FAKE_RUNNER: 'pass', ...brokenDiff } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /git diff failed/);
  assert.doesNotMatch(r.stdout, /GREEN/);
});

test('base: no common history with the integration branch -> the whole content, also when upstream equals HEAD', () => {
  const { dir, w, commit } = bare();
  w('src/old.ts', '1');
  commit('init');
  sh(dir, 'branch', 'development');
  sh(dir, 'switch', '-q', '--orphan', 'feature');
  w('src/a.ts', '1');
  commit('feature');
  sh(dir, 'branch', 'pushed');
  assert.equal(sh(dir, 'branch', '-q', '--set-upstream-to=pushed').status, 0);
  sh(dir, 'branch', '-D', 'main');
  assert.deepEqual(changedFilesOf(dir), ['src/a.ts']);
});

test('base: a shallow clone without a common ancestor -> the whole content', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  sh(dir, 'branch', 'development');
  sh(dir, 'switch', '-q', '-c', 'feature');
  w('src/b.ts', '1');
  commit('two');
  sh(dir, 'switch', '-q', 'development');
  w('src/c.ts', '1');
  commit('three');
  const clone = join(mkdtempSync(join(tmpdir(), 'gate-shallow-')), 'c');
  const url = 'file://' + (process.platform === 'win32' ? '/' : '') + dir.replace(/\\/g, '/');
  assert.equal(sh(tmpdir(), 'clone', '-q', '--depth', '1', '--no-single-branch', '-b', 'feature', url, clone).status, 0);
  assert.deepEqual(changedFilesOf(clone), ['src/a.ts', 'src/b.ts']);
});

test('base: on the base itself an upstream equal to HEAD does not hide the last commit', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  w('src/b.ts', '1');
  commit('two');
  sh(dir, 'branch', 'pushed');
  assert.equal(sh(dir, 'branch', '-q', '--set-upstream-to=pushed').status, 0);
  assert.deepEqual(changedFilesOf(dir), ['src/b.ts']);
});

test('base: unrelated history with several commits -> the first commit is checked too', () => {
  const { dir, w, commit } = bare();
  w('src/old.ts', '1');
  commit('init');
  sh(dir, 'branch', 'development');
  sh(dir, 'switch', '-q', '--orphan', 'feature');
  w('src/first.ts', '1');
  commit('first');
  w('src/second.ts', '1');
  commit('second');
  sh(dir, 'branch', 'pushed');
  assert.equal(sh(dir, 'branch', '-q', '--set-upstream-to=pushed').status, 0);
  sh(dir, 'branch', '-D', 'main');
  assert.deepEqual(changedFilesOf(dir), ['src/first.ts', 'src/second.ts']);
});

// A git that fails for one subcommand: a broken graft makes "merge-base" exit 128 while the other commands work.
test('base: a failing merge-base is an error in run and a block in the Stop hook', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  sh(dir, 'branch', 'development');
  sh(dir, 'switch', '-q', '-c', 'feature');
  w('src/b.ts', '1');
  commit('two');
  w('src/c.ts', '1');
  commit('three');
  // the parent of HEAD disappears: the tips still resolve, the history walk fails
  const parent = sh(dir, 'rev-parse', 'HEAD~1').stdout.trim();
  rmSync(join(dir, '.git', 'objects', parent.slice(0, 2), parent.slice(2)), { force: true });
  assert.ok(sh(dir, 'merge-base', 'HEAD', 'development').status > 1); // 128 or 255, depending on the git version
  const r = run(dir, 'pass');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /git merge-base failed/);
  assert.doesNotMatch(r.stdout, /GREEN/);
  const s = stop(dir, 'mb');
  assert.equal(s.status, 2);
  assert.match(s.stderr, /git merge-base failed/);
});

// ---------- T-007: findings I5, I6, I7, M1, N2 of the T-004/T-005 reviews, closed stdin, disk space ----------

test('I5: a rename out of a workspace into docs/ lists the source path too', () => {
  const { dir } = repo('ren', { 'apps/api/src/a.ts': 'export const a = 1;\n'.repeat(20) });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  sh(dir, 'mv', 'apps/api/src/a.ts', 'docs/a.ts');
  sh(dir, 'commit', '-qm', 'move');
  const files = changedFilesOf(dir);
  assert.ok(files.includes('apps/api/src/a.ts'), files.join(','));
  assert.ok(plan(dir, files).checks.some((c) => /turbo/.test(c.name)));
});

test('I6: a changed workspace without any check script is a red check, the fake pass does not green it', () => {
  const { dir, w } = repo('noscripts', { 'apps/nos/package.json': '{"name":"@x/nos"}', 'apps/nos/a.ts': '1' });
  w('apps/nos/a.ts', '2');
  const checks = plan(dir, changedFilesOf(dir)).checks;
  assert.ok(checks.some((c) => c.name === 'no checks for @x/nos' && c.uncovered && c.ok === false), JSON.stringify(checks));
  const r = run(dir, 'pass');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /no checks for @x\/nos/);
});

test('I6: root config changed and no workspace has a check script -> red', () => {
  const { dir, w } = repo('noscripts-root', {
    'apps/api/package.json': '{"name":"@x/api"}', 'apps/web/package.json': '{"name":"@x/web"}', 'packages/shared/package.json': '{"name":"@x/shared"}',
  });
  w('turbo.json', '{"x":1}');
  assert.ok(plan(dir, changedFilesOf(dir)).checks.some((c) => c.uncovered && /root config/.test(c.name)));
});

test('I6: a harness change with no harness tests on disk -> red', () => {
  const { dir, w } = repo('noharnesstests');
  w('scripts/harness/x.mjs', 'export {};');
  const checks = plan(dir, changedFilesOf(dir)).checks;
  assert.ok(checks.some((c) => c.name === 'no harness tests' && c.ok === false), JSON.stringify(checks));
});

test('I7: gate.mjs started through a junction/symlink runs (usage, exit 1), not a silent exit 0', () => {
  const real = dirname(GATE);
  const link = join(mkdtempSync(join(tmpdir(), 'gate-link-')), 'h');
  symlinkSync(real, link, 'junction');
  try {
    const r = spawnSync(NODE, [join(link, 'gate.mjs')], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /usage/);
    assert.equal(isEntry(join(link, 'gate.mjs'), pathToFileURL(GATE).href), true);
    assert.equal(isEntry(join(real, 'tasks.mjs'), pathToFileURL(GATE).href), false);
    assert.equal(isEntry(undefined), false);
  } finally {
    rmSync(link, { force: true }); // removes the link only, not the harness it points to
  }
});

test('I6: npm workspaces without turbo: a changed workspace deeper than the walk limit is still checked', () => {
  withConfig({ gate: { packageManager: 'npm' } }, () => {
    const deep = 'packages/a/b/c/d/e/f';
    const { dir, w } = repo('deep', {
      'package.json': '{"name":"root","workspaces":["packages/**"]}',
      [`${deep}/package.json`]: '{"name":"@x/deep","scripts":{"test":"t"}}', [`${deep}/src/x.ts`]: '1',
    });
    rmSync(join(dir, 'turbo.json')); // without turbo the gate walks the workspaces itself
    sh(dir, 'commit', '-qam', 'no turbo');
    w(`${deep}/src/x.ts`, '2');
    const checks = plan(dir, changedFilesOf(dir)).checks;
    assert.ok(checks.some((c) => c.name === 'npm run test (@x/deep)'), JSON.stringify(checks.map((c) => c.name)));
  });
});

test('N2: a git failure other than "not a repository" is a git failure, not a silent release', (t) => {
  const { dir, w } = repo('dubious');
  w('apps/api/a.ts', '1');
  // git's own switch for "the repository belongs to another user" (safe.directory refusal)
  const env = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', env });
  if (probe.status === 0) { t.skip('safe.directory=* on this machine: nothing to provoke'); return; }
  assert.match(probe.stderr, /dubious ownership/);
  const r = spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', env, input: JSON.stringify({ cwd: dir, session_id: 'n2b' }) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /internal stop-hook error/);
  assert.match(JSON.parse(r.stdout).systemMessage, /dubious ownership/);
  const g = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env: { ...env, GATE_FAKE_RUNNER: 'pass' } });
  assert.equal(g.status, 1);
  assert.doesNotMatch(g.stdout, /GREEN/);
});

test('GATE_MIN_FREE_MB: unset -> 2048, 0 or empty -> off, a typo keeps the default', () => {
  const m = (v) => minFreeMb(v === undefined ? {} : { GATE_MIN_FREE_MB: v });
  assert.equal(m(undefined), 2048);
  assert.equal(m('0'), 0);
  assert.equal(m(''), 0);
  assert.equal(m('500'), 500);
  assert.equal(m('abc'), 2048);
  assert.equal(m('-5'), 2048);
});

test('R1: a git.exe planted in the checkout does not replace the real git', { skip: process.platform !== 'win32' }, () => {
  const { dir, w } = repo('planted-git');
  w('apps/api/a.ts', '1');
  copyFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), join(dir, 'git.exe'));
  writeFileSync(join(dir, '.git', 'info', 'exclude'), 'git.exe\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(k)));
  env.GATE_FAKE_RUNNER = 'pass';
  const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /GREEN/);
});

test('M1: run arguments: an empty or missing --base, a repeated one or an unknown argument is an error', () => {
  assert.deepEqual(parseRunArgs([]), { skipNative: false });
  assert.deepEqual(parseRunArgs(['--base', 'main', '--skip-native']), { skipNative: true, base: 'main' });
  assert.deepEqual(parseRunArgs(['--base=dev']), { skipNative: false, base: 'dev' });
  for (const bad of [['--base'], ['--base', ''], ['--base='], ['--base', '--skip-native'], ['--base', 'a', '--base', 'b'], ['--bsae', 'x']]) {
    assert.throws(() => parseRunArgs(bad), /--base|unknown argument/, JSON.stringify(bad));
  }
  const { dir, w } = repo('m1');
  w('apps/api/a.ts', '1');
  const r = run(dir, 'pass', ['--base']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--base needs a ref/);
});

test('N2: git that cannot start releases the Stop hook visibly (systemMessage), not silently', () => {
  const { dir, w } = repo('nogit');
  w('apps/api/a.ts', '1');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k)));
  env.PATH = join(dir, 'no-such-bin');
  const r = spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', env, input: JSON.stringify({ cwd: dir, session_id: 'n2' }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).systemMessage, /git is not available/);
});

test('checks run with a closed stdin and CI=1: a question nobody answers cannot hang or be answered', () => {
  const probe = "const fs=require('fs');let s='';try{s=fs.readFileSync(0,'utf8')}catch{};process.exit(process.env.CI==='1'&&s===''?0:3)";
  withConfig({ gate: { extraChecks: [{ name: 'probe', paths: ['tools/**'], cmd: [NODE, '-e', probe] }] } }, () => {
    const { dir, w } = repo('stdin');
    w('tools/x.txt', '1');
    const env = { ...process.env };
    delete env.CI;
    delete env.GATE_FAKE_RUNNER;
    const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env, input: 'y\n' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});

/** Wait up to 10 s until a process no longer exists. */
async function gone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test('disk space during a check: the watcher kills the running process tree and reports why (T-176)', async () => {
  // a child that would run for a minute, with a grandchild of its own that writes its pid
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gate-tree-')), 'grandchild.pid');
  const grand = `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`;
  const child = spawn(NODE, ['-e', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grand)}],{stdio:'ignore'});setTimeout(()=>{},60000)`], { stdio: 'ignore', detached: process.platform !== 'win32' });
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const grandPid = Number(readFileSync(pidFile, 'utf8'));
  let calls = 0;
  const statfs = () => (++calls < 3 ? { bavail: 1e6, bsize: 1024 * 1024 } : { bavail: 1, bsize: 1024 * 1024 });
  let why = null;
  const t0 = Date.now();
  const stop = watchDisk(child, ['x'], (w) => { why = w; }, { minMb: 100, statfs, intervalMs: 50 });
  const code = await new Promise((resolve) => child.once('close', (c, s) => resolve(c ?? s)));
  stop();
  assert.ok(Date.now() - t0 < 20000, 'killed long before its minute was over');
  assert.notEqual(code, 0);
  assert.match(why, /^stopped: 1 MB free/);
  assert.equal(await gone(grandPid), true, 'the grandchild is killed with the tree, not only the direct child');
  // limit off: nothing is watched
  const off = watchDisk(child, ['x'], () => assert.fail('must not fire'), { minMb: 0, statfs: () => ({ bavail: 0, bsize: 1 }), intervalMs: 10 });
  off();
});

test('disk paths: the repository, the temp directory and GATE_DISK_PATHS; the first low one is named', () => {
  // drive letters only on Windows: on Linux the list delimiter is ':' and would split 'D:/docker'
  const [docker, other] = process.platform === 'win32' ? ['D:/docker', 'E:/x'] : ['/mnt/docker', '/mnt/x'];
  const p = diskPaths('/repo', { GATE_DISK_PATHS: [docker, ' ', other].join(delimiter) });
  assert.equal(p[0], '/repo');
  assert.ok(p.includes(tmpdir()));
  assert.ok(p.includes(docker) && p.includes(other));
  assert.equal(p.filter((x) => x === '').length, 0);
  const statfs = (path) => (path === docker ? { bavail: 10, bsize: 1024 * 1024 } : { bavail: 1e6, bsize: 1024 * 1024 });
  assert.match(diskTooLowAny(['/repo', docker], 100, statfs), new RegExp('10 MB free on the disk of ' + docker));
  assert.equal(diskTooLowAny(['/repo'], 100, statfs), null);
});

test('disk space: below the limit the checks do not run and the gate is red', () => {
  assert.equal(diskTooLow('x', 2, () => ({ bavail: 1, bsize: 1024 * 1024 })).startsWith('not run: 1 MB free'), true);
  assert.equal(diskTooLow('x', 1, () => ({ bavail: 4, bsize: 1024 * 1024 })), null);
  assert.equal(diskTooLow('x', 0, () => ({ bavail: 0, bsize: 1 })), null);
  assert.equal(diskTooLow('x', 5, () => { throw new Error('no statfs'); }), null);
  const { dir, w } = repo('disk');
  w('tool.mjs', 'export {};');
  const env = { ...process.env, GATE_MIN_FREE_MB: String(1e12) };
  delete env.GATE_FAKE_RUNNER;
  const r = spawnSync(NODE, [GATE, 'run'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /below the limit/);
});

// ---------- T-176: N3-N8 of the T-005 review ----------

test('N3: no integration branch, main or master and no other reference point -> the whole content, not HEAD~1', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  w('src/b.ts', '1');
  commit('two');
  assert.equal(sh(dir, 'branch', '-m', 'main', 'feature').status, 0);
  assert.deepEqual(changedFilesOf(dir), ['src/a.ts', 'src/b.ts']);
  assert.match(resolveBase(repoRoot(dir)).warning, /base not determined \(no integration branch, main or master\)/);
  // on the base itself HEAD~1 stays
  sh(dir, 'branch', 'main');
  assert.equal(resolveBase(repoRoot(dir)).base, 'HEAD~1');
});

test('N4: an unrelated integration branch is not cancelled by a lower candidate equal to HEAD', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  w('src/b.ts', '1');
  commit('two');
  sh(dir, 'branch', 'master');
  assert.equal(sh(dir, 'switch', '-q', '--orphan', 'development').status, 0);
  w('src/dev.ts', '1');
  commit('dev');
  assert.equal(sh(dir, 'switch', '-q', 'main').status, 0);
  assert.deepEqual(changedFilesOf(dir), ['src/a.ts', 'src/b.ts']);
  assert.match(resolveBase(repoRoot(dir)).warning, /no common history/);
});

test('N5: a rev-parse that dies (128) is a git failure, not an unknown base', () => {
  const { dir, w } = repo('n5');
  w('apps/api/a.ts', '1');
  assert.equal(sh(dir, 'rev-parse', '--verify', '--quiet', 'HEAD@{999}^{commit}').status, 128); // HEAD itself resolves
  const r = run(dir, 'pass', ['--base', 'HEAD@{999}']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /git rev-parse failed/);
  assert.doesNotMatch(r.stderr, /unknown base/);
});

test('a broken ref store is a git failure in run and a block in the Stop hook, not "no base"', () => {
  const { dir, w } = repo('packed');
  w('apps/api/a.ts', '1');
  assert.equal(sh(dir, 'pack-refs', '--all').status, 0);
  const packed = join(dir, '.git', 'packed-refs');
  writeFileSync(packed, readFileSync(packed, 'utf8') + 'garbage line\n');
  assert.equal(sh(dir, 'rev-parse', '--verify', '--quiet', 'development^{commit}').status, 128);
  const r = run(dir, 'pass');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /packed-refs/);
  assert.doesNotMatch(r.stdout, /GREEN/);
  const s = stop(dir, 'n5');
  assert.equal(s.status, 2);
  assert.match(s.stderr, /could not read the changes: .*packed-refs/);
});

// N6 itself (a failing ^{tree} rev-parse is a git failure) cannot be provoked apart from N5; this covers the tree path.
test('a tree id as --base is diffed against HEAD', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  const tree = sh(dir, 'rev-parse', 'HEAD^{tree}').stdout.trim();
  w('src/b.ts', '1');
  commit('two');
  assert.deepEqual(changedFiles(repoRoot(dir), tree), ['src/b.ts']);
});

test('N7: on a git failure a subagent in the main checkout is released visibly; the main session is blocked', () => {
  const { dir, w } = repo('n7');
  w('apps/web/package.json', '{"name":"@x/web","x":1}'); // tracked: git reads diff.orderFile only when there is something to print
  const env = { ...process.env, ...brokenDiff, CLAUDE_PROJECT_DIR: dir };
  const go = (extra) => spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', env, input: JSON.stringify({ cwd: dir, session_id: 'n7', ...extra }) });
  const sub = go({ agent_id: 'sub-1', agent_type: 'implementer' });
  assert.equal(sub.status, 0, sub.stderr);
  assert.match(JSON.parse(sub.stdout).systemMessage, /could not read the changes: git diff failed/);
  assert.equal(go({}).status, 2);
});

test('N8: each distinct git failure has its own retry budget', () => {
  const { dir, w } = repo('n8');
  w('apps/web/package.json', '{"name":"@x/web","x":1}');
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  const go = (file) => spawnSync(NODE, [GATE, 'stop-hook'], { cwd: dir, encoding: 'utf8', env: { ...env, ...brokenDiff, GIT_CONFIG_VALUE_0: file }, input: JSON.stringify({ cwd: dir, session_id: 'n8' }) });
  assert.equal(go('/no/such/a').status, 2);
  assert.equal(go('/no/such/a').status, 2);
  const third = go('/no/such/a');
  assert.equal(third.status, 0);
  assert.match(third.stdout, /retry budget/);
  const other = go('/no/such/b');
  assert.equal(other.status, 2);
  assert.match(other.stderr, /no\/such\/b/);
});

test('a detached HEAD without main/master/integration branch -> the whole content, no git failure', () => {
  const { dir, w, commit } = bare();
  w('src/a.ts', '1');
  commit('one');
  w('src/b.ts', '1');
  commit('two');
  assert.equal(sh(dir, 'checkout', '-q', '--detach').status, 0);
  assert.equal(sh(dir, 'branch', '-D', 'main').status, 0);
  assert.deepEqual(changedFilesOf(dir), ['src/a.ts', 'src/b.ts']);
});

test('GATE_DISK_POLL_MS: default 2000, at least 100, a typo or a negative value is the default', () => {
  assert.equal(diskPollMs({}), 2000);
  assert.equal(diskPollMs({ GATE_DISK_POLL_MS: '500' }), 500);
  assert.equal(diskPollMs({ GATE_DISK_POLL_MS: '5' }), 100);
  assert.equal(diskPollMs({ GATE_DISK_POLL_MS: '-5' }), 2000);
  assert.equal(diskPollMs({ GATE_DISK_POLL_MS: 'x' }), 2000);
});

test('isEntry: a start path that cannot be resolved prints a note, not a silent no-op', () => {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = (c) => { out += c; return true; };
  try { assert.equal(isEntry(join(tmpdir(), 'no-such-dir-gate', 'gate.mjs')), false); } finally { process.stderr.write = orig; }
  assert.match(out, /cannot compare the start path/);
});

test('git messages are parsed in English whatever the locale (LC_ALL=C for git)', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'gate-locale-'));
  const env = { ...process.env, LANGUAGE: 'de', LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' };
  const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: outside, encoding: 'utf8', env });
  if (/not a git repository/.test(probe.stderr)) { t.skip('git has no German translation here: nothing to provoke'); return; }
  const r = spawnSync(NODE, [GATE, 'stop-hook'], { cwd: outside, encoding: 'utf8', env, input: JSON.stringify({ cwd: outside, session_id: 'loc' }) });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'outside a repository the Stop hook releases silently, not as "git is not available"');
});

// A driver that runs runGate in its own process and then interrupts it (process.emit behaves the same on every platform).
function driver(dir, action) {
  const f = join(mkdtempSync(join(tmpdir(), 'gate-drv-')), 'drv.mjs');
  writeFileSync(f, `import { runGate } from ${JSON.stringify(pathToFileURL(GATE).href)};
setTimeout(() => { ${action} }, 1500);
const { result } = await runGate(process.cwd(), {});
process.stdout.write(JSON.stringify(result));`);
  const env = { ...process.env };
  delete env.GATE_FAKE_RUNNER;
  return spawnSync(NODE, [f], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
}

test('a signal stops the running check and the gate: later checks are not started, the result is red and says why', () => {
  const { dir, w } = repo('sig');
  w('apps/mobile/a.txt', '1');
  const slow = [NODE, '-e', 'setTimeout(()=>{},20000)'];
  withConfig({ gate: { extraChecks: [{ name: 'slow one', paths: ['apps/mobile/**'], cmd: slow }, { name: 'slow two', paths: ['apps/mobile/**'], cmd: slow }] } }, () => {
    const t0 = Date.now();
    const r = driver(dir, "process.emit('SIGTERM', 'SIGTERM');");
    assert.ok(Date.now() - t0 < 15000, 'the gate did not wait for its checks');
    const result = JSON.parse(r.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.interrupted, 'SIGTERM');
    const [one, two] = result.checks;
    assert.equal(one.note, 'interrupted (SIGTERM)');
    assert.equal(two.note, 'not run: interrupted (SIGTERM)');
    assert.equal(JSON.parse(readFileSync(join(dir, '.claude/state/gate.json'), 'utf8')).ok, false);
  });
});

test('the gate exiting while a check runs takes the check with it', async () => {
  const { dir, w } = repo('exit');
  w('apps/mobile/a.txt', '1');
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gate-exit-')), 'check.pid');
  const check = [NODE, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},30000)`];
  const prev = process.env.HARNESS_CONFIG;
  useConfig({ gate: { extraChecks: [{ name: 'long', paths: ['apps/mobile/**'], cmd: check }] } });
  try {
    const r = driver(dir, 'process.exit(5);');
    assert.equal(r.status, 5);
    assert.equal(await gone(Number(readFileSync(pidFile, 'utf8'))), true);
  } finally { process.env.HARNESS_CONFIG = prev; }
});
