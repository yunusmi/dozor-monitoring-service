#!/usr/bin/env node
// Technical quality gate: a task is not "done" until the changed code has passed its checks.
//   node scripts/harness/gate.mjs run [--base <ref>] [--skip-native]
//   node scripts/harness/gate.mjs stop-hook        (Stop/SubagentStop, JSON on stdin)
//   node scripts/harness/gate.mjs subagent-start   (SubagentStart, JSON on stdin)
// Behaviour is driven by the "gate" and "git" sections of .claude/harness.config.json (see lib/config.mjs).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, statfsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter as pathDelimiter, dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig, configHash, overrideActive, ConfigError } from './lib/config.mjs';
import { matchGlob, markdownPathProblem } from './lib/tasks-core.mjs';

const BUDGET = 2;
const TOTAL_BUDGET = 4;
const DAY_MS = 24 * 3600 * 1000;
const TASKS_CLI = fileURLToPath(new URL('./tasks.mjs', import.meta.url));

// R1: on Windows a program name without a path is looked up in the current directory first, so a planted git.exe
// in the checkout would run. libuv and cmd.exe skip that lookup when this variable is set — set it for the gate itself
// (its own git/node calls run with cwd inside the repository) and, through the inherited env, for every check.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

// git's messages in English whatever the locale: "not a git repository" is recognised from stderr (repoRoot).
// LANGUAGE would win over LC_ALL in gettext, so it is dropped.
const gitEnv = () => { const e = { ...process.env, LC_ALL: 'C' }; delete e.LANGUAGE; return e; };
const git = (root, args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: gitEnv() });

export function repoRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  // git that did not start (or was killed) is a git failure, not "not a repository" (N2).
  if (r.status === null) must(r, 'git rev-parse --show-toplevel');
  // Only "not a git repository" is that; dubious ownership (safe.directory) or a corrupt .git is a git failure.
  if (r.status !== 0 && !/not a git repository/i.test(String(r.stderr || ''))) must(r, 'git rev-parse --show-toplevel');
  if (r.status !== 0) throw new Error('not a git repository: ' + cwd);
  return r.stdout.trim();
}

// Asked from git, not hard-coded: the id depends on the repository's object format (sha1/sha256).
const emptyTree = (root) => must(spawnSync('git', ['hash-object', '-t', 'tree', '--stdin'], { cwd: root, encoding: 'utf8', input: '', env: gitEnv() }), 'git hash-object').trim();
/** Git itself failed: neither "no changes" nor "not a repository". */
export class GitFailure extends Error {}
/** stdout of a git call that has to succeed: a git failure must never look like "no changes". */
function must(r, what) {
  if (r.status !== 0) throw new GitFailure(`${what} failed: ${String(r.stderr || r.error?.message || '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}
// `rev-parse --verify --quiet` exits 1 for a missing ref (also @{upstream} without an upstream and on a detached HEAD);
// anything else but 0 and 1 (128: a broken repository or config, null: git did not start) is a git failure (N5).
const revOk = (root, ref, kind = 'commit') => {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{${kind}}`]);
  if (r.status !== 0 && r.status !== 1) must(r, 'git rev-parse');
  return r.status === 0;
};
/** Merge base of HEAD and ref; '' when the histories are unrelated. Any other exit code is a git failure. */
function mergeBase(root, ref) {
  const r = git(root, ['merge-base', 'HEAD', ref]);
  return r.status === 1 ? '' : must(r, 'git merge-base').trim();
}
// '' when there are no commits yet (a plain `rev-parse HEAD` would print "HEAD").
const headOf = (root) => { const r = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']); return r.status === 1 ? '' : must(r, 'git rev-parse HEAD').trim(); };
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };

/**
 * Comparison base: { base, warning? }. Order: --base; the configured git.integrationBranch (origin/ first); the
 * roadmap.json `branch` (fallback only); then main/master; if we are on the base itself (merge-base == HEAD) —
 * @{upstream}, the last green head from gate.json, else HEAD~1 with a warning. "Could not determine" is not "no changes".
 */
export function resolveBase(root, explicit, cfg = loadConfig(root)) {
  if (explicit) return { base: explicit };
  const head = headOf(root);
  const cands = [];
  const road = readJson(join(root, '.claude', 'tasks', 'roadmap.json'), null);
  const integ = cfg.git.integrationBranch;
  cands.push(`origin/${integ}`, integ);
  if (road && typeof road.branch === 'string' && road.branch) cands.push(road.branch);
  cands.push('origin/main', 'main', 'origin/master', 'master');
  const whole = (why) => ({ base: emptyTree(root), warning: `gate: ${why} — checking the whole content` });
  let onBase = false;
  for (const ref of head ? cands : []) {
    if (!revOk(root, ref)) continue;
    const mb = mergeBase(root, ref);
    if (mb && mb !== head) return { base: mb };
    if (mb) { onBase = true; continue; }
    // The base exists but shares no history with us (also a shallow clone): nothing proves that older commits were
    // checked. Candidates are in priority order: a lower one equal to HEAD (a leftover master) does not cancel this (N4).
    if (!onBase) return whole('no common history with the base');
  }
  // We are on the base itself (or there is none): look for another reference point. An upstream equal to HEAD is not one.
  if (head && hasUpstream(root) && mergeBase(root, '@{upstream}') !== head) return { base: '@{upstream}' };
  const green = greenHead(root);
  if (green) return { base: green };
  // No integration branch, main or master at all (a single-branch clone) and no other reference point: HEAD~1 alone
  // would prove nothing about the older commits (N3). HEAD~1 stays only for "we are on the base itself".
  if (head && !onBase) return whole('base not determined (no integration branch, main or master)');
  if (revOk(root, 'HEAD~1')) return { base: 'HEAD~1', warning: 'gate: base not determined (no integration branch/upstream/green run) — checking only HEAD~1..HEAD' };
  return whole('base not determined, single commit');
}

