import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinEndpointUrl, parseBaseUrl, sslCheckHosts } from './index.ts';

test('http gives the literal "нужен https" error', () => {
  const r = parseBaseUrl('http://gateway.padelapp.club');
  assert.ok(!r.ok);
  assert.equal(r.error.code, 'base_url_https_required');
  assert.equal(r.error.message, 'нужен https');
  const upper = parseBaseUrl('HTTP://x.y');
  assert.ok(!upper.ok && upper.error.code === 'base_url_https_required');
});

test('other rejections', () => {
  const code = (s: string) => {
    const r = parseBaseUrl(s);
    return r.ok ? 'ok' : r.error.code;
  };
  assert.equal(code(''), 'base_url_empty');
  assert.equal(code('gateway.padelapp.club'), 'base_url_invalid');
  assert.equal(code('ftp://a.b'), 'base_url_scheme_unsupported');
  assert.equal(code('https://u:p@a.b'), 'base_url_has_credentials');
  assert.equal(code('https://a.b/x?y=1'), 'base_url_has_query_or_fragment');
  assert.equal(code('https://a.b/#f'), 'base_url_has_query_or_fragment');
  assert.equal(code('https://a.b/?'), 'base_url_has_query_or_fragment');
});

test('https base URL is normalised', () => {
  const r = parseBaseUrl(' HTTPS://Gateway.PadelApp.club:8443/api/// ');
  assert.ok(r.ok);
  assert.deepEqual(r.value, { url: 'https://gateway.padelapp.club:8443/api', host: 'gateway.padelapp.club', port: 8443 });
  const d = parseBaseUrl('https://a.b/');
  assert.ok(d.ok);
  assert.deepEqual(d.value, { url: 'https://a.b', host: 'a.b', port: 443 });
});

test('joinEndpointUrl appends the path to the base path', () => {
  assert.deepEqual(joinEndpointUrl('https://a.b/', '/health'), { ok: true, url: 'https://a.b/health' });
  assert.deepEqual(joinEndpointUrl('https://a.b/push-api', '/v1/ping?x=1'), { ok: true, url: 'https://a.b/push-api/v1/ping?x=1' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/'), { ok: true, url: 'https://a.b/' });
});

test('joinEndpointUrl rejects bad paths and bad bases', () => {
  assert.deepEqual(joinEndpointUrl('https://a.b', 'health'), { ok: false, error: 'endpoint_path_must_start_with_slash' });
  assert.deepEqual(joinEndpointUrl('https://a.b', ''), { ok: false, error: 'endpoint_path_must_start_with_slash' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/a b'), { ok: false, error: 'endpoint_path_invalid' });
  assert.deepEqual(joinEndpointUrl('https://a.b', '/a\nb'), { ok: false, error: 'endpoint_path_invalid' });
  assert.deepEqual(joinEndpointUrl('http://a.b', '/x'), { ok: false, error: 'base_url_https_required' });
});

test('SSL hosts: unique https hosts only', () => {
  const r = sslCheckHosts([
    'https://a.example.com/x',
    'https://A.example.com/y',
    'https://b.example.com',
    'https://b.example.com:8443',
    'http://c.example.com',
    'garbage',
  ]);
  assert.deepEqual(r.hosts, [
    { host: 'a.example.com', port: 443 },
    { host: 'b.example.com', port: 443 },
    { host: 'b.example.com', port: 8443 },
  ]);
  assert.deepEqual(r.skipped, [
    { input: 'http://c.example.com', reason: 'base_url_https_required' },
    { input: 'garbage', reason: 'base_url_invalid' },
  ]);
  assert.deepEqual(sslCheckHosts([]), { hosts: [], skipped: [] });
});
