#!/usr/bin/env node
// The former client name must not come back (DZ-44, T-567). The rule never spells it: it keeps sha256 hashes of the
// lowercase word (Latin and Cyrillic) and compares them with every lowercase window of the same length inside each
// run of letters, so CamelCase, glued and dotted forms are caught too. Tracked files only; design_handoffs is excluded.
// Prints the files with a hit and their counts, never the matched text. Exit 1 on a hit, 2 when git cannot be read.
//
// Usage: node scripts/ci/name-guard.mjs [--root <dir>]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** sha256 hex of each forbidden lowercase word, with its length in code points. */
export const FORBIDDEN = [
  { length: 5, sha256: '0da6eb648845a109e6c621209b6ef14613590981f06b45314162ccac13f78e12' },
  { length: 5, sha256: 'a93418b47295a5fdea737bc2048eed6cf97d0638c2ece7eeae55870b96f80ddc' },
];

/** Paths (prefixes, forward slashes) that are not scanned. */
export const EXCLUDED = ['design_handoffs/'];

const HASHES = new Set(FORBIDDEN.map((f) => f.sha256));
const LENGTHS = [...new Set(FORBIDDEN.map((f) => f.length))];
const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Verdict per distinct letter run: the same runs repeat across files, each is hashed once. */
const seen = new Map();
function runHits(run) {
  let hit = seen.get(run);
  if (hit !== undefined) return hit;
  hit = false;
  const chars = [...run];
  for (const len of LENGTHS) {
    for (let i = 0; !hit && i + len <= chars.length; i += 1) hit = HASHES.has(sha(chars.slice(i, i + len).join('')));
  }
  seen.set(run, hit);
  return hit;
}

/** Number of letter runs in the text that contain a forbidden word (case-insensitive). */
export function countHits(text) {
  let n = 0;
  for (const m of text.toLowerCase().matchAll(/\p{L}+/gu)) if (runHits(m[0])) n += 1;
  return n;
}

/** A file is binary when its first 8000 bytes hold a NUL byte (the rule git uses). */
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/** Tracked files of the repository at root, minus the excluded prefixes. */
export function trackedFiles(root) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${(r.stderr || '').trim() || `exit ${String(r.status)}`}`);
  return r.stdout.split('\0').filter((p) => p && !EXCLUDED.some((x) => p.startsWith(x)));
}

/** [{ file, hits }] for every scanned file with a hit, sorted by path. */
export function scan(root, files = trackedFiles(root)) {
  const found = [];
  for (const file of files) {
    let buf;
    try {
      buf = readFileSync(join(root, file));
    } catch {
      continue; // deleted in the working tree: nothing to ship
    }
    if (isBinary(buf)) continue;
    const hits = countHits(buf.toString('utf8'));
    if (hits > 0) found.push({ file, hits });
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

function main(argv) {
  const at = argv.indexOf('--root');
  const root = resolve(at >= 0 && argv[at + 1] ? argv[at + 1] : process.cwd());
  let found;
  try {
    found = scan(root);
  } catch (e) {
    console.error(`name-guard: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  if (found.length === 0) {
    console.log('name-guard: OK, the former client name is not in tracked files');
    return 0;
  }
  console.error(`name-guard: the former client name is back in ${String(found.length)} file(s):`);
  for (const f of found) console.error(`  ${f.file} (${String(f.hits)})`);
  console.error('Replace it with the neutral examples (Company, company.io; see docs/DECISIONS.md, 2026-12-31).');
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