// No upstream (or a detached HEAD) exits 1 with --quiet on current git but dies with 128 on older ones (2.25): here any
// failure means "no upstream"; a really broken repository fails in headOf/merge-base anyway.
const hasUpstream = (root) => git(root, ['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}']).status === 0;
/** The head of the last green run from gate.json, if it still exists. */
function greenHead(root) {
  const gate = readJson(join(root, '.claude', 'state', 'gate.json'), null);
  return gate && typeof gate.head === 'string' && /^[0-9a-f]{40,64}$/.test(gate.head) && revOk(root, gate.head) ? gate.head : null;
}

// Gate state is not a code change (otherwise gate.json would break the fingerprint).
const isStateFile = (p) => p.startsWith('.claude/state/');

/** Changed paths (relative to the root): commits since base + working tree + untracked. */
export function changedFiles(root, base, cfg) {
  const set = new Set();
  const add = (r, what) => { for (const p of must(r, what).split('\0')) if (p && !isStateFile(p)) set.add(p); };
  // --no-renames: a rename lists both paths, otherwise moving code into docs/ would hide the source path.
  const diff = (...args) => add(git(root, ['diff', '--name-only', '--no-renames', '-z', ...args]), 'git diff');
  if (headOf(root)) {
    const b = resolveBase(root, base, cfg).base;
    if (revOk(root, b)) {
      // Unrelated histories have no merge base: check the whole content rather than nothing.
      if (mergeBase(root, b)) diff(`${b}...HEAD`);
      else diff(emptyTree(root), 'HEAD');
    } else if (revOk(root, b, 'tree')) diff(b, 'HEAD'); // a failing rev-parse is a git failure, not "unknown base" (N6)
    else throw new Error(`unknown base "${b}"`);
    diff('HEAD');
  } else {
    if (base) throw new Error(`unknown base "${base}": the repository has no commits`);
    add(git(root, ['ls-files', '--cached', '-z']), 'git ls-files'); // no commits yet: everything staged is new
  }
  add(git(root, ['ls-files', '--others', '--exclude-standard', '-z']), 'git ls-files');
  return [...set].sort();
}

export function fingerprint(root, files, cfg = loadConfig(root)) {
  const h = createHash('sha256');
  // Docs and noCheck paths do not affect the fingerprint: editing a .md after a green gate must not block Stop again.
  // roadmap.json is tracker state, not code: tasks.mjs commands (claim/set) must not make the gate proof stale.
  for (const f of [...files].filter((x) => !isTrackerFile(root, x) && !isIgnoredPath(root, x, cfg)).sort()) {
    h.update(f + '\0');
    const abs = join(root, f);
    try {
      if (statSync(abs).isFile()) h.update(createHash('sha256').update(readFileSync(abs)).digest('hex'));
      else h.update('<not-a-file>');
    } catch {
      h.update('<deleted>');
    }
    h.update('\n');
  }
  return h.digest('hex');
}

export const isDocPath = (p) => /\.md$/i.test(p) || p.startsWith('.claude/tasks/');
const ROADMAP = '.claude/tasks/roadmap.json';
/** The generated Markdown snapshot of the roadmap (roadmap.json "markdown.path"), repo-relative with forward slashes; or null. */
export function markdownPath(root) {
  const road = readJson(join(root, ROADMAP), null);
  const p = road && road.markdown && typeof road.markdown.path === 'string' ? road.markdown.path : '';
  // Only a valid (safe) path is a tracker file; otherwise the file is classified like any other.
  return p && !markdownPathProblem(root, p) ? posix.normalize(p.replace(/\\/g, '/')) : null;
}
// Tracker state, not code: roadmap.json and its Markdown snapshot are checked by `tasks.mjs validate`, outside the fingerprint.
const isTrackerFile = (root, p) => p === ROADMAP || p === markdownPath(root);
// Harness definitions (agents, skills, rules, commands) are not documentation: they are fingerprinted and
// covered by the harness tests.
const HARNESS_DEFS = (p) => /^\.claude\/(agents|skills|rules|commands)\//.test(p);
const isHarnessPath = (p) => p.startsWith('.claude/hooks/') || p === '.claude/settings.json' || p === '.claude/harness.config.json'
  || p.startsWith('scripts/harness/') || HARNESS_DEFS(p);
const SCRIPT_EXT = /\.(mjs|cjs|js)$/;
const anyGlob = (globs, p) => globs.some((g) => matchGlob(g, p));

