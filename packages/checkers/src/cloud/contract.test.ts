// Every config the contract accepts either runs or is refused by the validate* function called when it is saved.
import { DnsConfig, HttpConfig, MAX_PATH_LENGTH, SslConfig, TcpConfig } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { toDnsConfig, toHttpConfig, toSslConfig, toTcpConfig } from './contract.ts';
import { type DnsCheckOptions, runDnsCheck, validateDnsCheck } from './dns.ts';
import { MAX_HEADER_CHARS } from './headers.ts';
import { HTTP_METHODS, type HttpCheckOptions, runHttpCheck, validateHttpCheck, validateHttpUrl } from './http.ts';
import { type SslCheckOptions, runSslCheck, validateSslCheck } from './ssl.ts';
import { runTcpCheck, validateTcpCheck } from './tcp.ts';
import { FakeDns, HTTP_OPTIONS, makeEnv } from './testing/fakes.ts';

const OPTIONS: HttpCheckOptions = { ...HTTP_OPTIONS, timeoutMs: 600_000, maxHeaderChars: MAX_HEADER_CHARS, rules: { ...HTTP_OPTIONS.rules, statusForms: 'single_list_class', jsonPathWithoutEquals: 'exists' } };
const secret = (name: string): string => `value of ${name}`;
const http = (config: object) => toHttpConfig(HttpConfig('req').parse({ method: 'GET', path: '/', expect: { status: 200 }, ...config }), 'https://www.example.com', secret);
// resolves nothing and dials nothing: a config that runs ends with ENOTFOUND, a config that does not with a refusal
const env = makeEnv({ dialer: { dial: () => Promise.reject(new Error('no network in this test')) }, dns: new FakeDns({}) });

describe('http', () => {
  it.each<readonly [string, object]>([
    ['minimal', {}],
    ...HTTP_METHODS.map((method) => [`method ${method}`, { method }] as const),
    ['status list', { expect: { status: [200, 204, 503] } }],
    ['status class', { expect: { status: '2xx' } }],
    ['path of the longest length', { path: `/${'a'.repeat(MAX_PATH_LENGTH - 1)}`.slice(0, 1900) }],
    ['query', { path: '/a?b=c&d=%20' }],
    ['50 headers of the longest size', { headers: Array.from({ length: 50 }, (_, i) => ({ k: `x-${i}`.padEnd(100, 'a'), v: 'v'.repeat(4096) })) }],
    ['duplicate headers', { headers: [{ k: 'X-A', v: '1' }, { k: 'x-a', v: '2' }] }],
    ['a header with a tab and latin-1', { headers: [{ k: 'X-A', v: 'caf\xe9\tx' }] }],
    ['an empty header', { headers: [{ k: 'X-A', v: '' }] }],
    ['a secret with a prefix', { headers: [{ k: 'Authorization', secret: 'gateway-health-token', prefix: 'Bearer ' }] }],
    ['json_path and equals', { expect: { status: 200, json_path: 'body.status', equals: 'ok', max_ms: 600_000 } }],
    ['json_path alone', { expect: { status: 200, json_path: '$.a' } }],
    ['equals false', { expect: { status: 200, json_path: '$.a', equals: false } }],
  ])('runs: %s', async (_name, config) => {
    const check = http(config);
    expect(validateHttpCheck(check, OPTIONS)).toEqual([]);
    expect(validateHttpUrl(check.baseUrl, check.path, OPTIONS.url)).toEqual([]);
    expect(await runHttpCheck(env, check, OPTIONS)).toMatchObject({ kind: 'failed', code: 'ENOTFOUND' });
  });

  // what T-024 has to refuse as well
  it.each<readonly [string, object, string]>([
    ['Host', { headers: [{ k: 'Host', v: 'a' }] }, 'checks.config.header_forbidden'],
    ['Content-Length', { headers: [{ k: 'Content-Length', v: '5' }] }, 'checks.config.header_forbidden'],
    ['Transfer-Encoding', { headers: [{ k: 'Transfer-Encoding', v: 'chunked' }] }, 'checks.config.header_forbidden'],
    ['Proxy-Authorization', { headers: [{ k: 'Proxy-Authorization', secret: 'a' }] }, 'checks.config.header_forbidden'],
    ['a value outside latin-1', { headers: [{ k: 'X-A', v: 'тест' }] }, 'checks.config.header_value_invalid'],
    ['a control character', { headers: [{ k: 'X-A', v: 'a\x01b' }] }, 'checks.config.header_value_invalid'],
    ['a json_path that is not one', { expect: { status: 200, json_path: 'status..x', equals: 'ok' } }, 'checks.config.json_path_invalid'],
    ['a json_path over 256 characters', { expect: { status: 200, json_path: `$.${'a'.repeat(300)}`, equals: 'ok' } }, 'checks.config.json_path_invalid'],
  ])('is refused when it is saved and when it runs: %s', async (_name, config, issue) => {
    const check = http(config);
    expect(validateHttpCheck(check, OPTIONS).map(({ key }) => key)).toContain(issue);
    expect(await runHttpCheck(env, check, OPTIONS)).toMatchObject({ kind: 'refused', ok: false, reason: 'config_invalid', error: { params: { issue } } });
  });

  it.each(['/../admin', '/%2e%2e/admin', '/a/%252e%252e/b'])('the path %s is refused when it is saved and when it runs', async (path) => {
    const check = http({ path });
    expect(validateHttpUrl(check.baseUrl, check.path, OPTIONS.url)).toEqual([{ key: 'endpoint_path_invalid', params: {} }]);
    expect(await runHttpCheck(env, check, OPTIONS)).toMatchObject({ kind: 'refused', reason: 'url_invalid' });
  });

  it('puts the secret behind its prefix and marks both', () => {
    expect(http({ headers: [{ k: 'X-A', secret: 'one', prefix: 'key=' }, { k: 'X-B', v: 'plain' }] }).headers).toEqual([
      { name: 'X-A', value: 'key=value of one', secret: true, secretValue: 'value of one' },
      { name: 'X-B', value: 'plain', secret: false },
    ]);
  });
});

