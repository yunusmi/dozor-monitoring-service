import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const shell = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'sh';

const agentScript = () => readFileSync('infra/install/agent/agent.sh', 'utf8');
const pinned = (script) => ({
  version: script.match(/^version=(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/m)?.[1],
  digest: script.match(/^digest=([0-9a-f]{64})$/m)?.[1],
  sums: script.match(/^sums=([0-9a-f]{64})$/m)?.[1],
  commit: script.match(/^commit=([0-9a-f]{40})$/m)?.[1],
});

test('the agent install script pins one exact release and the guide names the same image', () => {
  const { version, digest, sums, commit } = pinned(agentScript());
  assert.ok(version && digest && sums && commit, 'version=, digest=, sums= and commit= lines (rewritten by agent-release.yml)');
  assert.doesNotMatch(agentScript(), /latest|archive\/refs\/tags/);
  const guide = readFileSync('infra/install/agent/guide.txt', 'utf8');
  assert.ok(guide.includes(`ghcr.io/yunusmi/dozor-agent:${version}@sha256:${digest}`));
  assert.ok(guide.includes('https://get.dozor.run/agent.sh'));
});

test('the agent install script never takes the token from the command line or the environment', () => {
  const script = agentScript();
  assert.doesNotMatch(script, /DOZOR_TOKEN=/);
  assert.doesNotMatch(script, /--token[ =]/);
  assert.match(script, /stty -echo <\/dev\/tty/);
  assert.match(script, /LoadCredential=token:/);
  assert.match(script, /--read-only --cap-drop=ALL --security-opt no-new-privileges/);
});

test('agent.sh dry paths with stub Docker: three messages, hardened run, re-run, opt-in discovery, uninstall', () => {
  const result = spawnSync(shell, ['infra/install/agent/test.sh'], { encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || 'Run infra/install/agent/test.sh locally to investigate');
  assert.match(result.stdout, /^PASS: agent\.sh/m);
});

test('the agent example uses a read-only token file and explicit network allowlist', () => {
  const guide = readFileSync('infra/install/agent/guide.txt', 'utf8');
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