// ---------- package manager and workspaces ----------
const stripQuotes = (s) => s.trim().replace(/^['"]|['"]$/g, '');

function workspacePatterns(root) {
  const pats = [];
  try {
    const lines = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8').split(/\r?\n/);
    let inPk = false;
    for (const l of lines) {
      if (/^packages\s*:\s*$/.test(l)) { inPk = true; continue; }
      if (inPk) {
        const m = /^\s*-\s*(.+?)\s*(?:#.*)?$/.exec(l);
        if (m) pats.push(stripQuotes(m[1]));
        else if (l.trim() && !/^\s/.test(l)) inPk = false;
      }
    }
  } catch { /* no pnpm-workspace.yaml */ }
  const pkg = readJson(join(root, 'package.json'), null);
  const ws = pkg && (Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces && pkg.workspaces.packages);
  if (Array.isArray(ws)) for (const w of ws) if (typeof w === 'string') pats.push(w);
  return pats.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''));
}

/** Resolved package manager: 'pnpm' | 'npm' | 'yarn' | 'none'. */
export function detectPackageManager(root, cfg) {
  const want = cfg.gate.packageManager;
  if (want !== 'auto') return want;
  if (existsSync(join(root, 'pnpm-lock.yaml')) || existsSync(join(root, 'pnpm-workspace.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(root, 'package-lock.json'))) return 'npm';
  const pkg = readJson(join(root, 'package.json'), null);
  if (pkg && typeof pkg.packageManager === 'string') {
    const n = pkg.packageManager.split('@')[0];
    if (['pnpm', 'npm', 'yarn'].includes(n)) return n;
  }
  return pkg ? 'npm' : 'none';
}

function wsContext(root, cfg) {
  const pm = detectPackageManager(root, cfg);
  const pats = pm === 'none' ? [] : workspacePatterns(root);
  return {
    pm,
    pos: pats.filter((p) => !p.startsWith('!')),
    neg: pats.filter((p) => p.startsWith('!')).map((p) => p.slice(1)),
    turbo: pm !== 'none' && existsSync(join(root, 'turbo.json')),
    // No workspaces declared, but a root package.json exists: the root package is the single workspace.
    single: pm !== 'none' && !pats.length && existsSync(join(root, 'package.json')),
  };
}

const isWorkspaceDir = (ctx, dir) => anyGlob(ctx.pos, dir) && !anyGlob(ctx.neg, dir);

function workspaceOf(root, file, ctx) {
  if (!ctx.pos.length) return null;
  let dir = posix.dirname(file);
  while (dir && dir !== '.') {
    if (isWorkspaceDir(ctx, dir) && existsSync(join(root, dir, 'package.json'))) {
      const pkg = readJson(join(root, dir, 'package.json'), null);
      if (!pkg) return null;
      return { dir, name: typeof pkg.name === 'string' && pkg.name ? pkg.name : dir };
    }
    dir = posix.dirname(dir);
  }
  return null;
}

/** All workspaces of the repo: [{ dir, name, scripts, deps }]. */
function allWorkspaces(root, ctx) {
  const out = [];
  if (!ctx.pos.length) return out;
  const walk = (rel, depth) => {
    if (depth > 5) return;
    let names;
    try { names = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const dir = rel ? `${rel}/${e.name}` : e.name;
      if (isWorkspaceDir(ctx, dir)) {
        const pkg = readJson(join(root, dir, 'package.json'), null);
        if (pkg) {
          out.push({
            dir, name: typeof pkg.name === 'string' && pkg.name ? pkg.name : dir, scripts: pkg.scripts || {},
            deps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }),
          });
        }
      }
      walk(dir, depth + 1);
    }
  };
  walk('', 0);
  return out;
}

/** A path the gate neither checks nor fingerprints: a doc or a configured noCheck path. */
export function isIgnoredPath(root, p, cfg = loadConfig(root)) {
  if (isTrackerFile(root, p) || isHarnessPath(p)) return false; // tracker files — `tasks.mjs validate`; harness definitions — harness tests
  return isDocPath(p) || anyGlob(cfg.gate.noCheck, p);
}

/**
 * Classification of changes: { docsOnly, rootConfig, workspaces:[names], harness, github:[files], roadmap,
 * extra:[indexes into gate.extraChecks], manual:[indexes into gate.manualChecks], scripts:[files], uncovered:[files] }.
 * uncovered — paths no category covers (fail-safe: they make the gate red).
 */
export function classify(root, files, cfg = loadConfig(root)) {
  const ctx = wsContext(root, cfg);
  const c = { docsOnly: false, rootConfig: false, workspaces: [], workspaceDirs: {}, harness: false, github: [], roadmap: false, extra: [], manual: [], scripts: [], uncovered: [] };
  const ws = new Set(), extra = new Set(), manual = new Set();
  const code = files.filter((f) => !isIgnoredPath(root, f, cfg));
  c.docsOnly = code.length === 0;
  for (const f of code) {
    let covered = false;
    const mark = () => { covered = true; };
    if (isTrackerFile(root, f)) { c.roadmap = true; mark(); }
    if (ctx.pm !== 'none' && anyGlob(cfg.gate.rootConfigFiles, f)) { c.rootConfig = true; mark(); }
    if (isHarnessPath(f)) { c.harness = true; mark(); }
    if (f.startsWith('.github/') && /\.ya?ml$/.test(f)) { c.github.push(f); mark(); }
    cfg.gate.extraChecks.forEach((e, i) => { if (anyGlob(e.paths, f)) { extra.add(i); mark(); } });
    cfg.gate.manualChecks.forEach((e, i) => { if (anyGlob(e.paths, f)) { manual.add(i); mark(); } });
    const w = workspaceOf(root, f, ctx);
    if (w) { ws.add(w.name); c.workspaceDirs[w.name] = w.dir; mark(); }
    // Single-package repo: any other non-noCheck path belongs to the root package.
    if (!covered && ctx.single) { ws.add(rootName(root)); mark(); }
    // Scripts outside workspaces and outside already covered zones: syntax + nearby tests.
    if (!covered && SCRIPT_EXT.test(f)) { c.scripts.push(f); mark(); }
    if (!covered) c.uncovered.push(f);
  }
  c.workspaces = [...ws].sort();
  c.extra = [...extra].sort((a, b) => a - b);
  c.manual = [...manual].sort((a, b) => a - b);
  return c;
}

const rootName = (root) => { const p = readJson(join(root, 'package.json'), {}) || {}; return typeof p.name === 'string' && p.name ? p.name : 'root'; };

function testFiles(root, dir) {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs).filter((n) => n.endsWith('.test.mjs')).sort().map((n) => `${dir}/${n}`);
}

// Package managers are .cmd shims on Windows: Node cannot start them without cmd.exe.
const CMD_SHIMS = new Set(['pnpm', 'npm', 'npx', 'yarn', 'corepack']);
const CMD_SAFE = /^[\w@./\\:=,+*-]+$/;

/** [file, args, options] for spawnSync. Through cmd.exe only plain arguments pass: anything cmd would interpret is refused. */
export function spawnable(full, platform = process.platform) {
  const [cmd, ...args] = full;
  if (platform !== 'win32' || !CMD_SHIMS.has(cmd)) return [cmd, args, {}];
  const bad = args.find((a) => !CMD_SAFE.test(a));
  if (bad !== undefined) throw new Error(`argument is not safe for cmd.exe: ${JSON.stringify(bad)}`);
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${full.join(' ')}"`], { windowsVerbatimArguments: true }];
}

// cmd.exe looks in the current directory before PATH: a pnpm.cmd inside a workspace must not replace the real one.
const CMD_ENV = { NoDefaultCurrentDirectoryInExePath: '1' };

function hasBinary(cmd, args = ['--version']) {
  const [file, a, o] = spawnable([cmd, ...args]);
  return spawnSync(file, a, { encoding: 'utf8', env: { ...process.env, ...CMD_ENV }, ...o }).status === 0;
}

/** Workspace task checks (turbo when turbo.json exists, else the package scripts of each affected workspace). */
function workspaceChecks(root, c, ctx, cfg) {
  const tasks = cfg.gate.workspaceTasks;
  const checks = [];
  if (ctx.single) {
    const scripts = (readJson(join(root, 'package.json'), {}) || {}).scripts || {};
    for (const t of tasks) if (typeof scripts[t] === 'string') checks.push({ name: `${ctx.pm} run ${t} (${rootName(root)})`, cmd: [ctx.pm, 'run', t], cwd: root });
    // Zero checks must not look green: say how to fix it.
    if (!checks.length) checks.push({ name: 'no checks for root package (add scripts or gate.extraChecks)', uncovered: true, ok: false, cwd: root, note: `package.json has none of the workspaceTasks scripts (${tasks.join(', ') || 'none configured'}) — add them or add gate.extraChecks` });
    return checks;
  }
  // Zero checks for changed code must not look green (I6): every changed workspace needs at least one of the
  // workspaceTasks scripts (read from its own package.json, so a workspace deeper than the walk limit counts too),
  // and a root config change needs at least one workspace with such a script.
  const hasTask = (scripts) => tasks.some((t) => scripts && typeof scripts[t] === 'string');
  const missing = c.workspaces.filter((n) => {
    const dir = c.workspaceDirs && c.workspaceDirs[n];
    return !hasTask(dir ? (readJson(join(root, dir, 'package.json'), {}) || {}).scripts : null);
  });
  if (c.rootConfig && !allWorkspaces(root, ctx).some((w) => hasTask(w.scripts))) missing.push('(root config: no workspace has them)');
  for (const n of missing) {
    checks.push({ name: `no checks for ${n}`, uncovered: true, ok: false, cwd: root, note: `none of the workspaceTasks scripts (${tasks.join(', ') || 'none configured'}) — add them or add gate.extraChecks` });
  }
  if (!tasks.length) return checks;
  if (ctx.turbo) {
    const filters = c.rootConfig ? [] : c.workspaces.map((n) => `--filter=...${n}`);
    // npm exec --no: never download a missing turbo (with CI=1 and no TTY npm would assume --yes and install it).
    const turbo = { pnpm: ['pnpm', 'exec', 'turbo'], yarn: ['yarn', 'turbo'], npm: ['npm', 'exec', '--no', '--', 'turbo'] }[ctx.pm];
    checks.push({
      name: c.rootConfig ? 'turbo: everything (root config changed)' : `turbo: ${c.workspaces.join(', ')}`,
      cmd: [...turbo, 'run', ...tasks, ...filters], cwd: root,
    });
    return checks;
  }
  const all = allWorkspaces(root, ctx);
  // A changed workspace the walk did not find (deeper than its limit, dot-prefixed, behind a symlink) is checked too:
  // otherwise it would have scripts, no checks and a GREEN gate (I6).
  for (const [name, dir] of Object.entries(c.workspaceDirs || {})) {
    if (all.some((w) => w.name === name)) continue;
    const pkg = readJson(join(root, dir, 'package.json'), null);
    if (pkg) all.push({ dir, name, scripts: pkg.scripts || {}, deps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }) });
  }
  let affected;
  if (c.rootConfig) affected = all;
  else {
    // The changed workspaces plus their (transitive) dependents.
    const names = new Set(c.workspaces);
    for (let grew = true; grew;) {
      grew = false;
      for (const w of all) if (!names.has(w.name) && w.deps.some((d) => names.has(d))) { names.add(w.name); grew = true; }
    }
    affected = all.filter((w) => names.has(w.name));
  }
  for (const w of affected) {
    for (const t of tasks) {
      if (!w.scripts || typeof w.scripts[t] !== 'string') continue; // skip workspaces without this script
      checks.push({ name: `${ctx.pm} run ${t} (${w.name})`, cmd: [ctx.pm, 'run', t], cwd: w.dir === '.' ? root : join(root, w.dir) });
    }
  }
  return checks;
}