describe('ssl', () => {
  const options: SslCheckOptions = { timeoutMs: 600_000, datesOf: 'chain', failOn: [], minTlsVersion: 'TLSv1.2' };
  it.each([{}, { port: 8443 }, { warn_days: 0, crit_days: 0 }, { warn_days: 3650, crit_days: 3650 }, { host: 'a_b.example.com.' }])('runs: %j', async (config) => {
    const check = toSslConfig(SslConfig('req').parse({ host: 'www.example.com', ...config }));
    expect(validateSslCheck(check, options)).toEqual([]);
    expect(await runSslCheck(env, check, options)).toMatchObject({ kind: 'failed', code: 'ENOTFOUND' });
  });
});

describe('dns', () => {
  const options: DnsCheckOptions = { timeoutMs: 600_000, defaultResolver: { kind: 'server', resolver: '1.1.1.1' }, cidrMatch: 'all', maxMsBound: 'inclusive' };
  it.each([
    {}, { type: 'AAAA' }, { type: 'CNAME' }, { type: 'MX' }, { type: 'TXT' }, { type: 'NS' }, { resolver: '8.8.8.8' }, { resolver: '2606:4700:4700::1111' }, { max_ms: 600_000 }, { max_ms: 1 },
    { expect_cidr: '84.201.0.0/16' }, { type: 'AAAA', expect_cidr: '2a02:6b8::/32' }, { name: '_dmarc.example.com' }, { name: 'example.com.' },
  ])('runs: %j', async (config) => {
    const check = toDnsConfig(DnsConfig('req').parse({ name: 'www.example.com', ...config }));
    expect(validateDnsCheck(check, options)).toEqual([]);
    expect(await runDnsCheck(env, check, options)).toMatchObject({ kind: 'failed', code: 'ENOTFOUND' });
  });

  // what T-024 has to refuse as well
  it.each<readonly [object, string]>([
    [{ name: '1.1.1.1' }, 'checks.config.name_invalid'], [{ expect_cidr: 'anything' }, 'checks.config.expect_cidr_invalid'], [{ expect_cidr: '84.201.147.22' }, 'checks.config.expect_cidr_invalid'],
    [{ expect_cidr: '84.201.147.22/16' }, 'checks.config.expect_cidr_invalid'], [{ type: 'TXT', expect_cidr: '84.201.0.0/16' }, 'checks.config.expect_cidr_invalid'],
    [{ type: 'AAAA', expect_cidr: '84.201.0.0/16' }, 'checks.config.expect_cidr_invalid'],
  ])('is refused when it is saved and when it runs: %j', async (config, issue) => {
    const check = toDnsConfig(DnsConfig('req').parse({ name: 'www.example.com', ...config }));
    expect(validateDnsCheck(check, options).map(({ key }) => key)).toEqual([issue]);
    expect(await runDnsCheck(env, check, options)).toMatchObject({ kind: 'refused', ok: false });
  });
});

describe('tcp', () => {
  it.each([{}, { banner: '220' }, { banner: 'x'.repeat(512) }, { banner: 'я'.repeat(512) }, { port: 65535 }, { host: 'a_b.example.com' }])('runs: %j', async (config) => {
    const check = toTcpConfig(TcpConfig('req').parse({ host: 'smtp.example.com', port: 587, ...config }));
    expect(validateTcpCheck(check, { timeoutMs: 600_000 })).toEqual([]);
    expect(await runTcpCheck(env, check, { timeoutMs: 600_000 })).toMatchObject({ kind: 'failed', code: 'ENOTFOUND' });
  });
});
