import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinEndpointUrl, parseBaseUrl, parseStrictUrl, sslCheckHosts } from './index.ts';
import type { BaseUrlOptions, CheckVia } from './index.ts';

// HTTPS: checks from the cloud; AGENT: checks through an agent.
const HTTPS: BaseUrlOptions = { via: 'cloud', onboarding: false };
const AGENT: BaseUrlOptions = { ...HTTPS, via: 'agent' };
const cp = (n: number): string => String.fromCodePoint(n);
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

test('Q-39: http is accepted for checks through an agent', () => {
  const r = parseBaseUrl('http://gateway.padelapp.club/api/', AGENT);
  assert.ok(r.ok);
  assert.deepEqual(r.value, { url: 'http://gateway.padelapp.club/api', scheme: 'http', host: 'gateway.padelapp.club', port: 80 });
  assert.equal(code('ftp://a.b', AGENT), 'base_url_scheme_unsupported');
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
  assert.equal(code('https://a.b\u200b/x'), 'base_url_invalid');
  assert.equal(code('https://a.b\u202e/x'), 'base_url_invalid');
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
  for (const p of ['/a b', '/a\nb', '/a/../b', '/..', '/a/..', '/./a', '/a/%2e%2e/b', '/%2E%2e/b', '/.%2e/b', '/%2e/b', '/a#x', '/a%00b', '/a\\b', '/a%5cb', '/a\u200bb', `/${'x'.repeat(2100)}`]) {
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
  ], HTTPS);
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
  assert.deepEqual(sslCheckHosts([], HTTPS), { hosts: [], skipped: [] });
});

test('Q-39: IP literals are accepted for checks through an agent, whatever the address is (SSRF is the checker)', () => {
  const IP: BaseUrlOptions = { ...AGENT, onboarding: true };
  const ok = (url: string) => {
    const r = parseBaseUrl(url, IP);
    assert.ok(r.ok, url);
    return r.value;
  };
  assert.deepEqual(ok('https://10.0.0.1:8443/x/'), { url: 'https://10.0.0.1:8443/x', scheme: 'https', host: '10.0.0.1', port: 8443 });
  assert.deepEqual(ok('https://[::1]/x'), { url: 'https://[::1]/x', scheme: 'https', host: '[::1]', port: 443 });
  // Other spellings are stored in the canonical form, so the checker sees the real address.
  assert.equal(ok('https://0x7f.1').host, '127.0.0.1');
  assert.equal(ok('https://2130706433').host, '127.0.0.1');
  assert.equal(ok('https://[::ffff:7f00:1]').host, '[::ffff:7f00:1]');
  for (const bad of ['https://10.0.0.256', 'https://1.2.3.4.5', 'https://[::1', 'https://[fe80::1%25eth0]/', 'https://[::g]']) {
    assert.equal(code(bad, IP), 'base_url_invalid', bad);
  }
  assert.equal(code('http://10.0.0.1', IP), 'base_url_https_required');
  assert.equal(code('https://u:p@10.0.0.1', IP), 'base_url_has_credentials');
  assert.deepEqual(joinEndpointUrl('https://10.0.0.1', '/x', IP), { ok: true, url: 'https://10.0.0.1/x' });
  assert.deepEqual(joinEndpointUrl('https://10.0.0.1', '/x', HTTPS), { ok: false, error: 'base_url_ip_literal' });
  assert.deepEqual(sslCheckHosts(['https://10.0.0.1', 'https://[::1]:8443', 'https://10.1'], IP).hosts, [
    { host: '10.0.0.1', port: 443 },
    { host: '[::1]', port: 8443 },
  ]);
});