/** Checks plan: [{ name, cmd, cwd, env?, skipped?, note? }] (synthetic checks may carry ok/uncovered). */
export function plan(root, files, opts = {}) {
  const cfg = opts.config || loadConfig(root);
  const c = classify(root, files, cfg);
  const ctx = wsContext(root, cfg);
  const checks = [];
  if (c.docsOnly) return { classification: c, checks };
  // Uncovered paths are a synthetic RED check: an empty plan must not produce GREEN (fail-safe).
  if (c.uncovered.length) {
    checks.push({
      name: 'uncovered paths', uncovered: true, ok: false, cwd: root,
      note: `no check covers: ${c.uncovered.join(', ')} — add gate.extraChecks (paths + cmd) for them in .claude/harness.config.json, or list them in gate.manualChecks / gate.noCheck, or verify by hand`,
    });
  }
  if (c.rootConfig || c.workspaces.length) checks.push(...workspaceChecks(root, c, ctx, cfg));
  if (c.github.length) {
    const existing = c.github.filter((f) => existsSync(join(root, f)));
    if (hasBinary('ruby', ['-v'])) {
      checks.push({ name: 'yaml: .github', cmd: ['ruby', '-ryaml', '-e', 'ARGV.each { |f| YAML.load_file(f) }', ...existing], cwd: root });
    } else if (hasBinary('python3', ['-c', 'import yaml'])) {
      checks.push({ name: 'yaml: .github', cmd: ['python3', '-c', 'import sys, yaml\nfor f in sys.argv[1:]: yaml.safe_load(open(f))', ...existing], cwd: root });
    } else {
      checks.push({ name: 'yaml: .github', cmd: [], cwd: root, skipped: true, note: 'neither ruby nor python3 with PyYAML found' });
    }
  }
  if (c.harness) {
    const t = [...testFiles(root, '.claude/hooks/tests'), ...testFiles(root, 'scripts/harness/tests')];
    if (t.length) checks.push({ name: 'node --test (harness)', cmd: [process.execPath, '--test', ...t], cwd: root });
    // A harness change with no harness tests on disk is unverified, not green (I6).
    else checks.push({ name: 'no harness tests', uncovered: true, ok: false, cwd: root, note: 'harness files changed but .claude/hooks/tests and scripts/harness/tests have no *.test.mjs' });
  }
  if (c.roadmap) {
    checks.push({ name: 'tasks.mjs validate (roadmap.json)', cmd: [process.execPath, TASKS_CLI, 'validate'], cwd: root });
  }
  if (c.scripts.length) {
    const exist = c.scripts.filter((f) => existsSync(join(root, f)));
    // A deleted script cannot be checked: not green but skipped — references need a manual check.
    for (const f of c.scripts.filter((x) => !exist.includes(x))) {
      checks.push({ name: `deleted: ${f}`, cmd: [], cwd: root, skipped: true, note: 'deleted: check references by hand' });
    }
    for (const f of exist) checks.push({ name: `node --check ${f}`, cmd: [process.execPath, '--check', f], cwd: root });
    // Tests: the changed *.test.mjs itself, plus X.test.mjs next to X.mjs or in its tests/ directory.
    const tests = new Set();
    for (const f of exist) {
      if (/\.test\.mjs$/.test(f)) { tests.add(f); continue; }
      const dir = posix.dirname(f);
      const base = posix.basename(f).replace(/\.(mjs|cjs|js)$/, '');
      for (const t of [posix.join(dir, `${base}.test.mjs`), posix.join(dir, 'tests', `${base}.test.mjs`)]) {
        if (existsSync(join(root, t))) tests.add(t);
      }
    }
    if (tests.size) checks.push({ name: 'node --test (scripts)', cmd: [process.execPath, '--test', ...[...tests].sort()], cwd: root });
  }
  for (const i of c.extra) {
    const e = cfg.gate.extraChecks[i];
    checks.push({
      name: e.name, cmd: e.cmd, cwd: e.cwd ? join(root, e.cwd) : root, ...(e.env ? { env: e.env } : {}),
      ...(e.native && opts.skipNative ? { skipped: true, note: '--skip-native' } : {}),
    });
  }
  for (const i of c.manual) {
    const e = cfg.gate.manualChecks[i];
    checks.push({ name: e.name, cmd: [], cwd: root, skipped: true, note: e.note || 'manual check needed' });
  }
  return { classification: c, checks };
}

