#!/usr/bin/env node
// Worktree claims of subagents (rule G-WORKTREE of the guard), for the orchestrator:
//   node scripts/harness/worktree-claims.mjs list
//   node scripts/harness/worktree-claims.mjs release <worktree path>   (before another agent takes over the task)
// The claims live in <main checkout>/.claude/state/worktree-claims.json (git-ignored). Subagents may not run this: the guard
// treats any call that names this script as a harness change (G-HARNESS), which it denies to subagents.
// The repository is the one this script belongs to, not the current directory.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAIMS_FILE, readClaims, withClaimsLock } from '../../.claude/hooks/lib/policy.mjs';

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
const same = (a, b) => (process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b));

// --repo <path> only for the harness tests; by default the repository of this script
const repoAt = process.argv.indexOf('--repo');
const repoArg = repoAt > 1 ? process.argv.splice(repoAt, 2)[1] : null;

function mainCheckout() {
  const own = repoArg ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const out = execFileSync('git', ['-C', own, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const first = out.split('\n').find((l) => l.startsWith('worktree '));
  if (!first) throw new Error('not inside a git repository');
  return fs.realpathSync.native(first.slice(9));
}

const [cmd, target] = process.argv.slice(2);
const main = mainCheckout();
if (cmd === 'list') {
  const read = readClaims(main);
  if (!read.ok) {
    console.error(`unreadable: ${path.join(main, CLAIMS_FILE)}`);
    process.exit(1);
  }
  const rows = Object.entries(read.claims);
  if (!rows.length) console.log('no claims');
  for (const [wt, agent] of rows) console.log(`${agent}\t${wt}`);
} else if (cmd === 'release' && target) {
  const wanted = fs.existsSync(target) ? fs.realpathSync.native(target) : target;
  let removed = null;
  withClaimsLock(main, (file) => {
    const read = readClaims(main);
    if (!read.ok) throw new Error(`unreadable: ${file}`);
    const claims = { ...read.claims };
    for (const wt of Object.keys(claims)) if (same(wt, wanted)) {
      removed = `${claims[wt]}\t${wt}`;
      delete claims[wt];
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(claims, null, 2)}\n`);
    fs.renameSync(tmp, file);
  });
  console.log(removed ? `released ${removed}` : `no claim for ${wanted}`);
} else {
  console.error('usage: worktree-claims.mjs list | release <worktree path>');
  process.exit(2);
}
