import { describe, expect, it } from 'vitest';
import { RefusedError } from './errors.ts';
import { hostText, parseHost } from './host.ts';
import { type CheckHeader, secretValues, validateHeaders } from './headers.ts';
import { type UrlRules, checkTarget as checkTargetWith, redirectTarget } from './url.ts';

const RULES: UrlRules = { via: 'agent', allowUnderscoreHosts: true };
const checkTarget = (baseUrl: string, path: string, rules: UrlRules = RULES) => checkTargetWith(baseUrl, path, rules);

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof RefusedError) return error.reason;
    throw error;
  }
  return 'accepted';
};

describe('parseHost', () => {
  it.each([
    ['2130706433', '127.0.0.1'], ['0x7f000001', '127.0.0.1'], ['0177.0.0.1', '127.0.0.1'], ['127.1', '127.0.0.1'], ['0', '0.0.0.0'],
    ['0x7f.1', '127.0.0.1'], ['0251.0376.0251.0376', '169.254.169.254'], ['2852039166', '169.254.169.254'],
    ['１２７.0.0.1', '127.0.0.1'], ['127。0。0。1', '127.0.0.1'], ['127.0.0.1.', '127.0.0.1'],
  ])('%s is the address %s', (text, address) => {
    const host = parseHost(text);
    expect(host?.kind).toBe('ip');
    expect(host === null ? null : hostText(host)).toBe(address);
  });

  it.each([
    ['Example.COM', 'example.com'], ['example.com.', 'example.com'], ['пример.рф', 'xn--e1afmkfd.xn--p1ai'],
    ['_dmarc.example.com', '_dmarc.example.com'], ['localhost', 'localhost'],
  ])('%s is the name %s', (text, name) => {
    expect(parseHost(text)).toEqual({ kind: 'name', name });
  });

  it.each(['::1', '[::1]', '2606:4700::1111', '::ffff:127.0.0.1'])('%s is an IPv6 address', (text) => {
    expect(parseHost(text)).toMatchObject({ kind: 'ip', ip: { family: 6 } });
  });

  it.each([
    '', '.', '..', 'a..b', '.a.com', 'a.com..', 'a b.com', 'a\tb', 'a\nb', 'a\u0000b', 'user@a.com', 'a.com/x', 'a.com?x', 'a.com#x', 'a%41.com', 'a\\b',
    'fe80::1%eth0', '[fe80::1%25eth0]', '[127.0.0.1]', '[]', '127.0.0.1:80', 'a.com:80', '1.2.3.4.5', 'foo.0x10', 'foo.1', '256.1.1.1',
    '-a.com', 'a-.com', 'a!.com', `${'a'.repeat(64)}.com`, `${'a.'.repeat(130)}com`, 'x'.repeat(2000),
  ])('refuses %j', (text) => {
    expect(parseHost(text)).toBeNull();
  });

  it('refuses what is not text', () => {
    const values: unknown[] = [undefined, null, 1, {}, ['127.0.0.1']];
    expect(values.map((value) => parseHost(value as string))).toEqual([null, null, null, null, null]);
  });
});

