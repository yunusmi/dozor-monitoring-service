import { describe, expect, it } from 'vitest';
import { parseNetworks } from '../onboarding/contract';
import { messages as onboarding } from '../onboarding/messages';
import { parseDiscoveryCidrs } from './contract';
import { parseCidrs } from './install';
import { messages } from './messages';

const many = (count: number, at: (i: number) => string): string => Array.from({ length: count }, (_, i) => at(i)).join(', ');

describe('discovery networks of T3: the rule of the contract (T-414)', () => {
  it('takes private IPv4 networks up to the limits, exactly at them included', () => {
    expect(parseDiscoveryCidrs('10.0.4.0/24')).toEqual({ cidrs: ['10.0.4.0/24'], problem: null });
    expect(parseDiscoveryCidrs(' 172.16.0.0/24,\n192.168.1.0/24  100.64.0.0/24 ,, ')).toEqual({
      cidrs: ['172.16.0.0/24', '192.168.1.0/24', '100.64.0.0/24'],
      problem: null,
    });
    // 4096 addresses exactly
    expect(parseDiscoveryCidrs('10.0.0.0/20').problem).toBeNull();
    expect(parseDiscoveryCidrs(many(16, (i) => `10.0.${i}.0/24`)).problem).toBeNull();
    // 100 networks exactly
    expect(parseDiscoveryCidrs(many(100, (i) => `10.0.0.${i}/32`)).problem).toBeNull();
  });

  it('refuses IPv6, host bits and anything that is not an IPv4 network, naming the entries', () => {
    expect(parseDiscoveryCidrs('fd00::/8, 10.0.4.1/24, 10.0.5.0/24, 10.0.4.0, 10.0.4.0/33').problem).toEqual({
      kind: 'invalid',
      items: ['fd00::/8', '10.0.4.1/24', '10.0.4.0', '10.0.4.0/33'],
    });
    // the allowed networks still take IPv6: only discovery has the narrow rule
    expect(parseCidrs('fd00::/8').invalid).toEqual([]);
  });

  it('refuses public networks, also the ones next to a private range', () => {
    expect(parseDiscoveryCidrs('10.0.4.0/24 8.8.8.0/24 172.32.0.0/24 100.128.0.0/24').problem).toEqual({
      kind: 'not_private',
      items: ['8.8.8.0/24', '172.32.0.0/24', '100.128.0.0/24'],
    });
  });

  it('refuses more than 4096 addresses together, more than 100 networks and an empty list', () => {
    expect(parseDiscoveryCidrs('10.0.0.0/19').problem).toEqual({ kind: 'too_large', addresses: 8192 });
    expect(parseDiscoveryCidrs('10.0.0.0/20, 10.0.16.0/32').problem).toEqual({ kind: 'too_large', addresses: 4097 });
    expect(parseDiscoveryCidrs(many(101, (i) => `10.0.0.${i}/32`)).problem).toEqual({ kind: 'too_many' });
    expect(parseDiscoveryCidrs(' ,\n ').problem).toEqual({ kind: 'empty' });
  });

  it('counts a repeat once, as the command and the request carry it once', () => {
    expect(parseDiscoveryCidrs('10.0.0.0/20, 10.0.0.0/20')).toEqual({ cidrs: ['10.0.0.0/20'], problem: null });
  });

  it('refuses networks the allow list of the install commands could not take', () => {
    expect(parseDiscoveryCidrs(many(99, (i) => `172.16.0.${i}/32`)).problem).toEqual({ kind: 'allow_too_many', outside: 99, max: 98 });
  });

  it('gives the same reason as the onboarding form O4 for every list', () => {
    const lists = [
      '',
      '10.0.4.0/24',
      'fd00::/8',
      '10.0.4.1/24',
      '8.8.8.0/24',
      '10.0.0.0/19',
      '10.0.0.0/20 10.0.0.0/20',
      many(101, (i) => `10.0.0.${i}/32`),
      many(99, (i) => `172.16.0.${i}/32`),
      'a,b\nc',
    ];
    for (const raw of lists) expect(parseDiscoveryCidrs(raw), raw).toEqual(parseNetworks(raw));
  });

  it('says it in the words of O4, ru and en', () => {
    const pairs = [
      ['discoveryNetworksHint', 'scanNetworksHint'],
      ['discoveryEmpty', 'scanEmpty'],
      ['discoveryInvalid', 'scanInvalid'],
      ['discoveryPublic', 'scanPublic'],
      ['discoveryTooMany', 'scanTooMany'],
      ['discoveryTooLarge', 'scanTooLarge'],
      ['discoveryAllowTooMany', 'scanAllowTooMany'],
    ] as const;
    for (const locale of ['ru', 'en'] as const) {
      for (const [mine, theirs] of pairs) expect(messages[locale][mine], `${locale} ${mine}`).toBe(onboarding[locale][theirs]);
    }
  });
});