test('Q-51: underscores in hosts are accepted for checks through an agent', () => {
  for (const host of ['my_service.local', '_dmarc.a.b', 'a_.b', 'my_service']) {
    for (const onboarding of [false, true]) {
      assert.equal(code(`https://${host}/x`, { via: 'cloud', onboarding }), 'base_url_invalid', host);
      assert.equal(code(`https://${host}/x`, { via: 'agent', onboarding }), 'ok', host);
    }
    for (const via of [undefined, null, '', 'Agent', true] as unknown as CheckVia[]) {
      assert.equal(code(`https://${host}/x`, { via, onboarding: false }), 'base_url_invalid', String(via));
    }
  }
  for (const bad of ['-a_b.c', 'a_b-.c', 'a_b..c', 'a_b.', '*_a.b']) assert.equal(code(`https://${bad}/x`, AGENT), 'base_url_invalid', bad);
  assert.equal(joinEndpointUrl('https://a_b.c', '/x', HTTPS).ok, false);
  assert.deepEqual(joinEndpointUrl('https://a_b.c', '/x', AGENT), { ok: true, url: 'https://a_b.c/x' });
  assert.deepEqual(sslCheckHosts(['https://a_b.c'], HTTPS).skipped, [{ input: 'https://a_b.c', reason: 'base_url_invalid' }]);
  assert.deepEqual(sslCheckHosts(['https://a_b.c'], AGENT).hosts, [{ host: 'a_b.c', port: 443 }]);
});

test('Q-39: http and IP literals by where the check runs and by onboarding', () => {
  const table: [CheckVia, boolean, string, string, string][] = [
    // via, onboarding, http://name, https://ip, http://ip
    ['cloud', false, 'base_url_https_required', 'base_url_ip_literal', 'base_url_https_required'],
    ['cloud', true, 'base_url_https_required', 'base_url_ip_literal', 'base_url_https_required'],
    ['agent', false, 'ok', 'ok', 'ok'],
    ['agent', true, 'base_url_https_required', 'ok', 'base_url_https_required'],
  ];
  for (const [via, onboarding, httpName, httpsIp, httpIp] of table) {
    const o = { via, onboarding };
    const label = `${via} ${String(onboarding)}`;
    assert.equal(code('http://a.b', o), httpName, label);
    assert.equal(code('https://10.0.0.1', o), httpsIp, label);
    assert.equal(code('https://[::1]', o), httpsIp, label);
    assert.equal(code('http://10.0.0.1', o), httpIp, label);
    assert.equal(code('https://a.b', o), 'ok', label);
    assert.equal(joinEndpointUrl('http://a.b', '/x', o).ok, httpName === 'ok', label);
  }
  // Anything that is not exactly 'agent' is the cloud, anything that is not exactly false is onboarding.
  for (const via of [undefined, null, '', 'Agent', 'agents', true] as unknown as CheckVia[]) {
    assert.equal(code('http://a.b', { ...AGENT, via }), 'base_url_https_required', String(via));
    assert.equal(code('https://10.0.0.1', { ...AGENT, via }), 'base_url_ip_literal', String(via));
  }
  for (const onboarding of [undefined, null, 0, 'false'] as unknown as boolean[]) {
    assert.equal(code('http://a.b', { ...AGENT, onboarding }), 'base_url_https_required', String(onboarding));
  }
});

test('http hosts get no SSL check, also through an agent', () => {
  assert.deepEqual(sslCheckHosts(['http://a.b', 'http://10.0.0.1', 'https://a.b'], AGENT), {
    hosts: [{ host: 'a.b', port: 443 }],
    skipped: [{ input: 'http://a.b', reason: 'base_url_https_required' }, { input: 'http://10.0.0.1', reason: 'base_url_https_required' }],
  });
});

test('host labels never start or end with a hyphen', () => {
  for (const host of ['-a.b', 'a-.b', 'a.-b', 'a.b-', '-', 'a.-.b']) assert.equal(code(`https://${host}/`), 'base_url_invalid', host);
  for (const host of ['a-b.c', 'a--b.c', 'a', '1a.b', 'xn--e1afmkfd.b']) assert.equal(code(`https://${host}/`), 'ok', host);
});

test('the whole host is bounded', () => {
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  assert.equal(host.length, 253);
  assert.equal(code(`https://${host}/`), 'ok');
  assert.equal(code(`https://${host}d/`), 'base_url_invalid');
});

