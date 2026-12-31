// Read-only dry run of a fresh public tree. Never prints file contents, only rules, paths and line numbers.
// node docs/open-source/candidate.mjs [HEAD|hash] [--manifest] [--export <empty dir outside every checkout>]
// Excluded blobs are never read. Exit 1 on any finding, unclassified path or credential-shaped name.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Fail closed: credential-shaped names go first, then the private areas, then the allow-list.
// A path that matches none of them is 'unclassified' and stays out until a rule names it.
export const exclusions = [
  // Mirrors `suspicious` in audit.mjs, plus key stores, local databases and client credential files.
  [/(?:^|\/)(?:\.env(?!\.example$)(?:\.[^/]*)?|id_(?:rsa|ed25519|ecdsa|dsa)|[^/]*\.(?:pem|p12|pfx|key|jks|keystore|ppk|kdbx|sqlite3?|db)|environment|credentials\.json|google-services\.json|GoogleService-Info\.plist|\.netrc|\.pgpass)$/i, 'credential-file'],
  [/^design_handoffs\//, 'private-handoff'],
  [/^(?:\.claude|scripts\/harness)\//, 'agent-harness'],
  [/^(?:CLAUDE|AGENTS|GEMINI)\.md$/, 'agent-instructions'],
  [/^\.github\/workflows\/(?:harness|claude-review)\.yml$/, 'agent-harness'],
  [/^TASKS\.md$/, 'tracker-snapshot'],
  [/^docs\/(?:(?:STATUS|DECISIONS|OWNER_QUESTIONS|MINORS|COVERAGE|DEPENDENCIES)\.md|handoff\/)/, 'internal-notes'],
  [/^docs\/security\//, 'internal-security-review'],
  // Notices, distribution tests and the object scanner named in CONTRIBUTING.md ship.
  // The review log and this dry run, which lists the private paths, stay private.
  [/^docs\/open-source\/(?:README\.md|candidate(?:\.test)?\.mjs)$/, 'prepublication-review'],
];
export const allowed = [
  /^(?:apps|packages|infra|terraform|e2e|\.github|scripts\/operator)\//,
  /^(?:\.env\.example|\.gitattributes|\.gitignore|\.npmrc|\.nvmrc|\.prettierignore|\.prettierrc\.json|CODE_OF_CONDUCT\.md|CONTRIBUTING\.md|LICENSE|README\.md|SECURITY\.md|dev\.compose\.yml|eslint\.config\.mjs|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.base\.json|turbo\.json|vitest\.workspace\.ts)$/,
  /^docs\/open-source\/(?:Inter-LICENSE\.txt|Phosphor-LICENSE\.txt|audit\.mjs|audit\.test\.mjs|dependencies\.test\.mjs|license\.test\.mjs)$/,
];
// Null means the path ships.
export const classify = (path) =>
  exclusions.find(([pattern]) => pattern.test(path))?.[1] ?? (allowed.some((pattern) => pattern.test(path)) ? null : 'unclassified');

// A public tree must not point at the files it leaves out.
const excludedTargets = /design_handoffs?|\.claude\/|scripts\/harness|\b(?:CLAUDE|AGENTS|GEMINI|TASKS)\.md|docs\/(?:STATUS|DECISIONS|OWNER_QUESTIONS|MINORS|COVERAGE|DEPENDENCIES)\.md|docs\/(?:handoff|security)\/|docs\/open-source\/(?:README\.md|candidate)/;
const exampleDomain = /(?:^|\.)(?:example(?:\.(?:com|org|net|ru))?|invalid|test|localhost|local)$/i;
const isPrivateIpv4 = ([a, b, c]) => a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
  (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
// Unspecified, loopback and mapped (first hextet 0), link-local, unique local, multicast and the
// documentation prefixes 2001:db8::/32 and 3fff::/20 are not public. Everything else is reported.
const isPublicIpv6 = (address) => {
  const [first = '', second = ''] = address.toLowerCase().split('::')[0].split(':');
  const a = parseInt(first || '0', 16), b = parseInt(second || '0', 16);
  return !(a === 0 || (a >= 0xfc00 && a <= 0xfdff) || (a >= 0xfe80 && a <= 0xfebf) || a >= 0xff00 ||
    (a === 0x2001 && b === 0xdb8) || (a === 0x3fff && b <= 0x0fff));
};
export const reviewRules = [
  ['email', /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g, (m) => !exampleDomain.test(m[1])],
  ['public-ipv4', /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g, (m) => {
    const octets = m.slice(1, 5).map(Number);
    return octets.every((n) => n <= 255) && !isPrivateIpv4(octets);
  }],
  ['public-ipv6', /(?<![\w:.])[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*(?![\w:])/g, (m) => isIPv6(m[0]) && isPublicIpv6(m[0])],
  ['home-path', /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`]+|(?<![\w.])\/(?:home|Users)\/[A-Za-z0-9._-]+/g, () => true],
  ['excluded-reference', new RegExp(excludedTargets.source, 'g'), () => true],
];

// Returns rule, line pairs for a text. Matched values never leave this function.
export function review(text) {
  const findings = [];
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    for (const [rule, pattern, keep] of reviewRules) {
      for (const match of line.matchAll(pattern)) if (keep(match)) { findings.push([rule, i + 1]); break; }
    }
  }
  return findings;
}

// PNG text and EXIF chunks, JPEG EXIF segments.
export function imageMetadata(body) {
  if (body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    for (let pos = 8; pos + 8 <= body.length;) {
      const type = body.toString('latin1', pos + 4, pos + 8);
      if (['tEXt', 'zTXt', 'iTXt', 'eXIf'].includes(type)) return true;
      pos += 12 + body.readUInt32BE(pos);
    }
    return false;
  }
  return body[0] === 0xff && body[1] === 0xd8 && body.includes(Buffer.from('Exif\0\0', 'latin1'));
}

const git = (args, input) => execFileSync('git', args, { input, maxBuffer: 1024 * 1024 * 1024 });

export function readBlobs(ids) {
  const out = git(['cat-file', '--batch'], ids.join('\n') + '\n');
  const bodies = [];
  let pos = 0;
  for (const id of ids) {
    const end = out.indexOf(10, pos);
    const [oid, type, size] = out.toString('latin1', pos, end).split(' ');
    if (oid !== id || type !== 'blob') throw Error('Unexpected object in batch');
    bodies.push(out.subarray(end + 1, end + 1 + Number(size)));
    pos = end + 2 + Number(size);
  }
  if (pos !== out.length) throw Error('Incomplete batch');
  return bodies;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, name === '--export' ? 2 : 1)[1] ?? true; };
  const manifest = flag('--manifest');
  const target = flag('--export');
  const ref = args[0] ?? 'HEAD';
  if (!/^(HEAD|[0-9a-f]{7,40})$/.test(ref) || args.length > 1 || target === true) throw Error('Usage: candidate.mjs [HEAD|hash] [--manifest] [--export dir]');
  const commit = git(['rev-parse', '--verify', ref + '^{commit}']).toString().trim();
  const root = git(['rev-parse', '--show-toplevel']).toString().trim();
  if (target) {
    const dir = resolve(target);
    // Compare real paths: a short or differently cased temp path must not slip past the check.
    let base = dir;
    while (!existsSync(base)) base = dirname(base);
    const real = join(realpathSync.native(base), relative(base, dir));
    // Every checkout of this repository counts: the main one and each linked worktree.
    const checkouts = git(['worktree', 'list', '--porcelain']).toString('utf8').split('\n')
      .filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9));
    for (const checkout of [root, ...checkouts].filter(existsSync)) {
      const rel = relative(realpathSync.native(checkout), real);
      if (!(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))) throw Error('Export must be outside every checkout of the repository');
    }
    if (existsSync(dir) && readdirSync(dir).length) throw Error('Export directory is not empty');
  }
  const entries = git(['ls-tree', '-r', '-z', '--full-tree', commit]).toString('utf8').split('\0').filter(Boolean).map((line) => {
    const [meta, path] = line.split('\t');
    const [mode, type, id] = meta.split(' ');
    if (type !== 'blob' || mode === '120000') throw Error('Unsupported tree entry: ' + mode + ' ' + type);
    return { mode, id, path, reason: classify(path) };
  });
  const included = entries.filter((e) => !e.reason);
  const bodies = readBlobs(included.map((e) => e.id));
  const byReason = {}, byRule = {};
  let bytes = 0, media = 0, nulText = 0, exported = 0;
  for (const e of entries) if (e.reason) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  for (const [i, e] of included.entries()) {
    const body = bodies[i];
    bytes += body.length;
    if (manifest) console.log('include', e.path);
    // Only known media skip the text rules. Any other body with a NUL is still read as text.
    const isMedia = /\.(?:png|jpe?g|webp|gif|ico|woff2?|ttf|otf)$/i.test(e.path);
    if (!isMedia && body.includes(0)) nulText++;
    const findings = isMedia ? (media++, imageMetadata(body) ? [['image-metadata', 0]] : []) : review(body.toString('utf8'));
    for (const [rule, line] of findings) {
      byRule[rule] = (byRule[rule] ?? 0) + 1;
      console.log('review', rule, e.path + ':' + line);
    }
    if (target) {
      const file = join(resolve(target), e.path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body, { mode: e.mode === '100755' ? 0o755 : 0o644 });
      exported++;
    }
  }
  // Unclassified and credential-shaped paths are always listed: a new name needs a decision.
  for (const e of entries) if (e.reason && (manifest || e.reason === 'unclassified' || e.reason === 'credential-file')) console.log('exclude', e.reason, e.path);
  console.log({ commit, entries: entries.length, included: included.length, excluded: entries.length - included.length, exported, bytes, media, nulText, byReason, byRule });
  if (Object.keys(byRule).length || byReason.unclassified || byReason['credential-file']) process.exitCode = 1;
}
