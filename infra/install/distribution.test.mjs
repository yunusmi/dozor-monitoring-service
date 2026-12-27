import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const shell = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'sh';

test('the agent example uses a read-only token file and explicit network allowlist', () => {
  const guide = readFileSync('infra/install/agent', 'utf8');
  assert.match(guide, /--read-only --cap-drop=ALL --security-opt no-new-privileges/);
  assert.match(guide, /dozor-agent\.token:\/run\/secrets\/dozor_token:ro/);
  assert.match(guide, /DOZOR_TOKEN_FILE=\/run\/secrets\/dozor_token/);
  assert.doesNotMatch(guide, /DOZOR_TOKEN=/);
  assert.match(guide, /DOZOR_ALLOW_CIDRS="\$\{DOZOR_ALLOW_CIDRS:\?/);
  assert.match(guide, /DOZOR_URL=https:\/\/app\.dozor\.run\s/);
  const example = guide.match(/docker run [\s\S]+?(?=\r?\n\r?\n)/)?.[0];
  assert.ok(example);
  assert.equal(spawnSync(shell, ['-n'], { input: example }).status, 0);
});

test('the installer and release guide reference the same pinned bundle', () => {
  const installer = readFileSync('infra/install/install.sh', 'utf8');
  const version = installer.match(/^version=(v[\w.-]+)$/m)?.[1];
  assert.ok(version);
  const guide = readFileSync('infra/install/README.md', 'utf8');
  assert.ok(guide.includes('/releases/' + version + '.tar'));
  const revision = readFileSync('infra/install/bundle.mjs', 'utf8').match(/const revision = '([0-9a-f]{40})'/)?.[1];
  assert.ok(revision);
  assert.ok(guide.includes(revision));
  assert.ok(guide.includes('bundle.mjs ' + version + '.tar'));
});

test('installer checks the archive, protects secrets and supports reruns with fake Docker', () => {
  const result = spawnSync(shell, ['infra/install/test.sh'], { encoding: 'utf8', timeout: 90000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'Run infra/install/test.sh locally to investigate');
  assert.match(result.stdout, /PASS: checksum, setup, repeat run, no secret output/);
});
