import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');

test('only the pinned infra-nginx peer supplies a forwarded address', () => {
  const caddy = read('Caddyfile');
  assert.deepEqual(caddy.match(/^\s*trusted_proxies .+$/gm)?.map((line) => line.trim()), ['trusted_proxies static 172.29.74.2/32']);
  assert.match(caddy, /client_ip_headers X-Forwarded-For/);
  assert.doesNotMatch(caddy, /DOZOR_EDGE_TRUSTED_CIDR/);
  const compose = read('compose.shared.yml');
  assert.match(compose, /edge:\s+external: true\s+name: infra-dozor\s*$/);
  assert.doesNotMatch(compose, /infra-edge|DOZOR_EDGE_TRUSTED_CIDR/);
});
