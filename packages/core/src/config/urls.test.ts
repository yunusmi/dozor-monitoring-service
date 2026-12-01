import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinEndpointUrl, parseBaseUrl, sslCheckHosts } from './index.ts';

const HTTPS = { allowHttp: false };
const code = (s: string, o = HTTPS) => {
  const r = parseBaseUrl(s, o);
  return r.ok ? 'ok' : r.error.code;
};

test('http gives the literal "нужен https" error', () => {
  const r = parseBaseUrl('http://gateway.padelapp.club', HTTPS);
  assert.ok(!r.ok);
  assert.equal(r.error.code, 'base_url_https_required');
  assert.equal(r.error.message, 'нужен https');
  assert.equal(code('HTTP://x.y'), 'base_url_https_required');
});

test('I7: http is allowed only when the caller says so', () => {
  const r = parseBaseUrl('http://gateway.padelapp.club/api/', { allowHttp: true });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { url: 'http://gateway.padelapp.club/api', scheme: 'http', host: 'gateway.padelapp.club', port: 80 });
  assert.equal(code('ftp://a.b', { allowHttp: true }), 'base_url_scheme_unsupported');
});

test('other rejections', () => {
  assert.equal(code(''), 'base_url_empty');
  assert.equal(code('gateway.padelapp.club'), 'base_url_invalid');
  assert.equal(code('ftp://a.b'), 'base_url_scheme_unsupported');
  assert.equal(code('https://u:p@a.b'), 'base_url_has_credentials');
  assert.equal(code('https://a.b/x?y=1'), 'base_url_has_query_or_fragment');
  assert.equal(code('https://a.b/#f'), 'base_url_has_query_or_fragment');
  assert.equal(code('https://a.b/?'), 'base_url_has_query_or_fragment');
  assert.equal(code(`https://a.b/${'x'.repeat(2100)}`), 'base_url_too_long');
});

test('hosts: IP literals, port 0, trailing dot, star, brackets, hidden characters', () => {
  assert.equal(code('https://10.0.0.1/x'), 'base_url_ip_literal');
  assert.equal(code('https://0x7f.1/x'), 'base_url_ip_literal'); // the parser turns it into 127.0.0.1
  assert.equal(code('https://[::1]/x'), 'base_url_ip_literal');
  assert.equal(code('https://[::1]:8443/x'), 'base_url_ip_literal');
  assert.equal(code('https://a.b:0/x'), 'base_url_invalid_port');
  assert.equal(code('https://a.b./x'), 'base_url_invalid');
  assert.equal(code('https://*.a.b/x'), 'base_url_invalid');
  assert.equal(code('https://a.b​/x'), 'base_url_invalid');
  assert.equal(code('https://a.b‮/x'), 'base_url_invalid');
  assert.equal(code('https://a.b\\x'), 'base_url_invalid');
  assert.equal(code('https:/a.b'), 'base_url_invalid');
  assert.equal(code('https:a.b'), 'base_url_invalid');
  assert.equal(code('https://a\tb.c/x'), 'base_url_invalid');
  assert.equal(code('https://a.b/x y'), 'base_url_invalid');
  assert.equal(code(`https://${'a'.repeat(260)}.bb/x`), 'base_url_invalid');
  assert.equal(code(`https://${'a'.repeat(64)}.bb/x`), 'base_url_invalid'); // label over 63
  assert.equal(code(`https://${'a'.repeat(63)}.bb/x`), 'ok');
});

test('IDN hosts are stored as punycode', () => {
  const r = parseBaseUrl('https://Пример.рф/api', HTTPS);
  assert.ok(r.ok);
  assert.equal(r.value.host, 'xn--e1afmkfd.xn--p1ai');
});

test('https base URL is normalised', () => {
  const r = parseBaseUrl(' HTTPS://Gateway.PadelApp.club:8443/api/// ', HTTPS);
  assert.ok(r.ok);
  assert.deepEqual(r.value, { url: 'https://gateway.padelapp.club:8443/api', scheme: 'https', host: 'gateway.padelapp.club', port: 8443 });
  const d = parseBaseUrl('https://a.b/', HTTPS);
  assert.ok(d.ok);
  assert.deepEqual(d.value, { url: 'https://a.b', scheme: 'https', host: 'a.b', port: 443 });
});

test('joinEndpointUrl appends the path to the base path', () => {
  assert.deepEqual(joinEndpointUrl('https://a.b/', '/health', HTTPS), { ok: true, url: 'https://a.b/health' });
  assert.deepEqual(joinEndpointUrl('https://a.b/push-api', '/v1/ping?x=1', HTTPS), { ok: true, url: 'https://a.b/push-api/v1/ping?x=1' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/', HTTPS), { ok: true, url: 'https://a.b/' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/files/v1.2/x..y', HTTPS), { ok: true, url: 'https://a.b/files/v1.2/x..y' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/q?next=../x', HTTPS), { ok: true, url: 'https://a.b/q?next=../x' });
});

test('joinEndpointUrl rejects bad paths and bad bases', () => {
  const bad = (p: string) => joinEndpointUrl('https://a.b', p, HTTPS);
  assert.deepEqual(bad('health'), { ok: false, error: 'endpoint_path_must_start_with_slash' });
  assert.deepEqual(bad(''), { ok: false, error: 'endpoint_path_must_start_with_slash' });
  for (const p of ['/a b', '/a\nb', '/a/../b', '/..', '/a/..', '/./a', '/a/%2e%2e/b', '/%2E%2e/b', '/.%2e/b', '/%2e/b', '/a#x', '/a%00b', '/a\\b', '/a%2Fb', '/a%5cb', '/a​b', `/${'x'.repeat(2100)}`]) {
    assert.deepEqual(bad(p), { ok: false, error: 'endpoint_path_invalid' }, JSON.stringify(p));
  }
  assert.deepEqual(joinEndpointUrl('http://a.b', '/x', HTTPS), { ok: false, error: 'base_url_https_required' });
});

test('SSL hosts: unique https hosts only', () => {
  const r = sslCheckHosts([
    'https://a.example.com/x',
    'https://A.example.com/y',
    'https://b.example.com',
    'https://b.example.com:8443',
    'http://c.example.com',
    'https://10.0.0.1',
    'garbage',
  ]);
  assert.deepEqual(r.hosts, [
    { host: 'a.example.com', port: 443 },
    { host: 'b.example.com', port: 443 },
    { host: 'b.example.com', port: 8443 },
  ]);
  assert.deepEqual(r.skipped, [
    { input: 'http://c.example.com', reason: 'base_url_https_required' },
    { input: 'https://10.0.0.1', reason: 'base_url_ip_literal' },
    { input: 'garbage', reason: 'base_url_invalid' },
  ]);
  assert.deepEqual(sslCheckHosts([]), { hosts: [], skipped: [] });
});