test('the length limits are inclusive', () => {
  const base = 'https://a.b/';
  assert.equal(code(base + 'x'.repeat(2048 - base.length)), 'ok');
  assert.equal(code(base + 'x'.repeat(2049 - base.length)), 'base_url_too_long');
  assert.equal(joinEndpointUrl('https://a.b', `/${'x'.repeat(2047)}`, HTTPS).ok, true);
  assert.equal(joinEndpointUrl('https://a.b', `/${'x'.repeat(2048)}`, HTTPS).ok, false);
});

test('parseStrictUrl is bounded on its own', () => {
  assert.ok(parseStrictUrl(`https://a.b/${'x'.repeat(2036)}`));
  assert.equal(parseStrictUrl(`https://a.b/${'x'.repeat(2037)}`), null);
  assert.equal(parseStrictUrl(''), null);
});

test('percent-encoding in the host is refused, in the credentials and the path it is not', () => {
  for (const url of ['https://a%E2%80%8Bb.c/', 'https://%61.b/', 'https://a%2Eb/', 'https://u@a%41.b/']) {
    assert.equal(code(url), 'base_url_invalid', url);
  }
  for (const url of ['https://u%40:p@a.b/', 'https://u@a.b/', 'https://:p@a.b/', 'https://u@x%41@a.b/']) {
    assert.equal(code(url), 'base_url_has_credentials', url);
  }
  assert.equal(code('https://a.b/%D0%9F%20x'), 'ok');
});

test('N6: one rule for invisible characters and separators in addresses and paths', () => {
  for (const c of [0xa0, 0x2028, 0x2029, 0x3000, 0x2003, 0x202f, 0xad, 0x200b, 0x202e, 0xfeff, 0xfe0f, 0x034f, 0x2800, 0x3164, 0xd800]) {
    const hex = c.toString(16);
    for (const url of [`${cp(c)}https://a.b/x`, `https://a.b/x${cp(c)}`, `https://a${cp(c)}.b/x`, `https://a.b/x${cp(c)}y`, cp(c)]) {
      assert.equal(code(url), 'base_url_invalid', `${hex} ${url.indexOf(cp(c))}`);
    }
    for (const path of [`/${cp(c)}`, `/a${cp(c)}b`, `/a${cp(c)}?x=1`]) {
      assert.deepEqual(joinEndpointUrl('https://a.b', path, HTTPS), { ok: false, error: 'endpoint_path_invalid' }, hex);
    }
  }
  assert.equal(code('   '), 'base_url_empty');
  assert.equal(code('https://a.b/#'), 'base_url_has_query_or_fragment');
});

const join = (p: string) => joinEndpointUrl('https://a.b/base', p, HTTPS);
const REFUSED = { ok: false, error: 'endpoint_path_invalid' };

test('N3: in the path encoded characters are fine unless they decode to a dot segment, NUL, backslash or control', () => {
  for (const p of [
    '/a%2Fb', '/projects/group%2Frepo', '/a%2f', '/%2F', '/a%252Fb', '/a%20b', '/%D0%9F%D1%80', '/100%25', '/100%', '/%zz', '/a%2', '/%E0%A4%A',
    '/v1.2', '/a..b', '/...', '/.well-known', '/..a', '/a%2e%2eb', '/%2e%2e%2e', '/a%2e', '/a%23b', '/a%3Fb', '/a%252e', '/%C3%82%C2%A0', '/%E2%82%80',
    '/a%2F%2Fb', '//a', '/a//b',
  ]) {
    assert.deepEqual(join(p), { ok: true, url: `https://a.b/base${p}` }, p);
  }
  for (const p of [
    '/.', '/..', '/a/./b', '/a/../b', '/%2e', '/%2E%2e', '/.%2e', '/%2e./x', '/a/%2e%2e', // encoded once
    '/%252e%252e', '/%25252e%25252e/x', '/%2%65%2%65', '/%25%32%65.', // encoded several times
    '/a%2F..%2Fb', '/a%2f%2e%2e', '/..%2fb', '/%2e%2e%2fb', '/a%252f..', '/..%252f', // dot segments behind an encoded slash
    '/a%00', '/a%2500', '/a%0a', '/a%0D%0a', '/a%09', '/a%1f', '/a%7f', '/a%250a', '/a%C2%85', '/a%c2%80', '/a%C2%9f', '/a%25C2%2585', // control
    '/a%5c', '/a%5Cb', '/a%255c', '/%2e%2e%5c', '/a\\b', // backslash
    '/a#b', '/a b', '/a\tb',
  ]) {
    assert.deepEqual(join(p), REFUSED, p);
  }
});