/** Kill a process and everything it started (a check is a tree: pnpm → turbo → vitest workers). */
export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } }
}

/**
 * Watch the free space while a check runs: every `intervalMs` each path is asked; below the limit the check's process
 * tree is killed and onLow(reason) is called once. Returns stop().
 */
export function watchDisk(child, paths, onLow, { minMb = minFreeMb(), statfs = statfsSync, intervalMs = diskPollMs() } = {}) {
  if (!(minMb > 0)) return () => {};
  let fired = false;
  const timer = setInterval(() => {
    if (fired) return;
    const why = diskTooLowAny(paths, minMb, statfs);
    if (!why) return;
    fired = true;
    clearInterval(timer);
    onLow(why.replace(/^not run:/, 'stopped:'));
    killTree(child);
  }, intervalMs);
  return () => clearInterval(timer);
}

/** GATE_DISK_POLL_MS: the watcher's interval, default 2000, at least 100 (a typo or a negative value must not spin). */
export function diskPollMs(env = process.env) {
  const n = Number(env.GATE_DISK_POLL_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(100, n) : 2000;
}

// The running check and the signal that interrupted the gate (one gate run at a time per process).
const current = { child: null, signal: null };
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
// Last resort when the gate exits any other way while a check runs (an uncaught error, process.exit): the detached tree
// must not outlive it. A SIGKILL of the gate itself cannot be caught: its check then survives (own process group on POSIX).
const killCurrent = () => killTree(current.child);

async function execCheck(ch, fake, diskPaths) {
  const shown = (ch.cmd || []).join(' ');
  const t0 = Date.now();
  if (ch.skipped) return { name: ch.name, cmd: shown, ok: true, skipped: true, note: ch.note, durationMs: 0 };
  // Uncovered paths are always red — before the fake branch, the fake runner never greens them.
  if (ch.uncovered) return { name: ch.name, cmd: '', ok: false, note: ch.note, durationMs: 0 };
  if (fake) return { name: ch.name, cmd: shown, ok: fake === 'pass', durationMs: 0 };
  // CI=1 and a closed stdin: a check that asks a question (an install prompt, a watch mode) fails or exits instead of
  // waiting forever for an answer nobody gives.
  const env = { ...process.env, CI: process.env.CI || '1', ...(ch.env || {}), ...CMD_ENV };
  let full = ch.cmd;
  // pnpm may only be reachable through corepack.
  if (full[0] === 'pnpm' && !hasBinary('pnpm')) full = ['corepack', 'pnpm', ...full.slice(1)];
  let call;
  try { call = spawnable(full); } catch (e) { return { name: ch.name, cmd: shown, ok: false, note: e.message, durationMs: Date.now() - t0 }; }
  const [file, args, o] = call;
  // Asynchronous, so the disk can be watched while the check runs (a runaway test can fill a disk within one check).
  // detached on POSIX: the check gets its own process group, so killTree reaches its children.
  const child = spawn(file, args, { cwd: ch.cwd, env, stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform !== 'win32', ...o });
  current.child = child;
  let low = null;
  const stop = watchDisk(child, diskPaths, (why) => { low = why; });
  const r = await new Promise((resolve) => {
    // 'error' without a pid: the command never started; with a pid it is a later failure of the child process object.
    child.once('error', (error) => resolve({ status: null, error, started: child.pid !== undefined }));
    child.once('close', (status) => resolve({ status }));
  });
  stop();
  current.child = null;
  if (low) return { name: ch.name, cmd: shown, ok: false, note: low, durationMs: Date.now() - t0 };
  if (current.signal) return { name: ch.name, cmd: shown, ok: false, note: `interrupted (${current.signal})`, durationMs: Date.now() - t0 };
  // A command that could not start is a failure with a reason, not a silent one.
  const why = r.error ? `${r.started ? 'failed' : 'cannot start'} ${full[0]}: ${r.error.code || r.error.message}` : null;
  return { name: ch.name, cmd: shown, ok: r.status === 0, ...(why ? { note: why } : {}), durationMs: Date.now() - t0 };
}

/**
 * Paths whose disks are watched: the repository, the temp directory, and GATE_DISK_PATHS (path-delimiter separated,
 * e.g. the Docker data root on another drive).
 */
export function diskPaths(root, env = process.env) {
  return [...new Set([root, tmpdir(), ...extraDiskPaths(env)])];
}
const extraDiskPaths = (env = process.env) => String(env.GATE_DISK_PATHS || '').split(pathDelimiter).map((s) => s.trim()).filter(Boolean);

/** The first path whose disk is below the limit: its reason, else null. */
export function diskTooLowAny(paths, minMb = minFreeMb(), statfs = statfsSync) {
  for (const p of paths) {
    const why = diskTooLow(p, minMb, statfs);
    if (why) return paths.length > 1 ? why.replace('on the disk', `on the disk of ${p}`) : why;
  }
  return null;
}

/** GATE_MIN_FREE_MB: unset → 2048; '0' or '' → off; anything else that is not a number ≥ 0 → the default (a typo must not switch the guard off). */
export function minFreeMb(env = process.env) {
  const v = env.GATE_MIN_FREE_MB;
  if (v === undefined) return 2048;
  if (v.trim() === '' || v.trim() === '0') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 2048;
}

/**
 * Free space of the disk of `root` below the limit: a reason string, else null. Asked before each check and while it runs
 * (watchDisk), for every path of diskPaths. A filesystem that cannot be asked is not "full".
 */
export function diskTooLow(root, minMb = minFreeMb(), statfs = statfsSync) {
  if (!(minMb > 0)) return null;
  let freeMb;
  try { const s = statfs(root); freeMb = (Number(s.bavail) * Number(s.bsize)) / (1024 * 1024); } catch { return null; }
  return freeMb < minMb ? `not run: ${Math.floor(freeMb)} MB free on the disk, below the limit of ${minMb} MB (GATE_MIN_FREE_MB)` : null;
}

const stateDir = (root) => join(root, '.claude', 'state');
function writeJson(p, v) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); }

