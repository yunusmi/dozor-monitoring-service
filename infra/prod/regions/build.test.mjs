import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const file = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const docker = file('Dockerfile');

test('API and Vite inherit a single build argument with the hosted default', () => {
  assert.match(docker, /ARG DOZOR_REGIONS=ru\nFROM .* AS build/);
  assert.match(docker, /ARG DOZOR_REGIONS\nRUN case "\$DOZOR_REGIONS" in ru\|eu\|ru,eu\|eu,ru\)/);
  assert.match(docker, /RUN VITE_DOZOR_REGIONS="\$DOZOR_REGIONS" pnpm .*@dozor\/web/);
  assert.match(docker, /FROM run AS api\nARG DOZOR_REGIONS\nENV DOZOR_REGIONS=\$\{DOZOR_REGIONS\}/);
  assert.doesNotMatch(file('compose.yml'), /^\s*DOZOR_REGIONS:/m);
});

test('the build context excludes backups, keys and local credentials', () => {
  const rules = file('Dockerfile.dockerignore').split(/\r?\n/);
  assert.ok(rules.indexOf('!packages/core/src/config/environment.ts') > rules.indexOf('**/environment.*'));
  for (const pattern of ['**/.env', '**/.git', '**/.aws', '**/.ssh', '**/*.dump', '**/*.dump.partial*', '**/*.pfx', '**/environment', '**/environment.*', '**/.npmrc']) {
    assert.ok(rules.includes(pattern), pattern);
  }
});
