// PreToolUse guard policy.
//
// evaluate(input, opts) → { decision: 'allow' | 'ask' | 'deny', rule, reason }
// input — the Claude Code hook stdin: { tool_name, tool_input, cwd, agent_id?, agent_type? }.
// The rules are heuristics on top of shell.mjs: a safety net against agent mistakes, not a sandbox.
// Project-specific values (protected branches, production hosts/containers/paths, ...) come from
// .claude/harness.config.json via lib/config.mjs.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze, base } from './shell.mjs';
import { analyzePowerShell, expandWindowsShell } from './powershell.mjs';
import { loadConfig, merge, overridePath } from './config.mjs';

const RANK = { allow: 0, ask: 1, deny: 2 };
const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- config

/** Escapes every regex metacharacter (including `*` and `?`) so text is matched literally. */
const escRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');

/**
 * Generic glob → regex source: `*` = `star`, `?` = `one` (exactly one character); every other character is literal.
 * `?` is deliberately a single-character wildcard in ALL config globs (branches, hosts, names, paths).
 */
function globSource(glob, star, one) {
  let re = '';
  for (const ch of String(glob)) re += ch === '*' ? star : ch === '?' ? one : escRe(ch);
  return re;
}

/** Path glob → RegExp: `**\/` = any directories, `*` = within one segment, `?` = one non-slash character. */
function pathGlobToRegExp(glob) {
  let re = '';
  const g = norm(glob);
  for (let i = 0; i < g.length; i += 1) {
    if (g.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (g.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (g[i] === '*') re += '[^/]*';
    else if (g[i] === '?') re += '[^/]';
    else re += escRe(g[i]);
  }
  return new RegExp(`^(?:.*/)?${re}$`, 'i');
}

/** Branch-name glob → RegExp: `*` matches anything, including `/` (`release/*` covers `release/1.0/x`); `?` one character. */
function branchGlobToRegExp(glob) {
  return new RegExp(`^${globSource(glob, '.*', '.')}$`);
}

/** Host glob → RegExp; `*.example.com` also covers the apex `example.com`. */
function hostGlobToRegExp(glob) {
  const g = String(glob).toLowerCase();
  const apex = g.startsWith('*.') ? g.slice(2) : null;
  const body = globSource(g, '[a-z0-9_.-]*', '[a-z0-9_.-]');
  return new RegExp(`^(?:${body}${apex ? `|${globSource(apex, '[a-z0-9_.-]*', '[a-z0-9_.-]')}` : ''})$`);
}

/** Name glob (container/network): `*` = any name characters; matched with a name boundary on both sides. */
function nameBoundaryRegExp(glob) {
  return new RegExp(`(^|[^\\w-])${globSource(glob, '[\\w.-]*', '[\\w.-]')}([^\\w-]|$)`);
}

/** Compose-file glob → RegExp (substring match inside a word). */
function composeGlobToRegExp(glob) {
  return new RegExp(globSource(glob, '[^/\\s]*', '[^/\\s]'));
}

let CFG = merge({});
let C = {};

/** Installs the active config and precompiles the matchers derived from it. */
export function setConfig(cfg, override = null) {
  CFG = cfg;
  const p = cfg.production;
  C = {
    protectedDeny: cfg.git.protectedBranches.map(branchGlobToRegExp),
    integration: cfg.git.integrationBranch,
    secretExtra: cfg.secrets.extraFiles.map(pathGlobToRegExp),
    secretAllow: cfg.secrets.allowFiles.map(pathGlobToRegExp),
    secretExtraSamples: cfg.secrets.extraFiles.filter((x) => !/[*?[]/.test(x)).map((x) => norm(x).split('/').pop()),
    hosts: p.hosts.map(hostGlobToRegExp),
    prodMarkers: [
      ...p.composeFiles.map(composeGlobToRegExp),
      ...p.containers.map(nameBoundaryRegExp),
      ...p.networks.map(nameBoundaryRegExp),
      ...p.serverPaths.map((x) => new RegExp(`${escRe(norm(x).replace(/\/+$/, ''))}(/|$|\\s)`)),
    ],
    prodPaths: p.serverPaths.map((x) => new RegExp(`${escRe(norm(x).replace(/\/+$/, ''))}(/|$)`)),
    sharedPrefixes: cfg.docker.sharedContainerPrefixes,
    reviewerType: cfg.agents.reviewerType,
    // Absolute path of the HARNESS_CONFIG override: a protected harness file wherever it lives.
    override,
  };
}
setConfig(CFG);

// ---------------------------------------------------------------- paths

function norm(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

/** Git Bash drive paths on Windows: `/c/x`, `/cygdrive/c/x` → `C:/x`. */
function fromMsys(s) {
  if (!IS_WIN) return s;
  const m = /^(?:\/cygdrive)?\/([A-Za-z])(\/.*)?$/.exec(s);
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : s;
}

/** Windows UNC spellings of a LOCAL path: `//?/C:/x`, `//./C:/x`, `//?/UNC/localhost/c$/x`, `//localhost/c$/x` → `C:/x`. */
function localUnc(s) {
  if (!IS_WIN) return s;
  let m = /^\/\/[?.]\/(?:UNC\/(.*)|([A-Za-z]:.*))$/i.exec(s);
  let out = s;
  if (m) out = m[2] ?? `//${m[1]}`;
  m = /^\/\/(?:localhost|127\.0\.0\.1|\[::1\]|\.)\/([A-Za-z])\$(\/.*)?$/i.exec(out);
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : out;
}

/** A network path that stays a UNC path after localUnc (`//server/share/...`). */
const isRemoteUnc = (s) => IS_WIN && /^\/\/[^/]/.test(norm(s));

function expandHome(p) {
  const s = localUnc(fromMsys(norm(p)));
  if (s === '~' || s.startsWith('~/')) return norm(os.homedir()) + s.slice(1);
  if (s.startsWith('$HOME/') || s === '$HOME') return norm(os.homedir()) + s.slice(5);
  if (s.startsWith('${HOME}')) return norm(os.homedir()) + s.slice(7);
  return s;
}

function resolveFrom(dir, p) {
  const s = expandHome(p);
  return norm(path.resolve(dir || '.', s));
}

function samePath(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInside(child, parent) {
  const c = IS_WIN ? child.toLowerCase() : child;
  const p = (IS_WIN ? parent.toLowerCase() : parent).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

// ---------------------------------------------------------------- secrets

const ENV_PUBLIC = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SECRET_NAMES = new Set([
  'google-services.json',
  'googleservice-info.plist',
  'keystore.properties',
  '.netrc',
  '.git-credentials',
  '.pgpass',
  '.npmrc',
  '.envrc',
  '.credentials.json',
]);
const SECRET_EXT = /\.(jks|keystore|p8|p12|pem|key)$/i;

/** Whether a path is secret (by name and well-known directories), without reading the file. */
export function isSecretPath(p) {
  const s = norm(p).replace(/^['"]+|['"]+$/g, '');
  if (!s) return false;
  if (C.secretAllow.some((re) => re.test(s))) return false;
  if (C.secretExtra.some((re) => re.test(s))) return true;
  const name = s.slice(s.lastIndexOf('/') + 1);
  const lower = name.toLowerCase();
  if (lower === '.env') return true;
  if (lower.startsWith('.env.') && !ENV_PUBLIC.has(lower)) return true;
  if (SECRET_NAMES.has(lower)) return true;
  if (/firebase-adminsdk.*\.json$/i.test(name)) return true;
  // `.key`/`.pem` by extension: only for a plain file name (not `.key` in jq or `o.key` in code).
  if (SECRET_EXT.test(name) && /^[\w][\w.@-]*$/.test(name)) return true;
  const full = expandHome(s);
  const home = norm(os.homedir());
  for (const dir of ['.ssh', '.aws', '.config/gh', '.gnupg', '.kube', '.config/gcloud', '.docker']) {
    if (s.startsWith(`~/${dir}`) || isInside(full, `${home}/${dir}`) || s.startsWith(`${dir}/`) || s.includes(`/${dir}/`))
      return true;
  }
  return false;
}

/** A glob pattern that may match a secret (`**\/.env*`, `*.pem`). */
function isSecretGlob(pattern) {
  const s = norm(pattern);
  if (!s) return false;
  if (isSecretPath(s)) return true;
  const last = s.slice(s.lastIndexOf('/') + 1).toLowerCase();
  if (/[*?]/.test(last) && SECRET_SAMPLES.some((x) => (!x.startsWith('.') || last.startsWith('.') || last.startsWith('*')) && globToRegExp(last).test(x)))
    return true;
  if (/^\.?env\*|^\.env[.*]|^\*\.env|^\*env/.test(last) && !ENV_PUBLIC.has(last)) return true;
  if (/firebase|adminsdk|keystore|\.pem$|\.key$|\.p8$|\.p12$|\.jks$/.test(last)) return true;
  if (/(^|\/)\.ssh(\/|$)|(^|\/)\.aws(\/|$)/.test(s)) return true;
  return false;
}

// Sample secret names used to check shell globs (`cat .e*`, `cat *.pem`).
const SECRET_SAMPLES_BASE = ['.env', '.env.local', '.env.production', 'google-services.json', 'keystore.properties',
  'x-firebase-adminsdk-y.json', 'a.pem', 'a.key', 'a.jks', 'a.p8', 'a.p12', 'a.keystore', '.netrc', '.git-credentials'];
const SECRET_SAMPLES = {
  some: (fn) => SECRET_SAMPLES_BASE.some(fn) || C.secretExtraSamples.some(fn),
};

function globToRegExp(glob) {
  let re = '';
  for (const ch of glob) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** A shell glob that may expand to a secret file: checked against samples and real names in the directory. */
function isSecretShellGlob(piece, dir) {
  if (!/[*?[]/.test(piece)) return false;
  const name = norm(piece).slice(norm(piece).lastIndexOf('/') + 1);
  const parent = norm(piece).includes('/') ? norm(piece).slice(0, norm(piece).lastIndexOf('/')) : '.';
  if (!/[*?[]/.test(parent)) {
    try {
      const re = globToRegExp(name.replace(/\[[^\]]*\]/g, '?'));
      const names = fs.readdirSync(resolveFrom(dir || process.cwd(), parent));
      if (names.some((n) => (!n.startsWith('.') || name.startsWith('.')) && re.test(n) && isSecretPath(n))) return true;
    } catch {
      /* no such directory: fall back to the samples */
    }
  }
  if (!/[A-Za-z0-9.]/.test(name.replace(/[*?]/g, ''))) return false;
  if (/\[[^\]]+\]/.test(name)) return /env|pem|key/i.test(name);
  if (!/[*?]/.test(name)) return false;
  const re = globToRegExp(name);
  return SECRET_SAMPLES.some((x) => (!x.startsWith('.') || name.startsWith('.')) && re.test(x));
}

/** Secret "pieces" inside a word: `--env-file=.env`, `readFileSync('.env')`, `.e*`, `config/*`. */
function secretPieces(word, dir) {
  const w = String(word);
  const pieces = w.split(/[\s'"`(),;=:<>|&{}+]+/).filter(Boolean).flatMap((x) => (x.startsWith('@') ? [x, x.slice(1)] : [x]));
  if (/^[A-Za-z]:[\\/]/.test(w)) pieces.push(w); // a drive path must not be cut at the colon
  return pieces.filter((x) => {
    // A shell glob is a whole argument word (`cat .e*`), not a code substring (`re.sub('.*', ...)` in a heredoc/-c).
    if (x === w.trim() && isSecretShellGlob(x, dir)) return true;
    if (!isSecretPath(x)) return false;
    // An extension-only match (`.key`, `.pem`) counts for a whole argument, a path or an existing file,
    // not for `o.key` inside code.
    const name = norm(x).split('/').pop();
    if (!SECRET_EXT.test(name)) return true;
    if (x === w.trim() || norm(x).includes('/')) return true;
    try {
      return fs.existsSync(resolveFrom(dir || process.cwd(), x));
    } catch {
      return false;
    }
  });
}

// Depth limit when scanning a tree for secrets. If the tree is deeper the scan is flagged
// `state.truncated` and the caller must not treat the directory as verified (no silent fail-open).
const SECRET_SCAN_DEPTH = 8;

// Directories we do not descend into (heavy/generated): otherwise the scan would hit the hook timeout (10 s, onFailure: block).
const SCAN_SKIP = new Set(['node_modules', '.git', '.turbo', '.next', 'build', 'dist', '.gradle', 'Pods', 'DerivedData', 'coverage']);
const SCAN_BUDGET_MS = 3000;

/**
 * Secret files in a tree (up to SECRET_SCAN_DEPTH levels) — relative paths, by name only.
 * state: { truncated, limit } — limit: stop after that many hits (default 1: only the fact matters);
 * exceeding the SCAN_BUDGET_MS time budget marks the scan as incomplete (truncated).
 */
function secretFilesIn(abs, depth = 0, rel = '', state = null) {
  const st = state ?? {};
  st.limit ??= 1;
  st.deadline ??= Date.now() + SCAN_BUDGET_MS;
  if (depth > SECRET_SCAN_DEPTH || Date.now() > st.deadline) {
    // deeper than the limit / over the budget we stop looking, and remember it so unchecked is not reported as clean
    st.truncated = true;
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (SCAN_SKIP.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === '.claude/worktrees') continue;
    if (e.isFile() && (isSecretPath(e.name) || C.secretExtra.some((re) => re.test(r)))) out.push(r);
    else if (e.isDirectory()) out.push(...secretFilesIn(path.join(abs, e.name), depth + 1, r, st));
    if (out.length >= st.limit) break;
  }
  return out;
}
const dirHasSecret = (abs) => secretFilesIn(abs).length > 0;

// Commands that look at a file but do not print its contents.
const META_ONLY = new Set(['ls', 'test', '[', '[[', ']]', 'stat', 'file', 'du']);
const GIT_META = new Set(['check-ignore', 'ls-files', 'status']);
// They print their arguments and read no files (writes via redirect are checked separately).
const PRINTERS = new Set(['echo', 'printf']);
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
// The heredoc body of these programs is executable code.
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun', 'osascript']);

const TEXT_FLAG = /^(-[a-zA-Z]*m|--message|--body|--title|--grep|--notes|--subject|-t|-b)$/;
const TEXT_FLAG_EQ = /^--(message|body|title|grep|notes|subject)=/;

/** Arguments without message texts (`-m`, `-am`, `--body` ...). */
function dropTextArgs(a, grepOnly = false) {
  const out = [];
  for (let i = 0; i < a.length; i += 1) {
    if (grepOnly) {
      if (a[i] === '--grep') i += 1;
      else if (!a[i].startsWith('--grep=')) out.push(a[i]);
      continue;
    }
    if (i > 0 && TEXT_FLAG.test(a[i])) i += 1;
    else if (!TEXT_FLAG_EQ.test(a[i])) out.push(a[i]);
  }
  return out;
}

// Options of grep-like tools that take their value as a SEPARATE argument.
const GREP_LONG_VALUE = new Set(['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--include',
  '--exclude', '--exclude-dir', '--exclude-from', '--label', '--binary-files', '--directories', '--devices', '--color', '--colour']);
const RG_LONG_VALUE = new Set(['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--glob',
  '--iglob', '--type', '--type-not', '--type-add', '--type-clear', '--threads', '--max-columns', '--max-filesize', '--max-depth',
  '--encoding', '--sort', '--sortr', '--path-separator', '--ignore-file', '--pre', '--pre-glob', '--replace', '--colors', '--color',
  '--context-separator', '--engine', '--dfa-size-limit', '--regex-size-limit']);
const GREP_SHORT_VALUE = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']);
const RG_SHORT_VALUE = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'g', 't', 'T', 'j', 'M', 'E', 'r', 'd']);

/**
 * Parses the arguments of grep/egrep/fgrep/rg/ag/ack.
 * Values of -e/--regexp are patterns and values of -f/--file are pattern files: neither is a search target.
 * When any of them is present, EVERY remaining non-flag word is a target; otherwise the first one is the pattern.
 * Returns { targets (default ['.']), fileArgs (-f/--file values), globs (--include/-g values that select files),
 *           flags (option words, for secret scanning) }.
 */
function parseGrepArgs(b, rest) {
  const rg = b === 'rg';
  const longValue = rg ? RG_LONG_VALUE : GREP_LONG_VALUE;
  const shortValue = rg ? RG_SHORT_VALUE : GREP_SHORT_VALUE;
  const positional = [];
  const fileArgs = [];
  const globs = [];
  const flags = [];
  let explicit = false;
  let optionsEnded = false;
  const takeValue = (name, value) => {
    if (name === 'e' || name === '--regexp') explicit = true;
    else if (name === 'f' || name === '--file') {
      explicit = true;
      if (value !== undefined) fileArgs.push(value);
    } else if (/^(--include|--glob|--iglob|g)$/.test(name) && value !== undefined && !value.startsWith('!')) globs.push(value);
  };
  for (let i = 0; i < rest.length; i += 1) {
    const x = rest[i];
    if (optionsEnded || !x.startsWith('-') || x === '-') {
      positional.push(x);
      continue;
    }
    if (x === '--') {
      optionsEnded = true;
      continue;
    }
    if (x.startsWith('--')) {
      const eq = x.indexOf('=');
      const name = eq < 0 ? x : x.slice(0, eq);
      if (eq >= 0) {
        takeValue(name, x.slice(eq + 1));
        // `--regexp=PATTERN` is a pattern, not a path; other `--opt=value` words are still scanned for secrets.
        if (name !== '--regexp') flags.push(x);
      } else if (longValue.has(name)) {
        takeValue(name, rest[i + 1]);
        if (/^--(include|glob|iglob|file)$/.test(name) && rest[i + 1] !== undefined) flags.push(`${name}=${rest[i + 1]}`);
        i += 1;
      } else flags.push(x);
      continue;
    }
    // Short cluster: the first value-taking letter either owns the rest of the word or the next argument.
    const letters = x.slice(1);
    let consumed = false;
    for (let k = 0; k < letters.length; k += 1) {
      if (!shortValue.has(letters[k])) continue;
      const attached = letters.slice(k + 1);
      if (attached) takeValue(letters[k], attached);
      else {
        takeValue(letters[k], rest[i + 1]);
        i += 1;
      }
      consumed = true;
      break;
    }
    if (!consumed || !/^[a-zA-Z]+$/.test(letters)) flags.push(x);
    else if (letters.includes('g') && rg) flags.push(x);
  }
  if (!explicit) positional.shift();
  return { targets: positional.length ? positional : ['.'], fileArgs, globs, flags, explicit };
}

/** Words of a simple command in which we look for secret paths (without message texts and search patterns). */
function secretScanWords(seg, b) {
  const a = seg.argv;
  const scan = [...seg.assigns, ...seg.redirects.filter((r) => !r.op.startsWith('<<')).map((r) => r.target)];
  if (META_ONLY.has(b) || PRINTERS.has(b)) return scan;
  if (b === 'git') {
    const { sub } = parseGit(a);
    if (GIT_META.has(sub)) return scan;
    return [...scan, ...(['commit', 'tag', 'merge', 'notes', 'revert', 'log', 'shortlog'].includes(sub) ? dropTextArgs(a, sub === 'log' || sub === 'shortlog') : a)];
  }
  if (b === 'gh') return [...scan, ...(['pr', 'issue', 'release'].includes(a[1]) ? dropTextArgs(a) : a)];
  if (GREPS.has(b)) {
    const g = parseGrepArgs(b, a.slice(1));
    // `--exclude=<secret>` excludes the secret, while `--include=<secret>` / `-f <secret>` read it.
    for (const x of g.flags) if (!/^--exclude|^--glob=!|^-g!|^--iglob=!/.test(x)) scan.push(x);
    scan.push(...g.fileArgs, ...g.globs);
    // With no explicit target the default is the current directory, which is not a secret word by itself.
    scan.push(...g.targets.filter((t) => t !== '.' || g.explicit));
    return scan;
  }
  return [...scan, ...a];
}

/** Commands that print secret values without naming files. */
function secretDump(seg, b) {
  const a = seg.argv;
  const deny = (what) => ['deny', 'G-SECRET', `${what} prints secret values — not available to agents`];
  if (b === 'printenv' && a.length > 1 && !a.slice(1).some((x) => /TOKEN|KEY|SECRET|PASS|CRED|AUTH/i.test(x)))
    return ['ask', 'G-SECRET', 'printing an environment variable — only with confirmation'];
  if (b === 'printenv' || (b === 'env' && a.length === 1) || (a.length === 0 && seg.wrappers.includes('env') && !seg.assigns.length) ||
    (b === 'export' && (a.length === 1 || a[1] === '-p')) || (b === 'set' && a.length === 1))
    return deny('printing the environment');
  if (b === 'docker' || b === 'docker-compose' || b === 'podman') {
    const rest = a.slice(1).filter((x) => !x.startsWith('-'));
    const listOnly = a.some((x) => /^--(services|volumes|profiles|images|networks|hash)$/.test(x));
    if ((rest[0] === 'compose' ? rest[1] === 'config' : b === 'docker-compose' && rest[0] === 'config') && !listOnly)
      return deny('docker compose config');
    const fmt = a.find((x, i) => /^(-f|--format)$/.test(a[i - 1] ?? '') || /^--format=/.test(x));
    if ((rest[0] === 'inspect' || (rest[0] === 'container' && rest[1] === 'inspect')) && (!fmt || /Env|Config|json/i.test(fmt)))
      return deny('docker inspect');
    if (a.some((x) => x === 'exec' || x === 'run') && a.some((x) => ['env', 'printenv', 'export', 'set'].includes(x))) return deny('printing the container environment');
  }
  if (b === 'gh' && a[1] === 'auth' && (a[2] === 'token' || a.some((x) => x === '-t' || x === '--show-token'))) return deny('gh auth token');
  if (b === 'git' && parseGit(a).sub === 'credential') return deny('git credential');
  if (b === 'security' && /^find-(generic|internet)-password$|^dump-keychain$/.test(a[1] ?? '')) return deny('security (keychain)');
  return null;
}

// Identifiers that redirect the harness itself (a different guard config, a fake gate runner, the override switch).
// ANY mention of them as a whole word in a command asks: assignments, export/declare/read/printf -v/for ..., bare names,
// inline interpreter code and heredoc bodies. Deliberately simple: reading them also asks.
const OVERRIDE_NAME = /(^|[^A-Za-z0-9_])(HARNESS_CONFIG|HARNESS_ALLOW_CONFIG_OVERRIDE|GATE_FAKE_RUNNER)(?![A-Za-z0-9_])/;

/**
 * G-HARNESS-ENV: a harness override identifier anywhere in a command. Ask for the main session (denied automatically
 * in auto/dontAsk/bypassPermissions by the guard process); always deny for subagents.
 */
function checkHarnessEnv(seg, b, input) {
  const words = [...seg.argv, ...seg.assigns, ...seg.redirects.map((r) => r.target), ...seg.heredocs.map((h) => h.body ?? '')];
  if (!words.some((w) => OVERRIDE_NAME.test(String(w)))) return null;
  return [input.agent_id ? 'deny' : 'ask', 'G-HARNESS-ENV', 'a harness override variable (HARNESS_CONFIG / HARNESS_ALLOW_CONFIG_OVERRIDE / GATE_FAKE_RUNNER) is mentioned — only with confirmation from the project owner; never by subagents'];
}

/**
 * `git apply` / `git am` / `patch`: a patch that touches harness files is a write to them.
 * Detection is deliberately simple: patch files named in the arguments (or given with `<`) and heredoc bodies are
 * scanned for harness paths; a patch arriving from a pipe cannot be inspected, so it asks.
 */
function checkPatch(seg, b, dir) {
  const a = seg.argv;
  const isGit = b === 'git';
  const sub = isGit ? parseGit(a).sub : '';
  if (!(b === 'patch' || (isGit && (sub === 'apply' || sub === 'am')))) return null;
  const files = [];
  const rest = isGit ? parseGit(a).args : a.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const x = rest[i];
    if (b === 'patch' && (x === '-i' || x === '--input')) files.push(rest[(i += 1)] ?? '');
    else if (/^--input=/.test(x)) files.push(x.slice(8));
    else if (!x.startsWith('-')) files.push(x);
  }
  for (const r of seg.redirects) if (r.op === '<') files.push(r.target);
  const mentions = (text) =>
    String(text).split(/[\s'"`:;,()]+/).some((w) => isHarnessPath(w.replace(/^[ab]\//, ''), dir) || isHarnessPath(w, dir));
  const why = (what) => ['ask', 'G-HARNESS', `${what} touches harness files (.claude/, scripts/harness) — only with confirmation`];
  let inspected = false;
  for (const file of files) {
    try {
      const abs = resolveFrom(dir, file);
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 4_000_000) {
        inspected = true;
        if (mentions(fs.readFileSync(abs, 'utf8'))) return why(`${isGit ? 'git ' + sub : 'patch'} with a patch that`);
      } else if (st.isDirectory()) {
        // `git am <dir>` / maildir: cannot be scanned cheaply
        return ['ask', 'G-HARNESS', `${isGit ? 'git ' + sub : 'patch'} from a directory — the patches cannot be inspected for harness files`];
      }
    } catch {
      if (mentions(file)) return why('applying a patch whose file name');
    }
  }
  for (const hd of seg.heredocs) {
    inspected = true;
    if (mentions(hd.body ?? '')) return why('a patch (heredoc) that');
  }
  if (seg.pipedFrom && !inspected) return ['ask', 'G-HARNESS', `${isGit ? 'git ' + sub : 'patch'} from a pipe — the patch cannot be inspected for harness files`];
  return null;
}

/** gh: PR merges, mutating API requests, releases, secrets — only with confirmation. */
function checkGh(a) {
  if (base(a[0]) !== 'gh') return null;
  const [, g1, g2] = a;
  const ask = (what) => ['ask', 'G-GH', `${what} — an external action on GitHub, only with confirmation from the project owner`];
  if (g1 === 'pr' && ['merge', 'close', 'create', 'edit', 'review', 'comment', 'ready'].includes(g2)) return ask(`gh pr ${g2}`);
  if (g1 === 'api') {
    const method = a.find((x, i) => a[i - 1] === '-X' || a[i - 1] === '--method') ?? (a.find((x) => /^-X\w+|^--method=/.test(x)) ?? '').replace(/^-X|^--method=/, '');
    const fields = a.some((x) => /^-(f|F)$|^--(field|raw-field|input)/.test(x));
    if ((method && !/^GET$/i.test(method)) || fields) return ask('gh api with a mutating request');
  }
  if (['release', 'secret', 'variable', 'workflow', 'repo', 'issue', 'label', 'ruleset'].includes(g1) && !['list', 'view', 'status'].includes(g2))
    return ask(`gh ${g1} ${g2 ?? ''}`.trim());
  return null;
}

/**
 * G-INSTALL: installing system tools and adding new project dependencies — only with confirmation
 * from the project owner. A plain `pnpm install` from the lockfile is fine.
 */
function checkInstall(a, wrappers = []) {
  const b = base(a[0] ?? '');
  // corepack is stripped as a wrapper: `corepack enable` → argv [enable]
  if (wrappers.includes('corepack') && ['enable', 'prepare', 'install', 'disable'].includes(b)) return ['ask', 'G-INSTALL', `corepack ${b} — changing system tools only with confirmation from the project owner`];
  const rest = a.slice(1);
  const ask = (what) => ['ask', 'G-INSTALL', `${what} — installing system tools/new dependencies only with confirmation from the project owner`];
  if (['brew', 'port', 'apt', 'apt-get', 'yum', 'dnf', 'apk', 'snap', 'choco', 'winget', 'mas'].includes(b) &&
    ['install', 'reinstall', 'upgrade', 'tap', 'add', 'remove', 'uninstall'].includes(rest[0]))
    return ask(`${b} ${rest[0]}`);
  if (['pip', 'pip3', 'pipx', 'gem', 'cargo', 'go', 'uv'].includes(b) && ['install', 'add'].includes(rest[0])) return ask(`${b} ${rest[0]}`);
  if ((b === 'npm' || b === 'pnpm' || b === 'yarn' || b === 'bun') && rest.some((x) => x === '-g' || x === '--global')) return ask(`${b} global install`);
  if (b === 'pnpm' || b === 'yarn' || b === 'bun') {
    // Skip the values of options that take an argument (`--filter @scope/pkg add x`) and the `exec` word.
    const VALUE_OPTS = new Set(['--filter', '-F', '--dir', '-C', '--cwd', '--workspace', '--prefix']);
    let sub;
    for (let i = 0; i < rest.length; i += 1) {
      if (VALUE_OPTS.has(rest[i])) i += 1;
      else if (!rest[i].startsWith('-') && rest[i] !== 'exec') {
        sub = rest[i];
        break;
      }
    }
    if (['add', 'up', 'update', 'upgrade'].includes(sub)) return ask(`${b} ${sub}`);
  }
  if (b === 'npm' && ['install', 'i', 'add'].includes(rest[0]) && rest.slice(1).some((x) => !x.startsWith('-'))) return ask('npm install <package>');
  if (b === 'corepack' && ['enable', 'prepare', 'install'].includes(rest[0])) return ask(`corepack ${rest[0]}`);
  return null;
}

/** `grep -r X .` / `rg --no-ignore` from a directory containing `.env` would read it too. */
function recursiveGrepOverSecrets(seg, b, dir) {
  if (!GREPS.has(b)) return null;
  const a = seg.argv.slice(1);
  const recursive =
    b === 'grep' || b === 'egrep' || b === 'fgrep'
      ? a.some((x, i) => /^-[a-zA-Z]*[rR]/.test(x) || x === '--recursive' || x === '--dereference-recursive' ||
        // `-d recurse`, `-drecurse`, `-nd recurse`, `--directories=recurse` — the same recursion
        x === '--directories=recurse' || /^-[a-zA-Z]*drecurse$/.test(x) || ((x === '--directories' || /^-[a-zA-Z]*d$/.test(x)) && a[i + 1] === 'recurse'))
      : a.some((x) => /^-u+$|^--no-ignore|^--hidden$|^-[a-zA-Z]*u/.test(x));
  if (!recursive) return null;
  const targets = parseGrepArgs(b, a).targets;
  // --include/--exclude/--exclude-dir (grep) and -g/--glob (rg): what really ends up in the search.
  const vals = (re) => a.flatMap((x, i) => (re.test(x) ? [x.includes('=') ? x.split('=').slice(1).join('=') : a[i + 1]] : [])).filter(Boolean);
  const inc = [...vals(/^--include(=|$)/), ...vals(/^(-g|--glob|--iglob)(=|$)/).filter((g) => !g.startsWith('!'))];
  const exc = [...vals(/^--exclude(=|$)/), ...vals(/^(-g|--glob|--iglob)(=|$)/).filter((g) => g.startsWith('!')).map((g) => g.slice(1))];
  const excDir = vals(/^--exclude-dir(=|$)/);
  const m = (glob, name) => globToRegExp(glob.replace(/^\*\*\//, '')).test(name);
  for (const t of targets) {
    const abs = resolveFrom(dir, t);
    let leaked = [];
    const state = { truncated: false, limit: 50 };
    try {
      leaked = fs.statSync(abs).isDirectory() ? secretFilesIn(abs, 0, '', state) : [];
    } catch {
      /* no such directory: nothing to read */
    }
    leaked = leaked.filter((r) => {
      const name = r.split('/').pop();
      if (inc.length && !inc.some((g) => m(g, name))) return false;
      if (exc.some((g) => m(g, name))) return false;
      if (excDir.some((d) => r.split('/').slice(0, -1).some((seg) => m(d, seg)))) return false;
      return true;
    });
    // deny, not ask: in auto/dontAsk an ask becomes a denial anyway, and a human could "approve" a leak.
    if (leaked.length)
      return ['deny', 'G-SECRET', `recursive search would read secret files (${leaked.map((r) => r.split('/').pop()).join(', ')}) — ` +
        "exclude them: --exclude='.env*' / narrow the path / use the Grep tool"];
    // Tree deeper than the scan limit: no secrets found but not everything was checked — at least ask.
    if (state.truncated)
      return ['ask', 'G-SECRET', `recursive search over "${t}": the tree is deeper than ${SECRET_SCAN_DEPTH} levels, secret files cannot be verified — narrow the path or use the Grep tool`];
  }
  return null;
}

// ---------------------------------------------------------------- git

// Protected branches (git.protectedBranches globs): pushes are denied. The integration branch is not
// push-denied (a normal push is an "ask") but it cannot be deleted either.
const PROTECTED_DENY = (b) => C.protectedDeny.some((re) => re.test(b));
const PROTECTED_ANY = (b) => PROTECTED_DENY(b) || b === C.integration;

/** Parses `git [global options] <sub> args`. */
function parseGit(argv) {
  let i = 1;
  let dir = null;
  const configs = [];
  while (i < argv.length) {
    const a = argv[i];
    if (a === '-C') {
      dir = argv[i + 1];
      i += 2;
    } else if (a === '-c') {
      configs.push(String(argv[i + 1] ?? ''));
      i += 2;
    } else if (a.startsWith('--config-env')) {
      configs.push(a);
      i += a.includes('=') ? 1 : 2;
    } else if (a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') {
      i += 2;
    } else if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || a.startsWith('--namespace=')) {
      i += 1;
    } else if (a.startsWith('-')) {
      i += 1;
    } else break;
  }
  return { dir, configs, sub: argv[i] ?? '', args: argv.slice(i + 1) };
}

function gitOut(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
}

function currentBranch(dir) {
  return gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

function stripRef(ref) {
  return String(ref).replace(/^refs\/heads\/|^heads\//, '');
}

const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

function checkPush(args, dir) {
  const flags = [];
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (PUSH_VALUE_OPTS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) flags.push(a);
    else positional.push(a);
  }
  const has = (re) => flags.some((f) => re.test(f));
  if (has(/^--force(-with-lease|-if-includes)?(=|$)|^-[a-zA-Z]*f[a-zA-Z]*$/))
    return ['deny', 'G-PUSH-PROT', 'force-push is forbidden'];
  if (has(/^--mirror$|^--all$|^--branches$/))
    return ['deny', 'G-PUSH-PROT', 'pushing all branches (--mirror/--all) is forbidden'];
  if (has(/^--exec|^--receive-pack/)) return ['deny', 'G-PUSH-PROT', 'push with --exec/--receive-pack is forbidden'];
  const deleting = has(/^--delete$|^-[a-zA-Z]*d[a-zA-Z]*$/);
  const refspecs = positional.slice(1);
  if (positional.some((x) => /[$`]/.test(x)))
    return ['deny', 'G-PUSH-PROT', 'push with a branch from a variable/substitution — the branch cannot be verified, name it explicitly'];
  let current = null;
  const dest = [];
  const remote = positional[0] ?? 'origin';
  if (refspecs.length === 0 && gitOut(dir, ['config', '--get-all', `remote.${remote}.push`]))
    return ['deny', 'G-PUSH-PROT', `remote "${remote}" has its own refspecs (remote.*.push) — the destination cannot be verified`];
  for (const spec of refspecs) {
    if (spec.startsWith('+')) return ['deny', 'G-PUSH-PROT', `force refspec "${spec}" is forbidden`];
    if (spec === ':' || spec.includes('*'))
      return ['deny', 'G-PUSH-PROT', `matching/wildcard refspec "${spec}" may touch protected branches`];
    const [src, dst] = spec.includes(':') ? spec.split(/:(.*)/s) : [spec, undefined];
    if (spec.startsWith(':')) {
      const b = stripRef(spec.slice(1));
      if (PROTECTED_ANY(b)) return ['deny', 'G-PUSH-PROT', `deleting the protected branch "${b}" is forbidden`];
      dest.push(b);
      continue;
    }
    let target = dst !== undefined && dst !== '' ? dst : src;
    if (target === 'HEAD' || target === '@') {
      current ??= currentBranch(dir);
      target = current ?? 'HEAD';
    }
    target = stripRef(target);
    if (deleting && PROTECTED_ANY(target))
      return ['deny', 'G-PUSH-PROT', `deleting the protected branch "${target}" is forbidden`];
    dest.push(target);
  }
  if (refspecs.length === 0) {
    current = currentBranch(dir);
    if (!current) return ['ask', 'G-PUSH', 'push without a refspec: the current branch could not be determined'];
    dest.push(current);
    // Where the push really goes (push.default=upstream, upstream=main ...).
    const pushRef = gitOut(dir, ['rev-parse', '--symbolic-full-name', '@{push}']);
    const m = pushRef && /^refs\/remotes\/[^/]+\/(.+)$/.exec(pushRef);
    if (m) dest.push(m[1]);
  }
  const bad = dest.find(PROTECTED_DENY);
  if (bad) return ['deny', 'G-PUSH-PROT', `push to the protected branch "${bad}" is forbidden (${CFG.git.protectedBranches.join(", ")}) — the project owner pushes`];
  return ['ask', 'G-PUSH', `push to "${dest.join(', ')}" — only with confirmation from the project owner`];
}

const GIT_MUTATING = new Set([
  'commit', 'checkout', 'switch', 'reset', 'merge', 'rebase', 'add', 'rm', 'mv', 'restore', 'cherry-pick',
  'revert', 'stash', 'clean', 'push', 'pull', 'am', 'apply', 'branch', 'tag', 'update-ref',
]);

// Git config keys that change where a push goes or run arbitrary commands.
const GIT_RISKY_KEY = /^(remote\.|push\.|alias\.|branch\.[^=]*\.(remote|merge|pushremote)|core\.(hookspath|fsmonitor|pager|sshcommand|editor|gitproxy)|diff\.external|diff\.[^=]*\.(command|textconv)|filter\.|credential\.|url\.|include)/i;

function checkGit(argv, dir, viaXargs = false, assigns = []) {
  const { dir: cdir, configs, sub, args } = parseGit(argv);
  if (assigns.some((x) => /^GIT_CONFIG(_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS|_GLOBAL|_SYSTEM|_NOSYSTEM)?=|^GIT_(DIR|WORK_TREE|EXEC_PATH|SSH|SSH_COMMAND|EXTERNAL_DIFF|PAGER|EDITOR|ASKPASS)=/.test(x)))
    return { out: [['deny', 'G-GIT-CONFIG', 'git with config/external-command overrides via GIT_* variables is forbidden']], sub, effDir: dir };
  const effDir = cdir ? resolveFrom(dir, cdir) : dir;
  const out = [];
  const benign = (c) => /^core\.(pager|editor)=(cat|true|:|less)?$/i.test(c);
  if (configs.some((c) => (GIT_RISKY_KEY.test(c) && !benign(c)) || /^--config-env/.test(c)))
    out.push(['deny', 'G-GIT-CONFIG', 'git -c with push/remote/alias/hooks/external-command keys is forbidden']);
  if (sub === 'config' && args.some((x) => GIT_RISKY_KEY.test(x)) && !args.some((x) => /^--(get|get-all|get-regexp|list|show-origin)$|^-l$/.test(x)))
    out.push(['ask', 'G-GIT-CONFIG', 'changing git config (remote/push/alias/hooks/external commands) — only with confirmation']);
  if (sub === 'add' && args.some((x) => x === '-f' || x === '--force')) {
    const targets = args.filter((x) => !x.startsWith('-'));
    if (targets.some((t) => isSecretPath(t) || dirHasSecret(resolveFrom(effDir, t))))
      out.push(['deny', 'G-SECRET', 'git add -f of a directory with ignored secret files is forbidden']);
  }
  if (sub === 'push' && viaXargs)
    out.push(['deny', 'G-PUSH-PROT', 'push with arguments from a pipe (xargs) — the branch cannot be verified']);
  else if (sub === 'push') out.push(checkPush(args, effDir));
  if (sub === 'stash') out.push(['deny', 'G-GIT-DESTR', 'git stash is forbidden: refs/stash is shared by all worktrees']);
  if (sub === 'reset' && args.includes('--hard')) out.push(['ask', 'G-GIT-DESTR', 'git reset --hard discards changes']);
  if (sub === 'clean' && args.some((a) => /^-[a-zA-Z]*f|^--force$/.test(a)) && !args.some((a) => /^-[a-zA-Z]*n|^--dry-run$/.test(a)))
    out.push(['ask', 'G-GIT-DESTR', 'git clean -f deletes untracked files']);
  if (sub === 'checkout' && (args.includes('--') || args.includes('.') || args.some((a) => a === '-f' || a === '--force')))
    out.push(['ask', 'G-GIT-DESTR', 'git checkout -- <path> discards changes']);
  if (sub === 'restore' && !((args.includes('--staged') || args.includes('-S')) && !args.includes('--worktree') && !args.includes('-W')))
    out.push(['ask', 'G-GIT-DESTR', 'git restore discards changes in the working tree']);
  if (sub === 'branch' && args.some((a) => a === '-D' || /^-[a-zA-Z]*D/.test(a) || (a === '--force' && args.includes('--delete'))))
    out.push(['ask', 'G-GIT-DESTR', 'git branch -D deletes an unmerged branch']);
  if (sub === 'worktree' && args[0] === 'remove') out.push(['ask', 'G-GIT-DESTR', 'git worktree remove deletes a worktree']);
  if (sub === 'update-ref' && args.includes('-d')) out.push(['ask', 'G-GIT-DESTR', 'git update-ref -d deletes a ref']);
  if (sub === 'reflog' && (args[0] === 'expire' || args[0] === 'delete')) out.push(['ask', 'G-GIT-DESTR', 'git reflog expire/delete']);
  if (sub === 'gc' && args.some((a) => a.startsWith('--prune'))) out.push(['ask', 'G-GIT-DESTR', 'git gc --prune']);
  if (sub === 'filter-branch' || sub === 'filter-repo') out.push(['ask', 'G-GIT-DESTR', `git ${sub} rewrites history`]);
  return { out, sub, effDir };
}

// ---------------------------------------------------------------- worktree

function worktrees(dir) {
  if (WT_CACHE.has(dir)) return WT_CACHE.get(dir);
  const txt = gitOut(dir, ['worktree', 'list', '--porcelain']);
  const list = !txt ? [] : txt
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realish(l.slice(9)));
  WT_CACHE.set(dir, list);
  return list;
}
const WT_CACHE = new Map();

/** The worktree that owns a path (longest prefix wins — nested worktrees). */
function ownerWorktree(list, p) {
  let best = null;
  for (const wt of list) if (isInside(p, wt) && (!best || wt.length > best.length)) best = wt;
  return best;
}

/** realpath for a path that may not exist yet: the nearest existing ancestor + the tail. */
function realish(p) {
  if (isRemoteUnc(p)) return norm(p); // never touch a network path (SMB timeouts would outlast the hook)
  let cur = norm(p);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = norm(fs.realpathSync.native(cur));
      return tail.length ? `${real}/${tail.reverse().join('/')}` : real;
    } catch {
      const parent = norm(path.dirname(cur));
      if (parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return norm(p);
}

function checkForeignWorktree(input, targetAbs, why) {
  const isSub = Boolean(input.agent_id);
  // A network path cannot be matched against the worktrees; it is refused before any file system or git call.
  if (isSub && (isRemoteUnc(targetAbs) || isRemoteUnc(input.cwd || ''))) return ['deny', 'G-WORKTREE', `${why}: a network (UNC) path cannot be verified`];
  if (isRemoteUnc(targetAbs) || isRemoteUnc(input.cwd || '')) return null;
  const cwd = realish(input.cwd || process.cwd());
  const list = worktrees(cwd);
  if (list.length < 2) return null;
  const mine = ownerWorktree(list, cwd);
  const theirs = ownerWorktree(list, realish(norm(path.resolve(targetAbs))));
  const claims = isSub && !isReviewerAgent(input) && samePath(list[0], CLAIM_CTX.project);
  // A subagent that works inside a worktree holds it: nobody else may take it (registered on its first change there).
  if (claims && mine && !samePath(mine, list[0])) {
    const own = claimStatus(list[0], mine, String(input.agent_id));
    if (own !== true) return ['deny', 'G-WORKTREE', `${why}: the worktree of this agent (${mine}) ${own}`];
  }
  if (!mine || !theirs || samePath(mine, theirs)) return null;
  // A subagent starts in the main checkout (list[0]) and goes to the worktree of its task. It may take ONE worktree, the first
  // one it enters; a worktree taken by another agent, a second worktree and the main checkout seen from a worktree stay foreign.
  // The claim is only noted here; guard.mjs writes it when the call is really let through (commitClaims).
  // The reviewer may only change into a worktree and takes none: everything it could change there is refused by G-REVIEWER.
  if (isSub && samePath(mine, list[0]) && !samePath(theirs, list[0])) {
    if (why === 'cd' && isReviewerAgent(input)) return null;
    if (claims) {
      const claim = claimStatus(list[0], theirs, String(input.agent_id));
      if (claim === true) return null;
      return ['deny', 'G-WORKTREE', `${why} in a foreign worktree (${theirs}): ${claim}`];
    }
  }
  return [isSub ? 'deny' : 'ask', 'G-WORKTREE', `${why} in a foreign worktree (${theirs}) — another agent's area`];
}

/**
 * T-002 B1: a DESTRUCTIVE target (rm/rmdir/unlink operand, mv source, rsync --delete destination, find -delete start) of a
 * subagent that contains another agent's worktree destroys that worktree too (rm -rf .claude/worktrees, mv of it). A glob is
 * judged by its directory prefix (`.claude/worktrees/*`, `.claude/worktree?`); a target from a variable or substitution cannot
 * be verified. The main session is unchanged (null).
 */
function checkContainedWorktree(input, dir, raw, homeRebound = false) {
  if (!input.agent_id) return null;
  const t = String(raw);
  if (/[$`]/.test(t) || (homeRebound && /^~(\/|$)/.test(t))) return ['deny', 'G-WORKTREE', `a destructive target from a variable or substitution ("${t}") cannot be verified`];
  if (isRemoteUnc(t) || isRemoteUnc(dir)) return ['deny', 'G-WORKTREE', 'a network (UNC) path cannot be verified'];
  const parts = norm(t).split('/');
  const g = parts.findIndex((x) => /[*?[{]/.test(x));
  const prefix = g < 0 ? norm(t) : parts.slice(0, g).join('/') || (norm(t).startsWith('/') ? '/' : '.');
  const abs = realish(resolveFrom(dir, prefix));
  const cwd = realish(dir);
  const list = worktrees(cwd);
  if (list.length < 2) return null;
  const mine = ownerWorktree(list, cwd);
  // with a glob the prefix itself may be a parent of worktrees whose names the glob matches; without one the target must contain them
  const inner = list.find((wt) => !(mine && samePath(wt, mine)) && (g < 0 ? !samePath(wt, abs) && isInside(wt, abs) : isInside(wt, abs)));
  if (inner) return ['deny', 'G-WORKTREE', `the target "${t}" contains a worktree (${inner}) — another agent's area`];
  // a destructive target INSIDE (or equal to) a worktree that is not this agent's: find ../T-2 -delete, rimraf ../T-2
  const owner = ownerWorktree(list, abs);
  if (owner && !(mine && samePath(owner, mine))) return ['deny', 'G-WORKTREE', `the target "${t}" is in a foreign worktree (${owner}) — another agent's area`];
  return null;
}

/** Destructive operands of a simple command (see checkContainedWorktree). */
function destructiveTargets(seg) {
  const [cmd, ...rest] = seg.argv;
  const b = base(cmd ?? '');
  const files = rest.filter((a) => !a.startsWith('-'));
  if (['rm', 'rmdir', 'unlink', 'rimraf', 'shred'].includes(b)) return files;
  if (b === 'mv') {
    // any spelling of a target directory (-t DIR, -tDIR, --target-directory[=DIR], abbreviations --t...): every operand is a source
    if (rest.some((x) => /^-[a-zA-Z]*t/.test(x) || /^--t/.test(x))) return files;
    return files.slice(0, -1);
  }
  if (b === 'rsync' && rest.some((x) => /^--(delete|remove-source-files)/.test(x))) return files;
  if (b === 'find' && rest.some((a, i) => a === '-delete' || ((a === '-exec' || a === '-execdir' || a === '-ok') && /^(rm|unlink|rmdir|mv|shred)$/.test(base(rest[i + 1] ?? '')))))
  {
    // find walks into nested directories, so its start paths (default `.`) are the destructive targets
    const e = rest.findIndex((x) => /^[-(!]/.test(x));
    const starts = e < 0 ? rest : rest.slice(0, e);
    return starts.length ? starts : ['.'];
  }
  return [];
}

// Claims of worktrees by subagents: { "<worktree>": "<agent_id>" } in the main checkout of THIS project. evaluate() only reads them
// and notes new claims (CLAIM_CTX.pending); the guard process writes them with commitClaims() once the call is let through.
// The orchestrator releases a claim with `node scripts/harness/worktree-claims.mjs release <worktree>`.
export const CLAIMS_FILE = '.claude/state/worktree-claims.json';
const CLAIM_CTX = { project: '', pending: [] };
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function readClaims(mainWt) {
  for (let i = 0; ; i += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(mainWt, CLAIMS_FILE), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.values(parsed).every((v) => typeof v === 'string'))
        return { ok: true, claims: parsed };
      return { ok: false };
    } catch (e) {
      if (e?.code === 'ENOENT') return { ok: true, claims: {} };
      // Windows: a read during another guard's rename or a virus scan fails for a moment
      if ((e?.code === 'EPERM' || e?.code === 'EBUSY' || e?.code === 'EACCES') && i < 5) {
        sleepMs(20);
        continue;
      }
      return { ok: false };
    }
  }
}

/** true when the agent holds the worktree or may take it now (then it is noted as pending), otherwise the reason of the refusal. */
function claimStatus(mainWt, worktree, agentId) {
  const read = readClaims(mainWt);
  if (!read.ok) return 'is not free to use: the claims of worktrees are unreadable';
  const all = [...Object.entries(read.claims), ...CLAIM_CTX.pending.filter((p) => samePath(p.main, mainWt)).map((p) => [p.worktree, p.agent])];
  const owner = all.find(([wt]) => samePath(wt, worktree))?.[1];
  if (owner === agentId) return true;
  if (owner !== undefined) return `is taken by another agent (${owner})`;
  const other = all.find(([, id]) => id === agentId);
  if (other) return `is not free to use: this agent already works in ${other[0]}`;
  CLAIM_CTX.pending.push({ main: mainWt, worktree: norm(worktree), agent: agentId });
  return true;
}

/** Runs fn under the lock of the claims file of mainWt. A lock older than 10 s (a crashed guard) is taken over atomically. */
export function withClaimsLock(mainWt, fn) {
  const file = path.join(mainWt, CLAIMS_FILE);
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stamp = `${process.pid} ${Date.now()} ${Math.random()}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      fs.writeFileSync(lock, stamp, { flag: 'wx' });
      try {
        return fn(file);
      } finally {
        try {
          if (fs.readFileSync(lock, 'utf8') === stamp) fs.unlinkSync(lock);
        } catch {
          // released or taken over meanwhile
        }
      }
    } catch (e) {
      if (e?.code !== 'EEXIST' && e?.code !== 'EISDIR' && e?.code !== 'EPERM') throw e;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 10000) {
          // Take it away under a unique name first: of two guards only one can rename the same lock. Another guard may have
          // replaced the stale lock by a fresh one between our age check and the rename: then the fresh one is put back.
          const away = `${lock}.${process.pid}.${Date.now()}.stale`;
          fs.renameSync(lock, away);
          if (Date.now() - fs.statSync(away).mtimeMs <= 10000) {
            try {
              // link fails when a lock exists again (rename would replace it on Windows)
              fs.linkSync(away, lock);
            } catch {
              // a newer lock is in place, or the fresh one was a directory: it is dropped, its holder fails closed
            }
          }
          fs.rmSync(away, { recursive: true, force: true });
          continue;
        }
      } catch {
        // removed or replaced by another guard meanwhile
      }
      sleepMs(20);
    }
  }
  throw new Error('the claims of worktrees are locked');
}

/** Writes the claims noted by evaluate(); stale entries (worktrees that no longer exist) are dropped. null or the reason of a failure. */
export function commitClaims(pending) {
  if (!Array.isArray(pending) || !pending.length) return null;
  try {
    for (const main of [...new Set(pending.map((p) => p.main))]) {
      withClaimsLock(main, (file) => {
        const read = readClaims(main);
        if (!read.ok) throw new Error('the claims of worktrees are unreadable');
        const live = gitOut(main, ['worktree', 'list', '--porcelain']);
        const existing = !live ? null : live.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realish(l.slice(9)));
        const claims = Object.fromEntries(Object.entries(read.claims).filter(([wt]) => !existing || existing.some((x) => samePath(x, wt))));
        for (const p of pending.filter((x) => x.main === main)) {
          const owner = Object.entries(claims).find(([wt]) => samePath(wt, p.worktree))?.[1];
          if (owner !== undefined && owner !== p.agent) throw new Error(`${p.worktree} was taken by another agent (${owner}) meanwhile`);
          const other = Object.entries(claims).find(([wt, id]) => id === p.agent && !samePath(wt, p.worktree));
          if (other) throw new Error(`this agent already works in ${other[0]}`);
          claims[p.worktree] = p.agent;
        }
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(claims, null, 2)}\n`);
        fs.renameSync(tmp, file);
      });
    }
    return null;
  } catch (e) {
    return e?.message || String(e);
  }
}

// ---------------------------------------------------------------- harness

// Includes scripts/harness (the executable Stop-hook gate) and .claude/state (the gate result).
const HARNESS = /(^|\/)(\.claude\/(settings(\.local)?\.json$|harness\.config\.json$|hooks(\/|$)|agents(\/|$)|skills(\/|$)|commands(\/|$)|rules(\/|$)|state(\/|$)|tasks\/roadmap\.json$)|scripts\/harness(\/|$)|\.mcp\.json$|\.git\/(hooks|worktrees)(\/|$)|\.claude\.json$)/i;

/** Whether a path is a harness file; `dir` resolves relative paths (needed to recognise the HARNESS_CONFIG override). */
export function isHarnessPath(p, dir) {
  const s = norm(p);
  if (HARNESS.test(s)) return true;
  if (typeof dir === 'string' && s && !/[$`*?\n]/.test(s) && HARNESS.test(resolveFrom(dir, s))) return true;
  if (C.override && s && !/[\s$`*?]/.test(s)) {
    try {
      return samePath(realish(resolveFrom(typeof dir === 'string' ? dir : process.cwd(), s)), C.override);
    } catch {
      return false;
    }
  }
  return false;
}

// Copying or writing "into" these directories changes the harness too (`cp x .claude`).
const HARNESS_DIR = /(^|\/)(\.claude|scripts\/harness|\.git)\/*$/i;
const isHarnessTarget = (t, dir) => isHarnessPath(t, dir) || HARNESS_DIR.test(resolveFrom(dir, t));

/** Write targets of a simple command (redirects, tee, sed -i, mv/cp/rm/...). */
function writeTargets(seg) {
  const t = [];
  for (const r of seg.redirects) {
    if (['>', '>>', '>|', '&>', '&>>'].includes(r.op) && !/^&?\d*$/.test(r.target) && r.target !== '/dev/null')
      t.push(r.target);
  }
  const [cmd, ...rest] = seg.argv;
  const b = base(cmd ?? '');
  const files = rest.filter((a) => !a.startsWith('-'));
  if (b === 'tee') t.push(...files);
  if ((b === 'sed' || b === 'perl') && rest.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) t.push(...files);
  if (['rm', 'chmod', 'chown', 'truncate', 'touch', 'ln', 'unlink', 'mv', 'mkdir', 'rmdir'].includes(b)) t.push(...files);
  if ((b === 'cp' || b === 'install' || b === 'rsync') && files.length) t.push(files[files.length - 1]);
  if (['cp', 'mv', 'install', 'ln'].includes(b))
    rest.forEach((x, i) => {
      if (x === '-t' || x === '--target-directory') t.push(rest[i + 1] ?? '');
      else if (x.startsWith('--target-directory=')) t.push(x.slice(19));
    });
  if (b === 'sponge') t.push(...files);
  if (b === 'curl' || b === 'wget')
    rest.forEach((x, i) => {
      if (['-o', '--output', '-O', '--output-document'].includes(x) && !(b === 'curl' && x === '-O')) t.push(rest[i + 1] ?? '');
      else if (/^--output(-document)?=/.test(x)) t.push(x.split('=')[1]);
      else if (/^-[a-zA-Z]*o$/.test(x) && b === 'curl') t.push(rest[i + 1] ?? '');
    });
  if (b === 'git') {
    const { sub } = parseGit(seg.argv);
    // paths are restored from a revision: `git checkout HEAD~1 .claude/settings.json`
    if (['checkout', 'restore', 'rm', 'mv'].includes(sub)) t.push(...files.slice(files.indexOf(sub) + 1));
  }
  if (b === 'dd') for (const x of rest) if (x.startsWith('of=')) t.push(x.slice(3));
  // Inline interpreter code that mentions a harness file is treated as a write (heuristic).
  if (['node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun'].includes(b) && rest.some((x) => /^-(e|c|-eval|p)$/.test(x)))
    for (const x of rest) for (const piece of x.split(/['"`\s(),]+/)) if (isHarnessPath(piece)) t.push(piece);
  if (['node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun', 'sh', 'bash', 'zsh'].includes(b))
    for (const hd of seg.heredocs) for (const piece of (hd.body ?? '').split(/['"`\s(),;=]+/)) if (isHarnessPath(piece)) t.push(piece);
  return t;
}

// ---------------------------------------------------------------- production and docker

// Production markers come from production.composeFiles/containers/networks/serverPaths (see setConfig).
const prodHit = (words) => words.some((w) => C.prodMarkers.some((re) => re.test(w)));
const isProdPath = (w) => C.prodPaths.some((re) => re.test(w));
// Environment markers (production.envMarkers, e.g. NODE_ENV=production) in an assignment word.
const prodEnvWord = (x) => {
  const w = String(x).replace(/^([^=]*=)["']/, '$1');
  return CFG.production.envMarkers.some((m) => w.startsWith(m));
};
// File viewers: mentioning a production compose file/container while reading is not a production operation.
const VIEWERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'diff', 'wc', 'ls',
  'file', 'stat', 'sed', 'awk', 'jq', 'yq', 'nl', 'sort', 'cut', 'column', 'echo', 'printf', 'code', 'bat']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres', '']);
const COMPOSE_VALUE_OPTS = new Set([
  '-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory', '--ansi', '--parallel',
]);

function composeSub(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (COMPOSE_VALUE_OPTS.has(args[i])) {
      i += 1;
      continue;
    }
    if (args[i].startsWith('-')) continue;
    return { sub: args[i], rest: args.slice(i + 1) };
  }
  return { sub: '', rest: [] };
}

function checkDocker(argv, assigns) {
  const out = [];
  const b = base(argv[0]);
  const words = [...argv, ...assigns];
  if (prodHit(words)) out.push(['deny', 'G-PROD', 'operation on production infrastructure (production compose file, container, network or server path from harness.config.json)']);
  const sshHost =
    assigns.some((a) => /^DOCKER_HOST=ssh:/.test(a)) ||
    argv.some((a, i) => ((a === '-H' || a === '--host') && /^ssh:/.test(argv[i + 1] ?? '')) || /^(--host|-H)=?ssh:/.test(a));
  if (sshHost) out.push(['deny', 'G-REMOTE', 'docker on a remote host (ssh://) is forbidden']);
  // Global docker options come only before the subcommand (`-c` of psql inside exec is not a context).
  const firstSub = argv.findIndex((x, i) => i > 0 && !x.startsWith('-') && !['-H', '--host', '--context', '-c', '--config'].includes(argv[i - 1]));
  const globals = argv.slice(1, firstSub < 0 ? argv.length : firstSub);
  const ctx = assigns.map((x) => /^DOCKER_CONTEXT=(.*)$/.exec(x)?.[1]).find(Boolean) ??
    globals.map((x, i) => (x === '--context' || x === '-c' ? globals[i + 1] : /^--context=(.*)$/.exec(x)?.[1])).find(Boolean);
  if (ctx && !['default', 'desktop-linux', 'colima', 'orbstack'].includes(ctx))
    out.push(['deny', 'G-REMOTE', `docker context "${ctx}" — possibly a remote host, forbidden`]);
  let args = argv.slice(1);
  // global docker options
  while (args.length && args[0].startsWith('-')) args = args.slice(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level'].includes(args[0]) ? 2 : 1);
  const isCompose = b === 'docker-compose' || args[0] === 'compose';
  if (isCompose) {
    const { sub, rest } = composeSub(b === 'docker-compose' ? args : args.slice(1));
    if (CFG.docker.protectSharedContainers && ['down', 'stop', 'restart', 'rm', 'kill', 'pause'].includes(sub))
      out.push(['deny', 'G-SHARED-DOCKER', `docker compose ${sub}: do not stop shared containers (parallel agents use them)`]);
    if (CFG.docker.protectSharedContainers && sub === 'up' && rest.some((a) => ['--force-recreate', '--renew-anon-volumes', '-V'].includes(a)))
      out.push(['deny', 'G-SHARED-DOCKER', 'docker compose up --force-recreate recreates shared containers']);
    return out;
  }
  const [sub, sub2, ...rest] = args;
  if (sub === 'context' && ['use', 'create', 'update'].includes(sub2))
    out.push(['deny', 'G-REMOTE', 'changing the docker context is forbidden']);
  const stopLike = (s) => ['stop', 'rm', 'kill', 'restart', 'pause'].includes(s);
  const targets = sub === 'container' ? rest : [sub2, ...rest];
  const action = sub === 'container' ? sub2 : sub;
  // Only clearly-test containers may be stopped; other projects on the machine are shared too.
  const testName = (t) => /(^|[-_])(e2e|test|tmp|guard)([-_]|\d|$)/i.test(t ?? '');
  const names = targets.filter((t) => t && !t.startsWith('-'));
  const sharedName = (t) => C.sharedPrefixes.some((p) => String(t).startsWith(p));
  if (stopLike(action) && names.some(sharedName))
    out.push(['deny', 'G-SHARED-DOCKER', `docker ${action}: containers with a shared prefix (${C.sharedPrefixes.join(', ')}) must not be stopped/removed`]);
  else if (CFG.docker.protectSharedContainers && stopLike(action) && (names.length === 0 || names.some((t) => !testName(t))))
    out.push(['deny', 'G-SHARED-DOCKER', `docker ${action}: only test containers (*e2e*/*test*) may be stopped/removed, shared ones may not`]);
  if (!CFG.docker.protectSharedContainers) return out;
  if ((sub === 'volume' || sub === 'network' || sub === 'container' || sub === 'image') && ['rm', 'prune'].includes(sub2))
    out.push(['deny', 'G-SHARED-DOCKER', `docker ${sub} ${sub2} is forbidden`]);
  if (sub === 'system' && sub2 === 'prune') out.push(['deny', 'G-SHARED-DOCKER', 'docker system prune is forbidden']);
  return out;
}

function pgHost(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--host') return argv[i + 1] ?? '';
    if (a.startsWith('--host=')) return a.slice(7);
    if (/^-h\S/.test(a)) return a.slice(2);
    const m = /^postgres(?:ql)?:\/\/(?:[^@/]*@)?([^:/?]+)/.exec(a);
    if (m) return m[1];
  }
  return null;
}

const MUTATING_HTTP = /^(-X|--request)$/;

function checkHttp(argv) {
  const b = base(argv[0]);
  if (!['curl', 'wget', 'http', 'https', 'xh'].includes(b)) return null;
  if (!C.hosts.length) return null;
  const hostOf = (w) => String(w).toLowerCase().match(/[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? [];
  if (!argv.some((a) => hostOf(a).some((h) => C.hosts.some((re) => re.test(h))))) return null;
  let mutating = false;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if ((MUTATING_HTTP.test(a) || /^-[a-zA-Z]*X$/.test(a)) && !/^(GET|HEAD|OPTIONS)$/i.test(argv[i + 1] ?? '')) mutating = true;
    const inline = /^-[a-zA-Z]*X(\w+)$/.exec(a);
    if ((inline && !/^(GET|HEAD|OPTIONS)$/i.test(inline[1])) || /^--request=(?!GET|HEAD)/i.test(a)) mutating = true;
    if (/^(-d|--data.*|--json|-F|--form.*|-T|--upload-file|--post-data.*|--post-file.*|--body-data.*|--body-file.*)$/.test(a)) mutating = true;
    if (/^--(data|json|form|post-data|post-file|method)=/.test(a) && !/^--method=(GET|HEAD)/i.test(a)) mutating = true;
    if (/^-d./.test(a)) mutating = true;
    if ((b === 'http' || b === 'https' || b === 'xh') && /^(POST|PUT|PATCH|DELETE)$/i.test(a)) mutating = true;
  }
  return mutating ? ['ask', 'G-PROD-HTTP', `mutating request to a production host (${CFG.production.hosts.join(', ')}) — only with confirmation from the project owner`] : null;
}

// ---------------------------------------------------------------- rm

const RM_DENY_REL = new Set(['.git', '.claude', 'docs', 'apps', 'packages', 'src']);

function checkRm(argv, dir, projectDir) {
  const b = base(argv[0]);
  const out = [];
  if (b === 'find' && argv.some((a) => a === '-delete' || ((a === '-exec' || a === '-execdir') && /^(rm|unlink)$/.test(base(argv[argv.indexOf(a) + 1] ?? '')))))
    out.push(['ask', 'G-RM', 'find ... -delete deletes files — only with confirmation']);
  if (b !== 'rm' && b !== 'rimraf') return out;
  const flags = argv.slice(1).filter((a) => a.startsWith('-'));
  const recursive = b === 'rimraf' || flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive');
  if (!recursive) return out;
  const targets = argv.slice(1).filter((a) => !a.startsWith('-'));
  const home = norm(os.homedir());
  const root = norm(projectDir || dir);
  for (const t of targets) {
    // The whole home/current directory is a catastrophe; a variable inside the path — only with confirmation.
    if (/^\$\{?(HOME|PWD|OLDPWD)\}?\/?\*?$|^\$\(\s*pwd\s*\)\/?\*?$|^`pwd`$/.test(t))
      return [['deny', 'G-RM', `rm -r "${t}" — catastrophic deletion`]];
    if (/^\$|^`|^"\$|\$\(/.test(t)) {
      out.push(['ask', 'G-RM', `rm -r "${t}": the target comes from a variable/substitution — only with confirmation`]);
      continue;
    }
    if (/^\.\*$|^\.\[|^\.\{/.test(norm(t).split('/').pop() ?? '') && !/node_modules|dist|\.next|\.turbo|coverage/.test(t))
      return [['deny', 'G-RM', `rm -r "${t}" catches hidden files (.git, .env)`]];
    const raw = norm(t).replace(/\/\*$/, '').replace(/\/+$/, '') || '/';
    if (['/', '~', '$HOME', '${HOME}', '.', '..', '*', './*', '/*', '~/*'].includes(raw))
      return [['deny', 'G-RM', `rm -r "${t}" — catastrophic deletion`]];
    const abs = resolveFrom(dir, raw);
    if (samePath(abs, home) || samePath(abs, '/') || isInside(root, abs))
      return [['deny', 'G-RM', `rm -r "${t}" deletes the project root/home`]];
    for (const rel of RM_DENY_REL) {
      if (samePath(abs, `${root}/${rel}`) || abs.endsWith(`/${rel}`) && rel.startsWith('.'))
        return [['deny', 'G-RM', `rm -r "${t}" — a protected directory`]];
    }
  }
  return out;
}

/**
 * The directory argument of cd/pushd after its options (-L, -P, -e, -@, pushd's -n, and `--`); null for a bare `cd` (home) or
 * a bare `pushd`. A stack rotation (`pushd +1`) is returned as is and treated as unknown by the caller.
 */
function cdTarget(args, pushd = false) {
  for (let i = 0; i < args.length; i += 1) {
    const x = String(args[i]);
    if (x === '--') return args[i + 1] !== undefined ? String(args[i + 1]) : null;
    if (/^-[LPe@]+$/.test(x) || (pushd && x === '-n')) continue;
    return x;
  }
  return null;
}

/** Whether a variable is (re)bound by something the assignment map does not model: export/declare/local/read/for/unset/... */
function varRebound(command, name) {
  return new RegExp(`\\b(export|declare|typeset|local|readonly|unset|read|mapfile|readarray|let|getopts|for|select)\\b[^;&|\\n]*\\b${name}\\b|printf\\s+-v\\s*${name}\\b|\\b${name}\\+=`).test(String(command));
}

const CLAIMS_NAME = 'worktree-claims.mjs';
const CLAIMS_SCRIPT = /(^|[\\/=])worktree-claims\.mjs$/i;
/** A glob word whose file name part can match worktree-claims.mjs. */
function globMatchesClaims(w) {
  if (!/[*?[]/.test(w)) return false;
  const name = norm(w).split('/').pop() ?? '';
  try {
    return globToRegExp(name).test(CLAIMS_NAME) || /[*?[]/.test(norm(w).split('/').slice(0, -1).join('/')) && /\.mjs$|\*$/.test(name);
  } catch {
    return false; // not a valid glob (`[`, `[[`): a test command, not a script path
  }
}

/**
 * Running (not reading) scripts/harness/worktree-claims.mjs: directly or through an interpreter. The script name counts in any
 * argument (`--import=...`, `-r ...`, `bun run ...`) and in an input redirect; a glob counts when it can match the name; a variable
 * or substitution in the script position counts too.
 */
function runsClaimsScript(argv, b, redirects = []) {
  const words = argv.map(String);
  const first = words[0] ?? '';
  if (CLAIMS_SCRIPT.test(first) || globMatchesClaims(first)) return true;
  if (!INTERPRETERS.has(b)) return false;
  if (redirects.some((r) => r.op === '<' && CLAIMS_SCRIPT.test(norm(r.target)))) return true;
  const rest = words.slice(1);
  if (rest.some((x) => CLAIMS_SCRIPT.test(x) || x.split('=').some((p) => CLAIMS_SCRIPT.test(p)))) return true;
  // inline code (`node -e`) runs no script file; code that names a harness file is a write target (writeTargets)
  if (rest.some((x) => /^-(e|c|p|-eval|-print)$/.test(x))) return rest.some((x) => /worktree-claims\.mjs/i.test(x));
  const script = rest.find((x) => !x.startsWith('-') && !['run', 'x', 'exec'].includes(x));
  return script !== undefined && (globMatchesClaims(script) || /[$`]/.test(script));
}

// ---------------------------------------------------------------- reviewer

const REVIEWER_GIT = new Set([
  'diff', 'log', 'show', 'status', 'blame', 'rev-parse', 'merge-base', 'ls-files', 'grep', 'describe', 'cat-file',
  'shortlog', 'rev-list', 'name-rev', 'ls-tree', 'for-each-ref', 'range-diff', 'whatchanged',
]);
const REVIEWER_CMDS = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc', 'ls', 'tree', 'file', 'stat', 'pwd', 'echo', 'printf',
  'true', 'false', 'test', '[', 'basename', 'dirname', 'realpath', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'cmp',
  'comm', 'date', 'which', 'cd', 'nl', 'column', 'less', 'more', 'du', 'expr', 'seq',
]);
const REVIEWER_CHECKS = /^(lint|typecheck|test|test:unit|test:harness|test:e2e|format:check)$/;

function reviewerAllows(seg) {
  const a = seg.argv;
  if (seg.wrappers.some((w) => ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'env', 'sudo', 'doas', 'xargs', 'exec', 'nohup'].includes(w)))
    return false;
  // Assignments: only harmless ones (PATH for the right node version, colors, CI).
  if (seg.assigns.some((x) => !/^(PATH|CI|FORCE_COLOR|NO_COLOR|TZ|LANG|LC_ALL)=/.test(x))) return false;
  // Flags that write files or run external commands.
  if (a.some((x) => /^(--fix|--write|--update.*|--test-update-snapshots|--pre(=|$)|--output(=|$)|--open-files-in-pager.*|-O$)/.test(x)))
    return false;
  // `-u`/`-o` write only for test/lint runners and some utilities; `sort -u`, `grep -o` only read.
  const runner = ['pnpm', 'npm', 'npx', 'node', 'jest', 'vitest', 'turbo', 'eslint', 'prettier'].includes(base(a[0] ?? ''));
  if (runner && a.some((x) => x === '-u' || x === '-o')) return false;
  for (const r of seg.redirects) {
    // `2>&1`, `>&2` duplicate descriptors, they do not write to a file.
    const okFd =
      (r.op.endsWith('&') && /^\d+$|^-$/.test(r.target)) || /^&\d*$/.test(r.target) || r.target === '/dev/null' || r.op.startsWith('<');
    if (!okFd) return false;
  }
  if (!a.length) return true;
  const b = base(a[0]);
  if (b === 'git' && parseGit(a).configs.length) return false;
  if (b === 'sort' && a.some((x) => /^-[a-zA-Z]*o|^--output/.test(x))) return false;
  if (b === 'uniq' && a.slice(1).filter((x) => !x.startsWith('-')).length > 1) return false;
  if (b === 'tree' && a.includes('-o')) return false;
  if (b === 'git') {
    const { sub, args } = parseGit(a);
    if (REVIEWER_GIT.has(sub)) return !args.some((x) => x === '--output' || x.startsWith('--output='));
    if (sub === 'branch') return args.every((x) => /^(-a|-r|-v|-vv|--list|--show-current|--contains|--merged|--no-merged|--all|--remotes)$/.test(x) || !x.startsWith('-') && args.includes('--list'));
    if (sub === 'remote') return args.length === 0 || args.every((x) => x === '-v');
    return false;
  }
  if (b === 'find') return !a.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(x));
  if (b === 'sed') return a.includes('-n') && !a.some((x) => /^-[a-zA-Z]*i|^--in-place/.test(x)) && !a.slice(1).some((x) => !x.startsWith('-') && /(^|[;}\s\d/$])[wW](\s|$)/.test(x));
  if (REVIEWER_CMDS.has(b)) return true;
  if (b === 'node') {
    if (a[1] === '--test' || a[1] === '-v' || a[1] === '--version') return true;
    // The harness tracker: read-only commands only (render without --out prints to stdout).
    if (/(^|\/)scripts\/harness\/tasks\.mjs$/.test(norm(a[1] ?? '')))
      return ['validate', 'graph', 'ready', 'owner', 'check-diff', 'render'].includes(a[2]) && !a.includes('--out');
    if (/(^|\/)scripts\/harness\/usage\.mjs$/.test(norm(a[1] ?? ''))) return true;
    return false;
  }
  if (b === 'corepack') return false;
  if (b === 'pnpm' || b === 'npm') {
    const rest = [];
    for (let i = 1; i < a.length; i += 1) {
      const x = a[i];
      if (x === '--filter' || x === '-F') {
        i += 1;
        continue;
      }
      if (x.startsWith('--filter=') || ['-r', '--recursive', '--if-present', '-s', '--silent'].includes(x)) continue;
      rest.push(x);
    }
    if (rest[0] === 'run') rest.shift();
    if (rest[0] === 'turbo') return rest[1] === 'run' && rest.slice(2).every((x) => x.startsWith('-') || REVIEWER_CHECKS.test(x));
    // `-u`/`--update*` of jest/vitest rewrites snapshots.
    return rest.length >= 1 && REVIEWER_CHECKS.test(rest[0]) && !rest.some((x) => /^(-u|--update.*|--write)$/.test(x));
  }
  if (b === 'turbo') return a[1] === 'run' && a.slice(2).every((x) => x.startsWith('-') || REVIEWER_CHECKS.test(x));
  // jest/vitest directly (`npx jest --config test/jest-e2e.json safe-env`) — without updating snapshots.
  if (b === 'jest' || b === 'vitest') return !a.some((x) => /^(-u|--updateSnapshot|--update|-w|--watch.*)$/.test(x));
  if (b === 'gh') return ['pr', 'run'].includes(a[1]) && ['view', 'diff', 'checks', 'list'].includes(a[2]);
  return false;
}

// ---------------------------------------------------------------- main

function pick(results) {
  let best = { decision: 'allow', rule: null, reason: '' };
  for (const r of results) {
    if (!r) continue;
    const [decision, rule, reason] = r;
    if (RANK[decision] > RANK[best.decision]) best = { decision, rule, reason };
  }
  // all matched rules: the winner must not hide the others (askMode "allow" treats some of them differently)
  return { ...best, rules: [...new Set(results.filter(Boolean).map((r) => r[1]))] };
}

const REMOTE_SHELL = new Set(['ssh', 'scp', 'sftp', 'sshpass', 'mosh', 'autossh']);
const DB_WORDS = /(^|:)(db:migrate|db:seed|migrate|seed)|sequelize|^psql$|^pg_dump/;

function checkBash(command, input, opts) {
  const results = [];
  const isPs = input.tool_name === 'PowerShell';
  const parsed = isPs ? analyzePowerShell(command) : analyze(command);
  // `powershell -Command ...` / `cmd /c ...` / `wsl ...` started from bash: in place, so that a later `cd` does not affect them
  if (!isPs) {
    parsed.segments = parsed.segments.flatMap((seg) => {
      const inner = expandWindowsShell(seg.argv);
      parsed.tooDeep ||= inner.tooDeep;
      return [seg, ...inner.segments];
    });
  }
  if (isPs && isReviewerAgent(input)) results.push(['deny', 'G-REVIEWER', 'the reviewer is read-only: PowerShell is not allowed']);
  if (parsed.tooDeep) results.push(['deny', 'G-FAIL', 'command nesting is too deep — cannot be parsed']);
  const projectDir = norm(opts.projectDir || process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  let dir = norm(input.cwd || projectDir);
  const isReviewer = isReviewerAgent(input);
  const shellEnv = { prod: false, pghost: null, git: [] };
  const shellVars = new Map(); // NAME -> value (trusted) or null (unknown), for `cd "$NAME"`
  let leadingAssigns = true; // still in the plain assignments that open the command
  const homeRebound = /(^|[\s;&|(])HOME=/.test(String(command)) || varRebound(command, 'HOME'); // HOME=/x; rm -rf ~/y
  let prevSecret = false;
  let prevWords = [];

  for (const seg of parsed.segments) {
    const a = seg.argv;
    const b = base(a[0] ?? '');

    if (isReviewer && !reviewerAllows(seg))
      results.push(['deny', 'G-REVIEWER', `the reviewer is read-only: "${b || 'redirect'}" is not allowed`]);

    // secrets
    const hits = secretScanWords(seg, b).flatMap((w) => secretPieces(w, dir));
    if (INTERPRETERS.has(b)) hits.push(...seg.heredocs.flatMap((h) => secretPieces(h.body ?? '', dir)));
    const dump = secretDump(seg, b);
    if (dump) results.push(dump);
    if (hits.length)
      results.push(['deny', 'G-SECRET', `the command touches a secret file (${hits[0].split('/').pop()}) — secret values are not available to agents`]);
    const rg = recursiveGrepOverSecrets(seg, b, dir);
    if (rg) results.push(rg);

    // The command name is computed dynamically (`X=ss; ${X}h host`, `$CMD`, `s?h`, `xargs -I{} {}`) — rules
    // keyed on the program name would not see it. Arguments with `$` are not affected: only argv[0] after unwrap is checked.
    if (seg.replacedName || (a.length && !seg.expression && a[0] !== '[' && a[0] !== '[[' && /[$`*?[{]/.test(a[0])))
      results.push(['ask', 'G-INDIRECT', 'the command is computed dynamically — the guard cannot check it']);
    if (seg.shellFromPipe) results.push(['ask', 'G-INDIRECT', 'commands piped into a shell — only with confirmation']);
    if (seg.dynamicCode) results.push(['ask', 'G-INDIRECT', 'code obtained at run time (<(...), $(...)) — only with confirmation']);
    if (seg.pipedFrom && seg.viaXargs && prevSecret)
      results.push(['deny', 'G-SECRET', 'a secret file name is passed through xargs — secret values are not available to agents']);
    if (seg.pipedFrom && INTERPRETERS.has(b) && !a.slice(1).some((x) => !x.startsWith('-') && x !== '-') && prevWords.some((w) => String(w).split(/['"`\s(),;=]+/).some((x) => isHarnessPath(x, dir))))
      results.push(['ask', 'G-HARNESS', 'code piped into an interpreter mentions the harness configuration — only with confirmation']);
    prevWords = seg.pipedFrom ? [...prevWords, ...a] : [...a];
    prevSecret = [...a, ...seg.assigns].flatMap((w) => secretPieces(w, dir)).length > 0 || (seg.pipedFrom && prevSecret && !a.length);
    results.push(checkHarnessEnv(seg, b, input));
    results.push(checkPatch(seg, b, dir));
    if (seg.evalUsed) results.push(['ask', 'G-INDIRECT', 'eval — only with confirmation']);
    if (b === 'base64' && a.some((x) => x === '-d' || x === '--decode' || x === '-D') && parsed.segments.some((s) => s.pipedFrom))
      results.push(['ask', 'G-INDIRECT', 'base64 decoding into a pipe — only with confirmation']);

    // guard.remoteShellMain (owner decision 2027-01-01): the main session may use ssh/scp; subagents never.
    if (REMOTE_SHELL.has(b) && (input.agent_id || CFG.guard?.remoteShellMain !== true)) results.push(['deny', 'G-REMOTE', `${b}: remote server access is forbidden here (subagents always; the main session unless guard.remoteShellMain) — the project owner or the orchestrator runs it`]);
    if (b === 'rsync' && a.slice(1).some((x) => !x.startsWith('-') && /^[^/\s]+:/.test(x) && !/^[A-Za-z]:[\\/]/.test(x)))
      results.push(['deny', 'G-REMOTE', 'rsync to a remote host is forbidden']);
    if (b === 'export' && a.some((x) => /^DOCKER_HOST=ssh:/.test(x))) results.push(['deny', 'G-REMOTE', 'DOCKER_HOST=ssh:// is forbidden']);

    if (b === 'docker' || b === 'docker-compose' || b === 'podman') results.push(...checkDocker(a, seg.assigns));
    if (CFG.docker.protectSharedContainers && (b === 'pnpm' || b === 'npm' || b === 'yarn') && a.some((x) => x === 'docker:down'))
      results.push(['deny', 'G-SHARED-DOCKER', 'docker:down stops shared containers']);

    if (['psql', 'pg_dump', 'pg_restore', 'pg_dumpall'].includes(b)) {
      const host = pgHost(a);
      if ((host !== null && !LOCAL_HOSTS.has(host)) || prodHit(a))
        results.push(['deny', 'G-PROD', `${b} to a non-local database (${host ?? 'production'}) is forbidden`]);
    }
    const exported = b === 'export' ? a.slice(1) : a.length === 0 ? seg.assigns : [];
    for (const x of exported) {
      if (/^GIT_/.test(x)) shellEnv.git.push(x);
      if (prodEnvWord(x)) shellEnv.prod = true;
      const m = /^PGHOST=["']?([^"']*)/.exec(x);
      if (m) shellEnv.pghost = m[1];
    }
    const prodEnv = shellEnv.prod || seg.assigns.some(prodEnvWord);
    if (prodEnv && a.some((x) => DB_WORDS.test(x)))
      results.push(['deny', 'G-PROD', 'database operations in a production environment are forbidden']);
    const pghost = seg.assigns.map((x) => /^PGHOST=["']?([^"']*)/.exec(x)?.[1]).find((x) => x !== undefined) ?? shellEnv.pghost;
    if (['psql', 'pg_dump', 'pg_restore', 'pg_dumpall'].includes(b) && pghost !== null && !LOCAL_HOSTS.has(pghost))
      results.push(['deny', 'G-PROD', `${b} to a non-local database (PGHOST=${pghost}) is forbidden`]);
    // Production server directories: absent locally, production on the server — any command except printing text.
    const gitSub = b === 'git' ? parseGit(a).sub : '';
    const gitRemoteOp = ['push', 'pull', 'fetch', 'clone', 'remote', 'ls-remote'].includes(gitSub);
    // Production directories as an operand (ls/cat/cd/...); a grep pattern, message texts and echo are not operands.
    const operands = PRINTERS.has(b) || GREPS.has(b) || b === 'git' || b === 'gh' ? secretScanWords(seg, b) : [...a, ...seg.redirects.map((r) => r.target)];
    if (!(b === 'git' && !gitRemoteOp) && operands.some((x) => isProdPath(norm(x))))
      results.push(['deny', 'G-PROD', `operations on production server paths (${CFG.production.serverPaths.join(', ')}) are forbidden`]);
    else if (!VIEWERS.has(b) && !['docker', 'docker-compose', 'podman'].includes(b) && !(b === 'git' && !['push', 'pull', 'fetch', 'clone', 'remote'].includes(parseGit(a).sub)) && prodHit(a))
      results.push(['deny', 'G-PROD', 'a command touching production infrastructure (production compose file, container, network) is forbidden']);
    else if (b === 'git' && gitRemoteOp && prodHit(a)) results.push(['deny', 'G-PROD', 'a git operation with a production server is forbidden']);

    results.push(checkHttp(a));
    results.push(checkGh(a));
    results.push(checkInstall(a, seg.wrappers));
    results.push(...checkRm(a, dir, projectDir));

    if (writeTargets(seg).some((t) => isHarnessTarget(t, dir)))
      results.push(['ask', 'G-HARNESS', 'changing the harness configuration (.claude/settings, hooks, agents) — only with confirmation']);
    // the release of worktree claims belongs to the orchestrator, in any spelling of the script; reading the file is fine
    if (runsClaimsScript(a, b, seg.redirects))
      results.push(['ask', 'G-HARNESS', 'worktree claims are released by the orchestrator only — only with confirmation']);

    if (b === 'git') {
      const { out, sub, effDir } = checkGit(a, dir, seg.viaXargs, [...seg.assigns, ...shellEnv.git]);
      results.push(...out);
      // removing or moving a worktree destroys another agent's work and frees its claim
      if (sub === 'worktree' && input.agent_id && a.some((x) => ['remove', 'move', 'prune'].includes(x)))
        results.push(['deny', 'G-WORKTREE', 'subagents may not remove, move or prune worktrees — the orchestrator does it']);
      // `worktree add --force` checks out a branch already checked out elsewhere, or reuses a registered path
      if (sub === 'worktree' && input.agent_id && a.includes('add') && a.some((x) => /^--f(o(r(c(e)?)?)?)?$/.test(x) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(x)))
        results.push(['deny', 'G-WORKTREE', 'subagents may not run git worktree add --force']);
      // `git clean -x/-X` removes ignored files, among them the harness state (.claude/state: gate result, worktree claims)
      if (sub === 'clean' && a.some((x) => /^-[a-zA-Z]*[xX]/.test(x)))
        results.push(['ask', 'G-HARNESS', 'git clean -x/-X removes ignored files, among them the harness state (.claude/state) — only with confirmation']);
      if (GIT_MUTATING.has(sub) && sub !== 'push') {
        const r = checkForeignWorktree({ ...input, cwd: dir }, effDir, `git ${sub}`);
        if (r) results.push(r);
      }
    }
    for (const t of writeTargets(seg)) {
      const r = checkForeignWorktree({ ...input, cwd: dir }, resolveFrom(dir, t), 'write');
      if (r) results.push(r);
    }
    for (const t of destructiveTargets(seg)) results.push(checkContainedWorktree(input, dir, t, homeRebound));

    // Variables for `cd "$W"`: only plain assignments that open the command (before any other segment, at top level, not piped)
    // and are made once are trusted; anything later, repeated, conditional or exported/read/looped makes the variable unknown.
    const pureAssign = !seg.argv.length && seg.depth === 0 && !seg.pipedFrom;
    for (const x of seg.assigns) {
      const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(x);
      if (!m) continue;
      const ok = pureAssign && leadingAssigns && !shellVars.has(m[1]) && !/[$`]/.test(m[2]);
      shellVars.set(m[1], ok ? m[2].replace(/^(["'])(.*)\1$/s, '$2') : null);
    }
    if (!pureAssign) leadingAssigns = false;
    if ((b === 'cd' || b === 'pushd' || b === 'popd') && !(b === 'pushd' && a.includes('-n'))) { // pushd -n only adds to the stack
      // a bare `cd` goes home
      const target = b === 'popd' ? '-' : (cdTarget(a.slice(1), b === 'pushd') ?? (b === 'cd' ? '~' : null));
      if (target !== null) {
        // `cd "$W"`: a variable trusted above is resolved; HOME, PWD and the project directory are known unless the command
        // (re)binds them (HOME=/x; cd ~); anything else is unknown.
        const rebound = (name) => shellVars.has(name) || varRebound(command, name) || new RegExp(`(^|[\\s;&|(])${name}=`).test(String(command));
        const known = (name) => {
          if (['HOME', 'PWD', 'CLAUDE_PROJECT_DIR'].includes(name) && rebound(name)) return null;
          if (name === 'HOME') return norm(os.homedir());
          if (name === 'PWD') return dir;
          if (name === 'CLAUDE_PROJECT_DIR') return projectDir;
          if (!shellVars.has(name) || shellVars.get(name) === null) return null;
          return varRebound(command, name) ? null : shellVars.get(name);
        };
        const tilde = /^~(\/|$)/.test(target) ? (known('HOME') === null ? '$HOME' : null) : null; // ~ with a rebound HOME is unknown
        const word = (tilde ? '$HOME' : localUnc(norm(target))).replace(/\$\{(\w+)\}|\$(\w+)/g, (all, x, y) => known(x ?? y) ?? all);
        const viaCdpath = !/^([./~]|[A-Za-z]:)/.test(word) && /\bCDPATH\b/.test(`${command} ${process.env.CDPATH ? 'CDPATH' : ''}`);
        if (/[$`]/.test(word) || word === '-' || /^[+-]\d+$/.test(word) || viaCdpath || isRemoteUnc(word)) {
          // the directory stack, CDPATH, an unknown variable or a network path: the guard no longer knows the directory
          if (input.agent_id) results.push(['deny', 'G-WORKTREE', `${b} "${target}": the target directory cannot be resolved`]);
        } else {
          // Subsequent segments run in the new directory (approximately).
          if (isSecretPath(norm(word).replace(/\/*$/, '/x'))) results.push(['deny', 'G-SECRET', 'changing into a directory of secrets']);
          const next = resolveFrom(dir, word);
          const r = checkForeignWorktree({ ...input, cwd: dir }, next, 'cd');
          if (r && input.agent_id) results.push(r);
          dir = next;
        }
      } else if (b === 'pushd' && input.agent_id) {
        results.push(['deny', 'G-WORKTREE', 'pushd without a directory swaps the directory stack — the guard cannot follow it']);
      }
    }
  }
  return results;
}

export function isReviewerAgent(input) {
  const t = String(input?.agent_type ?? '');
  return t === C.reviewerType || t.endsWith(`:${C.reviewerType}`);
}

const FILE_TOOLS_WRITE = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

export function evaluate(input, opts = {}) {
  // Config: explicit opts.config, else loaded per call (throws on an invalid file → the guard denies with G-FAIL).
  const ov = overridePath();
  setConfig(opts.config ?? loadConfig({ projectDir: opts.projectDir }).config, ov && path.isAbsolute(ov) ? realish(ov) : null);
  if (!input || typeof input !== 'object' || typeof input.tool_name !== 'string' || !input.tool_name)
    return { decision: 'deny', rule: 'G-FAIL', reason: 'guard: malformed hook input — call blocked' };
  const tool = input.tool_name;
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = norm(input.cwd || opts.projectDir || process.cwd());
  const results = [];
  CLAIM_CTX.pending = [];
  CLAIM_CTX.project = realish(norm(opts.projectDir || process.env.CLAUDE_PROJECT_DIR || cwd));

  // claude.ai connectors (Gmail, Calendar, Drive ...) are disabled in the project — the hook also sees MCP tools.
  if (tool.startsWith('mcp__claude_ai_'))
    return { decision: 'deny', rule: 'G-CONNECTOR', reason: 'claude.ai connectors are disabled in this project (disableClaudeAiConnectors)' };

  if (tool === 'Bash' || tool === 'PowerShell' || (tool === 'Monitor' && ti.command !== undefined)) {
    if (typeof ti.command !== 'string')
      return { decision: 'deny', rule: 'G-FAIL', reason: 'guard: the command has no text — call blocked' };
    results.push(...checkBash(ti.command, input, opts));
  }

  const filePath = ti.file_path ?? ti.notebook_path ?? null;
  if (FILE_TOOLS_WRITE.has(tool)) {
    if (isReviewerAgent(input)) results.push(['deny', 'G-REVIEWER', 'the reviewer does not modify files']);
    if (filePath) {
      const abs = resolveFrom(cwd, filePath);
      if (isSecretPath(filePath)) results.push(['deny', 'G-SECRET', 'writing to a secret file is forbidden']);
      if (isHarnessPath(abs)) results.push(['ask', 'G-HARNESS', 'changing the harness configuration — only with confirmation']);
      results.push(checkForeignWorktree(input, abs, 'file edit'));
    }
  }
  if (tool === 'Read' && filePath && isSecretPath(filePath))
    results.push(['deny', 'G-SECRET', 'reading a secret file is forbidden — secret values are not available to agents']);
  if (tool === 'Grep' || tool === 'Glob') {
    for (const v of [ti.path, ti.glob, ti.pattern && tool === 'Glob' ? ti.pattern : null]) {
      if (v && (isSecretPath(v) || isSecretGlob(v))) results.push(['deny', 'G-SECRET', 'searching secret files is forbidden']);
    }
  }
  const res = pick(results);
  // claims are written by the guard process only when the call is let through (guard.mjs, commitClaims)
  return { ...res, claims: res.decision === 'deny' ? [] : CLAIM_CTX.pending };
}