export async function runGate(cwd, opts = {}) {
  const root = repoRoot(cwd);
  const cfg = loadConfig(root);
  const rb = resolveBase(root, opts.base, cfg);
  if (rb.warning) console.error(rb.warning);
  const files = changedFiles(root, opts.base, cfg);
  const fp = fingerprint(root, files, cfg);
  const { checks } = plan(root, files, { ...opts, config: cfg });
  const fake = process.env.GATE_FAKE_RUNNER;
  const fakeMode = fake === 'pass' || fake === 'fail';
  // Low disk space: stop before the next check instead of filling the disk (builds and test DBs write a lot).
  const results = [];
  const paths = diskPaths(root);
  for (const p of extraDiskPaths()) if (!existsSync(p)) console.error(`gate: GATE_DISK_PATHS entry "${p}" does not exist — its disk is not watched`);
  let lowDisk = null;
  // Ctrl+C, a CI cancel (SIGTERM) or a closed terminal (SIGHUP) stop the running check AND the gate: the remaining checks
  // are not started, gate.json is written RED and the exit code says which signal (130/143/129).
  current.signal = null;
  const handlers = Object.keys(SIGNAL_EXIT).map((sig) => [sig, () => { current.signal = current.signal || sig; killCurrent(); }]);
  for (const [sig, h] of handlers) process.on(sig, h);
  process.on('exit', killCurrent);
  try {
    for (const ch of checks) {
      const shown = (ch.cmd || []).join(' ');
      if (current.signal && !ch.skipped) { results.push({ name: ch.name, cmd: shown, ok: false, note: `not run: interrupted (${current.signal})`, durationMs: 0 }); continue; }
      if (!lowDisk && !ch.skipped && !ch.uncovered && !fakeMode) lowDisk = diskTooLowAny(paths);
      if (lowDisk && !ch.skipped && !ch.uncovered) { results.push({ name: ch.name, cmd: shown, ok: false, note: lowDisk, durationMs: 0 }); continue; }
      const r = await execCheck(ch, fakeMode ? fake : null, paths);
      results.push(r);
      // A check stopped for disk space: do not start the next one either.
      if (!r.ok && typeof r.note === 'string' && r.note.startsWith('stopped:')) lowDisk = r.note.replace(/^stopped:/, 'not run:');
    }
  } finally {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
    process.removeListener('exit', killCurrent);
  }
  const interrupted = current.signal;
  const ok = !interrupted && results.every((r) => r.ok);
  const result = { fingerprint: fp, base: rb.base, configHash: configHash(root), ...(overrideActive() ? { configOverride: true } : {}), ok, checks: results, at: new Date().toISOString(), ...(fakeMode ? { fake: true } : {}), ...(interrupted ? { interrupted } : {}) };
  // head of the last green run — the base when we are checked out on the integration branch itself.
  // An explicit --base does not move the "green head": otherwise `--base HEAD` would make HEAD itself the default base.
  const head = headOf(root);
  if (ok && !fakeMode && !opts.base && head) result.head = head;
  else { const prev = readJson(join(stateDir(root), 'gate.json'), null); if (prev && prev.head) result.head = prev.head; }
  writeJson(join(stateDir(root), 'gate.json'), result);
  return { result, files };
}

