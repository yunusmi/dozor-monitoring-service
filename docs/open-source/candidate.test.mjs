import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  ]) assert.equal(classify(path), reason, path);
  for (const path of ['README.md', 'LICENSE', 'docs/open-source/Inter-LICENSE.txt', 'docs/open-source/license.test.mjs', 'docs/open-source/audit.mjs',
    'apps/worker/src/config.ts', '.github/workflows/ci.yml', 'scripts/operator/README.md', 'apps/api/CLAUDE.md.example']) {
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
  ].join('\n');
  const findings = review(text);
  assert.deepEqual(findings, [['email', 2], ['public-ipv4', 4], ['home-path', 6], ['excluded-reference', 7]]);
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
    'src/a.ts': 'const support = "' + email + '";\0\n',
    'src/b.ts': 'export const owner = "' + email + '";\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  const result = run('HEAD', '--manifest', '--export', out);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(!result.stdout.includes(email));
  assert.match(result.stdout, /review excluded-reference README\.md:1/);
  assert.match(result.stdout, /review email src\/b\.ts:1/);
  assert.doesNotMatch(result.stdout, /review \S+ src\/a\.ts/);
  assert.match(result.stdout, /exclude private-handoff design_handoffs\/spec\.md/);
  assert.match(result.stdout, /included: 3\b/);
  assert.ok(!existsSync(join(out, 'CLAUDE.md')) && !existsSync(join(out, 'design_handoffs')));
  assert.equal(readFileSync(join(out, 'src/a.ts'), 'utf8'), files['src/a.ts']);
  assert.match(run('HEAD', '--export', out).stderr, /not empty/);
  assert.match(run('HEAD', '--export', join(cwd, 'inside')).stderr, /outside the repository/);
});
