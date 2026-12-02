#!/usr/bin/env node
// Worktree claims of subagents (rule G-WORKTREE of the guard), for the orchestrator:
//   node scripts/harness/worktree-claims.mjs list
//   node scripts/harness/worktree-claims.mjs release <worktree path>   (before another agent takes over the task)
// The claims live in <main checkout>/.claude/state/worktree-claims.json (git-ignored). Subagents may not run this: the guard
// refuses them every change of the harness state.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLAIMS_FILE, readClaims, withClaimsLock } from '../../.claude/hooks/lib/policy.mjs';

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
const same = (a, b) => (process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b));

function mainCheckout() {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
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