function printTable(result, files) {
  const out = [`gate: ${files.length} changed file(s)`];
  if (!result.checks.length) out.push('  (no checks needed)');
  for (const c of result.checks) {
    const st = c.skipped ? 'SKIPPED' : c.ok ? 'OK     ' : 'FAIL   ';
    out.push(`  ${st} ${c.name}${(c.skipped || !c.ok) && c.note ? ` — ${c.note}` : ''} (${c.durationMs} ms)`);
  }
  out.push(result.ok ? 'gate: GREEN' : 'gate: RED');
  console.log(out.join('\n'));
}

// Agents that do not change code (their cwd is the shared checkout with other people's edits): the gate does not apply.
const READ_ONLY_AGENTS = ['reviewer', 'Explore', 'Plan', 'claude-code-guide', 'web-fetch', 'statusline-setup'];

/** Pure stop-hook logic: { code, message? }. */
export function stopHookDecision(input) {
  const agentType = String(input.agent_type || '').split(':').pop();
  let gitDown = null;
  const root = (() => {
    try { return repoRoot(input.cwd || process.cwd()); } catch (e) {
      if (READ_ONLY_AGENTS.includes(agentType)) return null;
      if (e instanceof GitFailure) { gitDown = e; return null; }
      throw e;
    }
  })();
  // Without a root there is no state directory for a retry budget: release, but visibly (systemMessage), not silently.
  if (gitDown) return { code: 0, message: `gate: git is not available (${gitDown.message}) — changes were NOT checked; fix git and run \`node scripts/harness/gate.mjs run\`` };
  if (root === null) return { code: 0 };
  const cfg = loadConfig(root);
  if (READ_ONLY_AGENTS.includes(agentType) || (cfg.agents.reviewerType && agentType === cfg.agents.reviewerType)) return { code: 0 };
  // A subagent without isolation works in the main checkout next to other people's edits — the main session's Stop
  // checks those; a subagent must not be blocked for changes it did not make. Isolated ones (own worktree) are checked as usual.
  // roadmap.json and its Markdown snapshot (tracker state) do not hold Stop: `gate run` checks it through tasks.mjs validate.
  let files, fp;
  try {
    files = changedFiles(root, undefined, cfg).filter((f) => !isTrackerFile(root, f));
    if (!files.length || classify(root, files, cfg).docsOnly) return { code: 0 };
    fp = fingerprint(root, files, cfg);
  } catch (e) {
    // Unknown is not "no changes": block within the same budget, so a broken git cannot lock the session either.
    if (!(e instanceof GitFailure)) throw e;
    const msg = `The quality gate could not read the changes: ${e.message}. Fix git, then run \`node scripts/harness/gate.mjs run\`.`;
    // A subagent without a worktree works next to other people's edits and its start snapshot cannot be compared:
    // release it visibly; the main session's Stop is blocked for the same failure (N7).
    if (input.agent_id && inMainCheckout(root)) return { code: 0, message: `gate: ${msg}` };
    // One budget per distinct failure: a second, different git failure later in the session gets its own blocks (N8).
    return block(root, input, `git-failure:${createHash('sha256').update(e.message).digest('hex').slice(0, 16)}`, () => msg);
  }
  // A subagent without a worktree in the main checkout is released only if the code has not changed since its start
  // (snapshot taken by `gate.mjs subagent-start` on SubagentStart). No snapshot — checked as usual.
  if (input.agent_id && inMainCheckout(root)) {
    const start = readJson(join(stateDir(root), 'agent-start', `${safeId(input.agent_id)}.json`), null);
    if (start && start.fingerprint === fp) return { code: 0 };
  }
  const gate = readJson(join(stateDir(root), 'gate.json'), null);
  if (gate && gate.fake !== true && gate.fingerprint === fp && gate.ok === true) return { code: 0 };

  return block(root, input, fp, () => {
    let msg = 'Code was changed but the quality gate has not passed for the current changes: run `node scripts/harness/gate.mjs run` and fix the failures.';
    if (gate && Array.isArray(gate.checks)) {
      const red = gate.checks.filter((c) => !c.ok).map((c) => c.name);
      if (red.length) msg += `\nRed checks (previous run): ${red.join('; ')}`;
      if (gate.fingerprint !== fp) msg += '\n(gate.json is stale: the code changed after the run)';
    }
    const skipped = plan(root, files, { config: cfg }).checks.filter((c) => c.skipped).map((c) => `${c.name}${c.note ? ` (${c.note})` : ''}`);
    if (skipped.length) msg += `\nSKIPPED (not verified automatically, manual check needed): ${skipped.join('; ')}`;
    return msg;
  });
}

