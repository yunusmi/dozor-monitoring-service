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

test('the proxy never auto-allocates the trusted nginx address after a reboot', () => {
  const compose = read('compose.shared.yml').replaceAll('\r\n', '\n');
  const proxy = compose.split('\n  proxy:\n')[1]?.split('\nnetworks:')[0];
  assert.ok(proxy);
  assert.match(proxy, /^      edge:\n        ipv4_address: 172\.29\.74\.3$/m);
  assert.doesNotMatch(proxy, /ipv4_address: 172\.29\.74\.2\b/);
});

test('documentation and demo use separate TLS roots with no upstream or API fallback', () => {
  const config = read('nginx/dozor.conf');
  const blocks = config.split(/^server \{/m).slice(1);
  for (const host of ['docs', 'demo']) {
    const matches = blocks.filter((block) => block.includes('server_name ' + host + '.dozor.run;'));
    assert.equal(matches.length, 1);
    const block = matches[0];
    assert.match(block, /listen 443 ssl;/);
    assert.ok(block.includes('add_header Strict-Transport-Security "max-age=31536000" always;'));
    assert.ok(block.includes('root /srv/dozor-public/current/' + host + '.dozor.run;'));
    assert.doesNotMatch(block, /proxy_pass|fastcgi_pass|alias |autoindex on/);
    if (host === 'demo') {
      assert.ok(block.includes("connect-src 'none'; form-action 'none'; frame-ancestors 'none'"));
      assert.ok(block.includes('location ~* ^/(api|ws|agent|public)(/|$) { return 404; }'));
      assert.ok(block.includes('location / { try_files $uri /index.html; }'));
    } else {
      assert.ok(block.includes('try_files $uri $uri/ =404;'));
    }
  }
});

test('the download host never serves a fallback page as an installer', () => {
  const block = read('nginx/dozor.conf').split('server_name get.dozor.run;')[1];
  assert.ok(block);
  assert.ok(block.includes('location = /agent { try_files /agent =404; }'));
  assert.ok(block.includes('location = / { try_files /install.sh =503; }'));
  assert.ok(block.includes('location / { return 404; }'));
  assert.match(block, /default_type text\/plain;/);
  assert.doesNotMatch(block, /proxy_pass|autoindex on|index\.html/);
});