test('N3: the query allows everything except control characters and #', () => {
  for (const q of [
    '?next=../x', '?a=..', '?a=/../b', '?a=%2e%2e%2f', '?a=%2F..%2F', '?re=%5Cd%2B', '?a=%00', '?a=%0a', '?a=\\d+', '?a=b?c', '?', '?a=100%', '?a=/./', '?a=/../?b=1',
    '?x[]=1&y={z}|^`', '?a=%23',
  ]) {
    assert.deepEqual(join(`/p${q}`), { ok: true, url: `https://a.b/base/p${q}` }, q);
  }
  for (const c of [0x00, 0x09, 0x0a, 0x0d, 0x1f, 0x7f, 0x80, 0x85, 0x9f, 0x23]) {
    assert.deepEqual(join(`/p?a=${cp(c)}`), REFUSED, c.toString(16));
  }
});

test('N3 and N6: spaces and invisible characters of the query leave percent-encoded, as the URL parser would write them', () => {
  for (const c of [0x20, 0xa0, 0x2028, 0x3000, 0x200b, 0xfeff, 0x2800, 0xd800, 0xe0020]) {
    const r = join(`/p?a=x${cp(c)}y${cp(c)}`);
    assert.ok(r.ok, c.toString(16));
    assert.match(r.url, /^[!-~]+$/);
    assert.equal(r.url, new URL(`https://a.b/base/p?a=x${cp(c)}y${cp(c)}&`).href.slice(0, -1), c.toString(16));
  }
});

test('N3: no accepted combination leaves the base path or carries a control character or a backslash, however often it is decoded', () => {
  const parts = ['.', '..', '%2e', '%252E', '%2%65', '/', '%2f', '%255c', '%00', '%250a', 'a', '%D0%9F'];
  let accepted = 0;
  for (const a of parts) for (const b of parts) for (const c of parts) for (const d of ['', 'z']) {
    const path = `/${a}${b}${c}${d}`;
    const r = join(path);
    // An independent decoder: one escape at a time, from the left, until nothing is left to decode.
    let text = path;
    for (let m = /%[0-9a-f]{2}/i.exec(text); m !== null; m = /%[0-9a-f]{2}/i.exec(text)) {
      text = text.slice(0, m.index) + String.fromCharCode(Number.parseInt(m[0].slice(1), 16)) + text.slice(m.index + 3);
    }
    const clean = [...text].every((ch) => ch >= ' ' && ch !== cp(0x5c));
    const dots = text.split('/').some((seg) => seg === '.' || seg === '..');
    if (r.ok) {
      accepted++;
      assert.ok(clean && !dots, path);
      assert.equal(new URL(r.url).pathname, `/base${path}`, path);
    } else {
      assert.ok(!clean || dots, `${path} refused without a reason`);
    }
  }
  assert.ok(accepted > 300, String(accepted));
});

test('a deeply encoded path is decoded to the end', () => {
  const deep = `/${'%25'.repeat(1)}${'25'.repeat(1000)}2e`;
  assert.ok(deep.length <= 2048);
  assert.deepEqual(join(deep), REFUSED);
  assert.deepEqual(join(`${deep}${'x'.repeat(5)}`), { ok: true, url: `https://a.b/base${deep}xxxxx` });
});

test('the path of a base URL follows the same rule', () => {
  for (const p of ['%00', 'a%5cb', '..%2fb', '%252e%252e/x', 'a%0a', 'a%C2%85']) assert.equal(code(`https://a.b/x/${p}`), 'base_url_invalid', p);
  for (const p of ['a%2Fb', '%D0%9F', 'a%20b', 'a..b']) assert.equal(code(`https://a.b/x/${p}`), 'ok', p);
});