/** Block the stop (exit 2) until the retry budget for this fingerprint or the session is used up, then escalate (exit 0). */
function block(root, input, fp, message) {
  const stopsPath = join(stateDir(root), 'gate-stops.json');
  const now = Date.now();
  const stops = readJson(stopsPath, {});
  for (const k of Object.keys(stops)) if (!(now - (stops[k].ts || 0) < DAY_MS)) delete stops[k]; // drop entries older than 24 h
  const sid = input.session_id || 'nosession';
  // Blocks are counted separately for the main session and for each subagent (they share session_id).
  const who = input.agent_id ? `agent:${safeId(input.agent_id)}` : 'main';
  const key = `${sid}:${who}:${fp}`;
  const skey = `session:${sid}:${who}`;
  const entry = stops[key] || { blocks: 0 };
  const total = stops[skey] || { blocks: 0 };
  const escalate = (why) => {
    entry.escalated = true; entry.ts = now; stops[key] = entry;
    writeJson(stopsPath, stops);
    return { code: 0, message: `gate: ${why} — escalating to the orchestrator` };
  };
  // Budget exhausted (also with stop_hook_active) — do not lock the session.
  if (total.blocks >= TOTAL_BUDGET) return escalate(`session-wide block limit (${TOTAL_BUDGET}) exhausted`);
  if (entry.blocks >= BUDGET) return escalate(`retry budget (${BUDGET}) exhausted`);
  entry.blocks += 1; entry.ts = now; stops[key] = entry;
  total.blocks += 1; total.ts = now; stops[skey] = total;
  writeJson(stopsPath, stops);
  return { code: 2, message: message() };
}

const safeId = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');

function inMainCheckout(root) {
  const project = process.env.CLAUDE_PROJECT_DIR;
  if (!project) return false;
  try {
    return realpathSync(root) === realpathSync(repoRoot(project));
  } catch {
    return false;
  }
}

/** SubagentStart: snapshot of the main checkout's code fingerprint when a subagent without a worktree starts. */
export function subagentStart(input) {
  if (!input.agent_id) return;
  const root = repoRoot(input.cwd || process.cwd());
  if (!inMainCheckout(root)) return;
  const cfg = loadConfig(root);
  const fp = fingerprint(root, changedFiles(root, undefined, cfg), cfg);
  writeJson(join(stateDir(root), 'agent-start', `${safeId(input.agent_id)}.json`), { fingerprint: fp, at: new Date().toISOString() });
}

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

/**
 * Arguments of `gate run`. An empty or missing --base value, or an unknown argument, is an error (M1): silently
 * falling back to the default base would check something other than what was asked for.
 */
export function parseRunArgs(rest) {
  const opts = { skipNative: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--skip-native') opts.skipNative = true;
    else if (a === '--base' || a.startsWith('--base=')) {
      const v = a === '--base' ? rest[++i] : a.slice('--base='.length);
      if (typeof v !== 'string' || !v.trim() || v.startsWith('-')) throw new Error('--base needs a ref');
      if ('base' in opts) throw new Error('--base given twice');
      opts.base = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

async function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'stop-hook') {
    // Deliberate fail-open: a Stop hook must not lock the session forever because of its own error.
    // An invalid config is different: it is reported as a hook error (exit 1) so it gets fixed.
    try {
      const raw = readStdin();
      const input = raw.trim() ? JSON.parse(raw) : {};
      const d = stopHookDecision(input);
      if (d.message) process.stderr.write(d.message + '\n');
      // Escalation (exit 0) goes through a visible message, not silently.
      if (d.code === 0 && d.message) process.stdout.write(JSON.stringify({ systemMessage: d.message }));
      return d.code;
    } catch (e) {
      if (e instanceof ConfigError) { process.stderr.write(`gate: invalid config: ${e.message}\n`); return 1; }
      process.stderr.write(`gate: internal stop-hook error (skipping): ${e && e.message}\n`);
      return 0;
    }
  }
  if (mode === 'subagent-start') {
    try {
      const raw = readStdin();
      subagentStart(raw.trim() ? JSON.parse(raw) : {});
    } catch (e) {
      process.stderr.write(`gate: subagent-start skipped: ${e && e.message}\n`);
    }
    return 0;
  }
  if (mode === 'run') {
    let opts;
    try { opts = parseRunArgs(rest); } catch (e) { console.error(`gate: ${e.message}`); return 1; }
    try {
      const { result, files } = await runGate(process.cwd(), opts);
      printTable(result, files);
      if (result.interrupted) { console.log(`gate: interrupted by ${result.interrupted}`); return SIGNAL_EXIT[result.interrupted]; }
      return result.ok ? 0 : 1;
    } catch (e) {
      console.error((e instanceof ConfigError ? 'gate: invalid config: ' : 'gate: error: ') + e.message);
      return 1;
    }
  }
  console.error('usage: gate.mjs run [--base <ref>] [--skip-native] | stop-hook | subagent-start');
  return 1;
}

/**
 * Is this module the script node was started with? import.meta.url is the real path, argv[1] may go through a junction
 * or symlink (I7): compare real paths, otherwise the Stop hook would silently do nothing and exit 0.
 */
export function isEntry(argv1, moduleUrl = import.meta.url) {
  if (!argv1) return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl)); } catch (e) {
    // Not silent: a Stop hook that does nothing and exits 0 would look like a green gate.
    process.stderr.write(`gate: cannot compare the start path with gate.mjs (${e && (e.code || e.message)}) — not started as a script\n`);
    return false;
  }
}

if (isEntry(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`gate: ${e && e.message}\n`); process.exitCode = 1; });
}
