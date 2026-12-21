// The visitor address passed on to the API (T-408): the socket's, or behind a listed proxy the right-most forwarded address that is
// not a listed proxy; never a value an untrusted client wrote.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from './config';
import {
  MAX_CHAIN,
  MAX_HEADER_CHARS,
  MAX_PROXY_ENTRIES,
  normalizeAddress,
  TrustedProxies,
  trustedProxiesFromEnv,
  visitorAddress,
  visitorAddressOf,
} from './visitor';

const PROXY = '10.0.0.5';
const proxies = TrustedProxies.parse('10.0.0.5, 172.16.0.0/12, 2001:db8:aa::/48');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('normalizeAddress', () => {
  it('IPv4 as is, IPv6 canonical and lower case, IPv4-mapped IPv6 as IPv4', () => {
    expect(normalizeAddress('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeAddress(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(normalizeAddress('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(normalizeAddress('::1')).toBe('::1');
    expect(normalizeAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeAddress('::FFFF:CB00:7107')).toBe('203.0.113.7');
    expect(normalizeAddress('::ffff:255.255.255.255')).toBe('255.255.255.255');
    expect(normalizeAddress('::ffff:0.0.0.0')).toBe('0.0.0.0');
  });

  it('anything that is not a bare address is null', () => {
    for (const bad of [
      '',
      '   ',
      'unknown',
      'evil.example.com',
      '203.0.113.7:8080',
      '[2001:db8::1]',
      '[2001:db8::1]:443',
      'fe80::1%eth0',
      '203.0.113.07',
      '256.0.0.1',
      '203.0.113',
      '1.2.3.4 5.6.7.8',
      '1.2.3.4\u0000',
      '2001:db8::1/64',
      `${'0:'.repeat(40)}1`,
      '"203.0.113.7"',
    ]) {
      expect(normalizeAddress(bad), bad).toBeNull();
    }
  });
});

describe('TrustedProxies.parse (STATUS_TRUSTED_PROXIES)', () => {
  it('unset or blank: no proxy is trusted', () => {
    for (const value of [undefined, '', '   ']) {
      const none = TrustedProxies.parse(value);
      expect(none.size).toBe(0);
      expect(none.trusts('127.0.0.1')).toBe(false);
    }
  });

  it('addresses and CIDR blocks of both families', () => {
    expect(proxies.size).toBe(3);
    expect(proxies.trusts('10.0.0.5')).toBe(true);
    expect(proxies.trusts('10.0.0.6')).toBe(false);
    expect(proxies.trusts('172.16.0.1')).toBe(true);
    expect(proxies.trusts('172.31.255.255')).toBe(true);
    expect(proxies.trusts('172.32.0.0')).toBe(false);
    expect(proxies.trusts('2001:db8:aa:1::9')).toBe(true);
    expect(proxies.trusts('2001:db8:ab::9')).toBe(false);
    expect(proxies.trusts('not an address')).toBe(false);
  });

  it('a block boundary is exact: /32 is one address, /8 its whole block', () => {
    const one = TrustedProxies.parse('192.0.2.1/32');
    expect(one.trusts('192.0.2.1')).toBe(true);
    expect(one.trusts('192.0.2.2')).toBe(false);
    const wide = TrustedProxies.parse('10.0.0.0/8');
    expect(wide.trusts('10.255.255.255')).toBe(true);
    expect(wide.trusts('11.0.0.0')).toBe(false);
  });

  it('an IPv4-mapped entry is the IPv4 address; IPv6 entries are compared in any spelling', () => {
    const mapped = TrustedProxies.parse('::ffff:10.0.0.9, 2001:DB8::1');
    expect(mapped.trusts('10.0.0.9')).toBe(true);
    expect(mapped.trusts('2001:db8::1')).toBe(true);
  });

  it('a wrong entry is a ConfigError naming its position, never its text', () => {
    for (const [value, position] of [
      ['proxy.s3cret.example', 1],
      ['10.0.0.1,', 2],
      ['10.0.0.1/33', 1],
      ['10.0.0.1/7', 1],
      ['0.0.0.0/0', 1],
      ['::/0', 1],
      ['fd00::/31', 1],
      ['2001:db8::/129', 1],
      ['10.0.0.1/08x', 1],
      ['10.0.0.1/8/8', 1],
      ['10.0.0.1, loopback', 2],
      ['fe80::1%eth0', 1],
      ['::ffff:10.0.0.0/104', 1],
      ['[::1]', 1],
      // IPv6 blocks over the ranges with embedded IPv4 (BlockList would match every IPv4 peer against ::/32)
      ['::/32', 1],
      ['10.0.0.5, ::/64', 2],
      ['::/80', 1],
      ['::ffff:0:0/96', 1],
      ['0:0:0:0:0:ffff::/80', 1],
      ['::/96', 1],
      ['::/127', 1],
      ['64:ff9b::/96', 1],
      ['64:ff9b::/64', 1],
      ['64:ff9b::1:0/112', 1],
    ] as const) {
      let caught: unknown = null;
      try {
        TrustedProxies.parse(value);
      } catch (error) {
        caught = error;
      }
      expect(caught, value).toBeInstanceOf(ConfigError);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('STATUS_TRUSTED_PROXIES');
      expect(message).toContain(`entry ${position} `);
      expect(message).not.toContain('s3cret');
    }
  });

  it('a legitimate IPv6 block never trusts an IPv4 peer, mapped or not', () => {
    for (const value of ['2001:db8::/32', 'fd00::/32', '2001:db8:aa::/48', '::1', '2001:db8::1/128']) {
      const list = TrustedProxies.parse(value);
      for (const peer of ['1.2.3.4', '0.0.0.0', '255.255.255.255', '10.0.0.5']) expect(list.trusts(peer), `${value} ${peer}`).toBe(false);
      expect(visitorAddress('::ffff:1.2.3.4', '203.0.113.7', list), value).toBe('1.2.3.4');
    }
    expect(TrustedProxies.parse('2001:db8::/32').trusts('2001:db8:1::1')).toBe(true);
    expect(TrustedProxies.parse('::1').trusts('::1')).toBe(true);
  });

  it(`at most ${MAX_PROXY_ENTRIES} entries`, () => {
    const entries = Array.from({ length: MAX_PROXY_ENTRIES }, (_, i) => `10.0.${i}.1`);
    expect(TrustedProxies.parse(entries.join(',')).size).toBe(MAX_PROXY_ENTRIES);
    expect(() => TrustedProxies.parse([...entries, '10.1.0.1'].join(','))).toThrow(ConfigError);
  });
});

describe('visitorAddress', () => {
  it('no trusted proxy configured: the socket address, any X-Forwarded-For ignored (as before T-408)', () => {
    expect(visitorAddress('10.0.0.5', null, TrustedProxies.none)).toBe('10.0.0.5');
    expect(visitorAddress('10.0.0.5', '198.51.100.1', TrustedProxies.none)).toBe('10.0.0.5');
    expect(visitorAddress('::ffff:10.0.0.5', '198.51.100.1', TrustedProxies.none)).toBe('10.0.0.5');
  });

  it('an untrusted peer with a forged header: the header is ignored', () => {
    expect(visitorAddress('203.0.113.66', '198.51.100.1', proxies)).toBe('203.0.113.66');
    expect(visitorAddress('203.0.113.66', '10.0.0.5, 198.51.100.1', proxies)).toBe('203.0.113.66');
    expect(visitorAddress('2001:db8:ff::1', '198.51.100.1', proxies)).toBe('2001:db8:ff::1');
  });

  it('from a trusted proxy: the right-most address that is not a listed proxy', () => {
    expect(visitorAddress(PROXY, '203.0.113.7', proxies)).toBe('203.0.113.7');
    // what the visitor wrote itself is on the left and is never reached
    expect(visitorAddress(PROXY, '198.51.100.1, 203.0.113.7', proxies)).toBe('203.0.113.7');
    // listed proxies in the chain are skipped
    expect(visitorAddress(PROXY, '198.51.100.1, 203.0.113.7, 172.20.0.3, 10.0.0.5', proxies)).toBe('203.0.113.7');
  });

  it('a visitor that forges a trusted proxy on the left cannot reach past its own address', () => {
    expect(visitorAddress(PROXY, '172.20.0.3, 198.51.100.1, 203.0.113.7', proxies)).toBe('203.0.113.7');
  });

  it('from a trusted proxy without (or with a blank) header: the proxy itself', () => {
    expect(visitorAddress(PROXY, null, proxies)).toBe(PROXY);
    expect(visitorAddress(PROXY, '', proxies)).toBe(PROXY);
    expect(visitorAddress(PROXY, ' , ', proxies)).toBe(PROXY);
  });

  it('every address in the chain a listed proxy: the left-most of them', () => {
    expect(visitorAddress(PROXY, '172.16.0.9, 172.16.0.8', proxies)).toBe('172.16.0.9');
  });

  it('a malformed entry ends the walk at the nearest listed proxy, never forwarding the text', () => {
    expect(visitorAddress(PROXY, 'garbage', proxies)).toBe(PROXY);
    expect(visitorAddress(PROXY, '203.0.113.7:4711', proxies)).toBe(PROXY);
    expect(visitorAddress(PROXY, '[2001:db8::1]', proxies)).toBe(PROXY);
    expect(visitorAddress(PROXY, '203.0.113.7, garbage, 172.16.0.8', proxies)).toBe('172.16.0.8');
    expect(visitorAddress(PROXY, '203.0.113.7,,', proxies)).toBe(PROXY);
    // a malformed entry LEFT of the visitor is never read
    expect(visitorAddress(PROXY, 'garbage, 203.0.113.7', proxies)).toBe('203.0.113.7');
  });

  it('an oversized header is read from its right end only', () => {
    const junk = `${'x'.repeat(MAX_HEADER_CHARS * 4)}, `;
    expect(visitorAddress(PROXY, `${junk}203.0.113.7`, proxies)).toBe('203.0.113.7');
    // a header of only trusted entries past the limit: the cut piece on the left is never read
    const trustedOnly = Array.from({ length: 400 }, () => '172.16.0.8').join(', ');
    expect(trustedOnly.length).toBeGreaterThan(MAX_HEADER_CHARS);
    expect(visitorAddress(PROXY, `198.51.100.1, ${trustedOnly}`, proxies)).toBe('172.16.0.8');
    // an address cut at the limit ("203.0.113.77" -> "3.0.113.77") is not read as another address: padded trusted entries put the
    // cut inside the left-most address while fewer than MAX_CHAIN entries are left
    const target = MAX_HEADER_CHARS - '3.0.113.77'.length;
    const pad = Math.floor((target - 29 * 12) / 29);
    const right = Array.from({ length: 29 }, () => `, ${' '.repeat(pad)}172.16.0.8`).join('');
    const header = `203.0.113.77${' '.repeat(target - right.length)}${right}`;
    expect(header.slice(-MAX_HEADER_CHARS).startsWith('3.0.113.77')).toBe(true);
    expect(visitorAddress(PROXY, header, proxies)).toBe('172.16.0.8');
  });

  it(`at most ${MAX_CHAIN} entries are walked`, () => {
    const chain = (proxiesBefore: number): string => ['203.0.113.7', ...Array.from({ length: proxiesBefore }, () => '172.16.0.8')].join(', ');
    expect(visitorAddress(PROXY, chain(MAX_CHAIN - 1), proxies)).toBe('203.0.113.7');
    expect(visitorAddress(PROXY, chain(MAX_CHAIN), proxies)).toBe('172.16.0.8');
  });

  it('IPv6 and IPv4-mapped addresses of the socket, the chain and the result', () => {
    const v6 = TrustedProxies.parse('2001:db8:aa::/48, ::1');
    expect(visitorAddress('2001:DB8:AA::2', '2001:DB8:1::7', v6)).toBe('2001:db8:1::7');
    expect(visitorAddress('::1', '::ffff:203.0.113.7', v6)).toBe('203.0.113.7');
    // a mapped socket address is the IPv4 proxy
    expect(visitorAddress('::ffff:10.0.0.5', '203.0.113.7', proxies)).toBe('203.0.113.7');
    // a mapped forwarded address of a listed IPv4 proxy is skipped like the plain one
    expect(visitorAddress(PROXY, '203.0.113.7, ::ffff:172.16.0.8', proxies)).toBe('203.0.113.7');
  });

  it('an unknown or malformed socket address: nothing is forwarded', () => {
    expect(visitorAddress(null, '203.0.113.7', proxies)).toBeNull();
    expect(visitorAddress('', '203.0.113.7', proxies)).toBeNull();
    expect(visitorAddress('fe80::1%eth0', '203.0.113.7', proxies)).toBeNull();
  });
});

describe('trustedProxiesFromEnv and visitorAddressOf', () => {
  const request = (forwarded: string | null): Request =>
    new Request('http://status.local/acme', forwarded === null ? {} : { headers: { 'x-forwarded-for': forwarded } });

  it('reads STATUS_TRUSTED_PROXIES on every call', () => {
    const context = { request: request('198.51.100.1, 203.0.113.7'), clientAddress: PROXY };
    expect(visitorAddressOf(context, {})).toBe(PROXY);
    expect(visitorAddressOf(context, { STATUS_TRUSTED_PROXIES: '10.0.0.5' })).toBe('203.0.113.7');
    expect(visitorAddressOf(context, { STATUS_TRUSTED_PROXIES: '10.0.0.6' })).toBe(PROXY);
  });

  it('several X-Forwarded-For headers are one chain (the right-most is the nearest)', () => {
    const headers = new Headers();
    headers.append('x-forwarded-for', '198.51.100.1');
    headers.append('x-forwarded-for', '203.0.113.7');
    const context = { request: new Request('http://status.local/acme', { headers }), clientAddress: PROXY };
    expect(visitorAddressOf(context, { STATUS_TRUSTED_PROXIES: PROXY })).toBe('203.0.113.7');
  });

  it('a broken value is logged once, without the value, and trusts no proxy', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { STATUS_TRUSTED_PROXIES: '10.0.0.5, proxy.s3cret.example' };
    const context = { request: request('203.0.113.7'), clientAddress: PROXY };
    expect(visitorAddressOf(context, env)).toBe(PROXY);
    expect(visitorAddressOf(context, env)).toBe(PROXY);
    expect(trustedProxiesFromEnv(env).size).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('STATUS_TRUSTED_PROXIES: entry 2 ');
    expect(String(log.mock.calls[0]?.[0])).not.toContain('s3cret');
    // fixed: followed again
    expect(visitorAddressOf(context, { STATUS_TRUSTED_PROXIES: PROXY })).toBe('203.0.113.7');
    // the same broken value again is not logged again
    expect(visitorAddressOf(context, env)).toBe(PROXY);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('an address the adapter does not know: nothing is forwarded', () => {
    const context = {
      request: request('203.0.113.7'),
      get clientAddress(): string {
        throw new Error('clientAddress is not available');
      },
    };
    expect(visitorAddressOf(context, { STATUS_TRUSTED_PROXIES: PROXY })).toBeNull();
  });
});

describe('the assumption behind clientAddress', () => {
  it('astro.config.mjs leaves security.allowedDomains unset, so clientAddress is the socket and never X-Forwarded-For', () => {
    // With allowedDomains Astro reports the LEFT-most X-Forwarded-For entry, which any client writes: visitor.ts would then trust it.
    const config = readFileSync(join(import.meta.dirname, '..', '..', 'astro.config.mjs'), 'utf8');
    expect(config).not.toMatch(/allowedDomains|security\s*:/);
  });
});
