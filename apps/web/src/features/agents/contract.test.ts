import { describe, expect, it } from 'vitest';
import { parseNetworks } from '../onboarding/contract';
import { messages as onboarding } from '../onboarding/messages';
import { formDiscoveryProblem, parseDiscoveryCidrs } from './contract';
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

  describe('the T3 form: every reason of the contract, then inside the typed allowed networks (I-1)', () => {
    const form = (raw: string, allow: readonly string[]) => formDiscoveryProblem(parseDiscoveryCidrs(raw), allow);

    it('takes a network inside one allowed network, the same network included', () => {
      expect(form('10.0.4.0/24, 10.0.8.0/24', ['10.0.0.0/8', '10.0.8.0/24'])).toBeNull();
      expect(form('192.168.1.0/24', ['10.0.0.0/8', '192.168.1.0/24'])).toBeNull();
      expect(form('10.0.4.7/32', ['10.0.4.0/24'])).toBeNull();
    });

    it('refuses the networks outside, in their order, and never widens the allowed ones', () => {
      const allow = ['10.0.0.0/8'];
      expect(form('10.0.4.0/24 192.168.1.0/24 172.16.0.0/24', allow)).toEqual({ kind: 'not_allowed', items: ['192.168.1.0/24', '172.16.0.0/24'] });
      expect(allow).toEqual(['10.0.0.0/8']);
      // partly inside, or covered only by two allowed networks together: outside
      expect(form('10.0.4.0/24', ['10.0.4.0/25'])).toEqual({ kind: 'not_allowed', items: ['10.0.4.0/24'] });
      expect(form('10.0.4.0/23', ['10.0.4.0/24', '10.0.5.0/24'])).toEqual({ kind: 'not_allowed', items: ['10.0.4.0/23'] });
      // an IPv6 or a broken allowed entry contains nothing; no allowed networks at all: everything is outside
      expect(form('10.0.4.0/24', ['fd00::/8', 'nonsense'])).toEqual({ kind: 'not_allowed', items: ['10.0.4.0/24'] });
      expect(form('10.0.4.0/24', [])).toEqual({ kind: 'not_allowed', items: ['10.0.4.0/24'] });
    });

    it('says the reasons of the contract first', () => {
      expect(form('fd00::/8 192.168.1.0/24', ['10.0.0.0/8'])).toEqual({ kind: 'invalid', items: ['fd00::/8'] });
      expect(form('8.8.8.0/24', ['0.0.0.0/0'])).toEqual({ kind: 'not_private', items: ['8.8.8.0/24'] });
      expect(form('10.0.0.0/16', ['10.0.0.0/8'])).toEqual({ kind: 'too_large', addresses: 65536 });
      expect(form('', ['10.0.0.0/8'])).toEqual({ kind: 'empty' });
    });

    it('keeps every reason of the contract, allow_too_many included: POST /agents refuses that list too', () => {
      const raw = many(99, (i) => `172.16.0.${i}/32`);
      // inside the allowed networks, so only the contract's reason is left
      expect(form(raw, ['172.16.0.0/12'])).toEqual({ kind: 'allow_too_many', outside: 99, max: 98 });
      expect(form(raw, ['172.16.0.0/12'])).toEqual(parseDiscoveryCidrs(raw).problem);
    });

    it('a list that breaks a contract reason AND lies outside the allowed networks: the contract reason first', () => {
      // all 99 outside 10.0.0.0/8 as well
      expect(form(many(99, (i) => `172.16.0.${i}/32`), ['10.0.0.0/8'])).toEqual({ kind: 'allow_too_many', outside: 99, max: 98 });
      // public and outside
      expect(form('192.168.1.0/24 8.8.8.0/24', ['10.0.0.0/8'])).toEqual({ kind: 'not_private', items: ['8.8.8.0/24'] });
      // too large and outside
      expect(form('172.16.0.0/16', ['10.0.0.0/8'])).toEqual({ kind: 'too_large', addresses: 65536 });
    });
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