describe('checkTarget', () => {
  it('puts the path behind the base URL', () => {
    expect(checkTarget('https://api.example.com/v1/', '/health?deep=1').url.href).toBe('https://api.example.com/v1/health?deep=1');
    expect(checkTarget('https://api.example.com', '/health').port).toBe(443);
    expect(checkTarget('http://api.example.com', '/health').port).toBe(80);
    expect(checkTarget('https://api.example.com:8443/', '/').port).toBe(8443);
  });

  it.each([
    ['ftp://example.com', 'scheme_forbidden'], ['file:///etc/passwd', 'scheme_forbidden'], ['gopher://example.com', 'scheme_forbidden'],
    ['ws://example.com', 'scheme_forbidden'], ['javascript:alert(1)', 'url_invalid'], ['unix:/var/run/docker.sock', 'url_invalid'],
    ['https://user:pass@example.com', 'credentials_in_url'], ['https://user@example.com', 'credentials_in_url'],
    ['https://:pass@example.com', 'credentials_in_url'],
    ['https://example.com?x=1', 'url_invalid'], ['https://example.com/#x', 'url_invalid'], ['https://example.com\\@evil.com', 'url_invalid'],
    ['https://exa\nmple.com', 'url_invalid'], ['', 'url_invalid'], ['example.com', 'url_invalid'],
    ['https://', 'url_invalid'], ['https://[fe80::1%25eth0]', 'url_invalid'], ['https://example.com:99999', 'url_invalid'],
    [`https://example.com/${'a'.repeat(9000)}`, 'url_invalid'], ['https://a..b', 'url_invalid'], ['https://%31%32%37.0.0.1', 'url_invalid'], ['https://example.com.', 'url_invalid'],
  ])('%s: %s', (base, reason) => {
    expect(reasonOf(() => checkTarget(base, '/'))).toBe(reason);
  });

  it.each(['@evil.com/', '.evil.com/', ':8080/', '//evil.com/', '/\\evil.com', '/a\r\nX: y', '/a b', '/a#b', '', 'health'])(
    'the path %j cannot leave the base URL',
    (path) => {
      expect(reasonOf(() => checkTarget('https://example.com', path))).toBe('url_invalid');
    },
  );

  it.each([
    '/..', '/../admin', '/../../admin', '/x/../../admin', '/%2e%2e/admin', '/%2E%2e/admin', '/.%2e/admin', '/%252e%252e/admin', '/./x', '/%2e/x', '/..?x=1', '/a/..', '/%5c..',
  ])('the path %s cannot leave the base path', (path) => {
    expect(reasonOf(() => checkTarget('https://example.com/service/v1', path))).toBe('url_invalid');
  });

  it('dots that are not a segment are ordinary', () => {
    expect(checkTarget('https://example.com/v1', '/..a/b../.well-known/x?y=../z').url.href).toBe('https://example.com/v1/..a/b../.well-known/x?y=../z');
  });

  it('cloud checks take https names only, the agent also http and addresses', () => {
    const cloud: UrlRules = { via: 'cloud', allowUnderscoreHosts: false };
    expect(reasonOf(() => checkTarget('http://example.com', '/', cloud))).toBe('scheme_forbidden');
    expect(reasonOf(() => checkTarget('https://1.2.3.4', '/', cloud))).toBe('host_invalid');
    expect(reasonOf(() => checkTarget('https://2130706433', '/', cloud))).toBe('host_invalid');
    expect(reasonOf(() => checkTarget('https://my_service.example.com', '/', cloud))).toBe('url_invalid');
    expect(reasonOf(() => checkTarget('https://example.com', '/', cloud))).toBe('accepted');
    expect(reasonOf(() => checkTarget('http://1.2.3.4', '/'))).toBe('accepted');
  });

  it('refuses what is not text', () => {
    expect(reasonOf(() => checkTarget(undefined as unknown as string, '/'))).toBe('url_invalid');
    expect(reasonOf(() => checkTarget('https://example.com', undefined as unknown as string))).toBe('url_invalid');
  });
});

describe('redirectTarget', () => {
  const from = checkTarget('https://example.com/a', '/b/c');

  it('resolves relative and absolute addresses', () => {
    expect(redirectTarget(from, 'd?x=1', false).url.href).toBe('https://example.com/a/b/d?x=1');
    expect(redirectTarget(from, '//other.com/x', false).url.href).toBe('https://other.com/x');
  });

  it.each([
    ['http://example.com/', 'redirect_downgrade'], ['file:///etc/passwd', 'scheme_forbidden'], ['https://u:p@example.com/', 'credentials_in_url'],
    ['//user@example.com/', 'credentials_in_url'], ['https://', 'url_invalid'], ['', 'url_invalid'], ['https://a..b/', 'host_invalid'],
    [`/${'a'.repeat(9000)}`, 'url_invalid'],
  ])('%s: %s', (location, reason) => {
    expect(reasonOf(() => redirectTarget(from, location, false))).toBe(reason);
  });

  it('a downgrade only when the policy of the check allows it', () => {
    expect(redirectTarget(from, 'http://example.com/', true).secure).toBe(false);
  });
});

