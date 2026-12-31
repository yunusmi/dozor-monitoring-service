import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classify, imageMetadata, review } from './candidate.mjs';

const script = fileURLToPath(new URL('./candidate.mjs', import.meta.url));

test('private handoffs, agent tooling and internal notes stay out; notices and product code ship', () => {
  for (const [path, reason] of [
    ['design_handoffs/design_handoff_dozor/README.md', 'private-handoff'],
    ['design_handoffs/dozor-brand/svg/mark-on-dark.svg', 'private-handoff'],
    ['.claude/tasks/roadmap.json', 'agent-harness'],
    ['scripts/harness/gate.mjs', 'agent-harness'],
    ['.github/workflows/claude-review.yml', 'agent-harness'],
    ['CLAUDE.md', 'agent-instructions'],
    ['TASKS.md', 'tracker-snapshot'],
    ['docs/STATUS.md', 'internal-notes'],
    ['docs/handoff/web-ui-first.md', 'internal-notes'],
    ['docs/security/review-2026-12-23.md', 'internal-security-review'],
    ['docs/open-source/README.md', 'prepublication-review'],
    ['docs/open-source/candidate.test.mjs', 'prepublication-review'],
    ['.env', 'credential-file'],
    ['.env.local', 'credential-file'],
    ['apps/api/.env.production', 'credential-file'],
    ['a/key.pem', 'credential-file'],
    ['apps/android/release.jks', 'credential-file'],
    ['packages/database/local.sqlite', 'credential-file'],
    ['infra/prod/environment', 'credential-file'],
    ['apps/android/app/google-services.json', 'credential-file'],
    ['docs/NEW.md', 'unclassified'],
    ['notes/x.md', 'unclassified'],
    ['.codex/x', 'unclassified'],
    ['NOTES.md', 'unclassified'],
    ['scripts/release.mjs', 'unclassified'],
    ['docs/open-source/new-scan.mjs', 'unclassified'],
  ]) assert.equal(classify(path), reason, path);
  for (const path of ['README.md', 'LICENSE', '.env.example', 'apps/api/.env.example', 'infra/prod/environment.example',
    'apps/android/app/google-services.json.example', 'docs/open-source/Inter-LICENSE.txt', 'docs/open-source/license.test.mjs',
    'docs/open-source/audit.mjs', 'apps/worker/src/config.ts', '.github/workflows/ci.yml', 'scripts/operator/README.md']) {
    assert.equal(classify(path), null, path);
  }
});

test('review reports rules and lines, skips example domains and non-public addresses, never returns values', () => {
  const text = [
    'a@example.com b@mail.example.test c@db.invalid',
    'owner@realmail.ru',
    '10.0.0.1 172.20.0.1 192.168.1.1 127.0.0.1 203.0.113.7 198.51.100.1 192.0.2.1 100.64.0.1',
    'server 84.201.0.9',
    'version 1.2.3.400 and 999.1.1.1',
    'C:\\Users\\someone\\repo and /home/person/x',
    'see CLAUDE.md and design_handoffs/x',
    '2001:db8::1 2001:0db8:5::7 3fff::1 fe80::1%eth0 ::1 :: ::ffff:10.0.0.1 fd00::5 ff02::1 std::vector Foo::class 12:30:45 dead:beef',
    'resolver [2606:4700:4700::1111]:53',
  ].join('\n');
  const findings = review(text);
  assert.deepEqual(findings, [['email', 2], ['public-ipv4', 4], ['home-path', 6], ['excluded-reference', 7], ['public-ipv6', 9]]);
  assert.ok(findings.flat().every((item) => typeof item === 'number' || /^[a-z0-9-]+$/.test(item)));
});

test('image metadata chunks are detected without decoding pixels', () => {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const clean = Buffer.concat([signature, chunk('IHDR', Buffer.alloc(13)), chunk('IEND', Buffer.alloc(0))]);
  const tagged = Buffer.concat([signature, chunk('IHDR', Buffer.alloc(13)), chunk('tEXt', Buffer.from('Author\0x')), chunk('IEND', Buffer.alloc(0))]);
  assert.equal(imageMetadata(clean), false);
  assert.equal(imageMetadata(tagged), true);
  assert.equal(imageMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 8, ...Buffer.from('Exif\0\0')])), true);
});

test('export writes only candidate files, byte for byte, and prints no matched values', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dozor-t500-'));
  const out = mkdtempSync(join(tmpdir(), 'dozor-t500-out-'));
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  const email = 'someone@' + 'realmail.ru';
  const files = {
    'README.md': 'Rules: [agents](CLAUDE.md)\n',
    'CLAUDE.md': 'internal\n',
    'design_handoffs/spec.md': email + '\n',
    'apps/x/a.ts': 'const support = "' + email + '";\0\n',
    'apps/x/b.ts': 'export const owner = "' + email + '";\n',
    'apps/x/logo.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]),
    'notes/x.md': email + '\n',
    '.env.local': 'TOKEN=' + email + '\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git('add', '-f', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  const result = run('HEAD', '--export', out);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(!result.stdout.includes(email));
  assert.match(result.stdout, /review excluded-reference README\.md:1/);
  assert.match(result.stdout, /review email apps\/x\/b\.ts:1/);
  // A NUL outside known media does not switch the text rules off.
  assert.match(result.stdout, /review email apps\/x\/a\.ts:1/);
  assert.match(result.stdout, /nulText: 1\b/);
  // Unclassified and credential-shaped paths are listed even without --manifest; other exclusions only with it.
  assert.match(result.stdout, /exclude unclassified notes\/x\.md/);
  assert.match(result.stdout, /exclude credential-file \.env\.local/);
  assert.doesNotMatch(result.stdout, /exclude private-handoff/);
  assert.match(result.stdout, /included: 4\b/);
  assert.match(result.stdout, /exported: 4\b/);
  const written = readdirSync(out, { recursive: true }).filter((name) => statSync(join(out, name)).isFile());
  assert.deepEqual(written.map((name) => name.replace(/\\/g, '/')).sort(), ['README.md', 'apps/x/a.ts', 'apps/x/b.ts', 'apps/x/logo.png']);
  assert.equal(readFileSync(join(out, 'apps/x/a.ts'), 'utf8'), files['apps/x/a.ts']);
  assert.match(run('HEAD', '--manifest').stdout, /exclude private-handoff design_handoffs\/spec\.md/);
  assert.match(run('HEAD', '--export', out).stderr, /not empty/);
  for (const inside of [join(cwd, 'inside'), join(cwd, '..sibling-named-dir'), cwd]) {
    assert.match(run('HEAD', '--export', inside).stderr, /outside every checkout/, inside);
  }
  // A linked worktree of the same repository is refused too, also when the scan runs elsewhere.
  const linked = cwd + '-linked';
  t.after(() => rmSync(linked, { recursive: true, force: true }));
  git('worktree', 'add', '-q', '--detach', linked);
  assert.match(run('HEAD', '--export', join(linked, 'out')).stderr, /outside every checkout/);
});