describe('headers', () => {
  const header = (name: string, value = 'v', secret = false): CheckHeader => ({ name, value, secret });
  const keys = (headers: readonly CheckHeader[]): readonly string[] => validateHeaders(headers, 8192).map((issue) => issue.key);

  it('accepts ordinary headers, also latin-1 values', () => {
    expect(keys([header('Authorization', 'Bearer abc', true), header('X-Trace', 'caf\xe9\tx'), header('X-Empty', '')])).toEqual([]);
  });

  it.each([
    'Host', 'host', 'HOST', 'Connection', 'Keep-Alive', 'Proxy-Connection', 'Proxy-Authorization', 'TE', 'Trailer', 'Transfer-Encoding',
    'Content-Length', 'Upgrade', 'Expect', 'HTTP2-Settings',
  ])('refuses %s', (name) => {
    expect(keys([header(name)])).toEqual(['checks.config.header_forbidden']);
  });

  it.each(['', 'a b', 'a:b', 'a\r\nb', 'a\u0000', 'заголовок', ':authority', 'x'.repeat(101)])('refuses the name %j', (name) => {
    expect(keys([header(name)])).toEqual(['checks.config.header_name_invalid']);
  });

  it.each(['a\r\nHost: evil', 'a\nb', 'a\rb', 'a\u0000b', 'a\x7f', 'a\x85b', 'тест', '😀', 'x'.repeat(4137)])('refuses the value %j', (value) => {
    expect(keys([header('X-A', value)])).toEqual(['checks.config.header_value_invalid']);
  });

  it('accepts duplicates and __proto__: they are sent as they are', () => {
    expect(keys([header('X-A'), header('x-a'), header('__proto__')])).toEqual([]);
  });

  it('refuses too many and too long, exactly at the bounds', () => {
    expect(keys(Array.from({ length: 50 }, (_, i) => header(`x-${i}`)))).toEqual([]);
    expect(keys(Array.from({ length: 51 }, (_, i) => header(`x-${i}`)))).toEqual(['checks.config.headers_too_many']);
    const long = [header('a', 'x'.repeat(4000)), header('b', 'x'.repeat(4000)), header('c', 'x'.repeat(189))];
    expect(validateHeaders(long, 8192)).toEqual([]);
    expect(validateHeaders(long, 8191).map((issue) => issue.key)).toEqual(['checks.config.headers_too_long']);
    expect(validateHeaders([header('a')], Number.NaN).map((issue) => issue.key)).toEqual(['checks.config.headers_too_long']);
  });

  it('refuses malformed data', () => {
    expect(keys(null as unknown as CheckHeader[])).toEqual(['checks.config.headers_invalid']);
    expect(keys([null as unknown as CheckHeader])).toEqual(['checks.config.header_name_invalid']);
    expect(keys([{ name: 'a', value: 1, secret: false } as unknown as CheckHeader])).toEqual(['checks.config.header_value_invalid']);
    expect(keys([{ name: 'a', value: 'b' } as unknown as CheckHeader])).toEqual(['checks.config.header_secret_flag_invalid']);
  });

  it('never repeats the text of a refused header', () => {
    expect(JSON.stringify(validateHeaders([header('a\r\nSECRET', 'SECRET\n')], 8192))).not.toContain('SECRET');
  });

  it('knows secret headers without the mark', () => {
    const values = secretValues([
      header('authorization', 'v1'), header('Cookie', 'v2'), header('X-Api-Key', 'v3'), header('x-auth-token', 'v4'), header('X-Trace', 'v5'), header('X-Mine', 'v6', true),
    ]);
    expect(values).toEqual(['v1', 'v2', 'v3', 'v4', 'v6']);
  });
});
