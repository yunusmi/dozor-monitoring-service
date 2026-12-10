// Which status page claims a confirmation that ends releases (T-356): the coverage rules of name.ts, without the database.
import { describe, expect, it } from 'vitest';
import { type Claim, confirmedOf, uncoveredClaims } from './claims.ts';
import { DOMAIN_RULES, type DomainRules } from './name.ts';

const at = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
const claim = (customDomain: string): Claim => ({ id: customDomain, customDomain, domainVerifiedAt: at });
const names = (claims: readonly Claim[]): string[] => claims.map((entry) => entry.customDomain);

describe('uncoveredClaims', () => {
  const claims = ['example.com', 'www.example.com', 'a.b.example.com', 'badexample.com', 'example.com.evil.org', 'other.org'].map(claim);

  it('a DNS domain releases its own name and every name below it; never a look-alike or another name', () => {
    expect(names(uncoveredClaims(claims, { domain: 'example.com', method: 'dns' }, [], DOMAIN_RULES))).toEqual(['example.com', 'www.example.com', 'a.b.example.com']);
  });

  it('a file domain releases only its own host', () => {
    expect(names(uncoveredClaims(claims, { domain: 'example.com', method: 'file' }, [], DOMAIN_RULES))).toEqual(['example.com']);
  });

  it('a claim another confirmed domain covers is kept: a DNS parent, the exact host by file, a DNS domain between', () => {
    const ended = { domain: 'example.com', method: 'dns' } as const;
    expect(names(uncoveredClaims(claims, ended, [{ domain: 'example.com', method: 'file' }], DOMAIN_RULES))).toEqual(['www.example.com', 'a.b.example.com']);
    expect(names(uncoveredClaims(claims, ended, [{ domain: 'www.example.com', method: 'file' }], DOMAIN_RULES))).toEqual(['example.com', 'a.b.example.com']);
    expect(names(uncoveredClaims(claims, ended, [{ domain: 'b.example.com', method: 'dns' }], DOMAIN_RULES))).toEqual(['example.com', 'www.example.com']);
    // A file proof of a parent covers no name below it.
    expect(names(uncoveredClaims(claims, ended, [{ domain: 'b.example.com', method: 'file' }], DOMAIN_RULES))).toEqual(['example.com', 'www.example.com', 'a.b.example.com']);
  });

  it('a DNS parent that remains keeps everything below it', () => {
    const below = [claim('www.shop.example.com'), claim('shop.example.com')];
    expect(uncoveredClaims(below, { domain: 'shop.example.com', method: 'dns' }, [{ domain: 'example.com', method: 'dns' }], DOMAIN_RULES)).toEqual([]);
  });

  it('follows the rules it is given (exact coverage for DNS too)', () => {
    const exact: DomainRules = { ...DOMAIN_RULES, coverage: { dns: 'exact', file: 'exact' } };
    expect(names(uncoveredClaims(claims, { domain: 'example.com', method: 'dns' }, [], exact))).toEqual(['example.com']);
  });

  it('a page that is not confirmed is never released (the lock reads every page by its name)', () => {
    const pages: Claim[] = [{ id: 'p1', customDomain: 'example.com', domainVerifiedAt: null }, claim('www.example.com')];
    expect(names(uncoveredClaims(pages, { domain: 'example.com', method: 'dns' }, [], DOMAIN_RULES))).toEqual(['www.example.com']);
  });

  it('nothing to release: no claims, or the ended domain covers none', () => {
    expect(uncoveredClaims([], { domain: 'example.com', method: 'dns' }, [], DOMAIN_RULES)).toEqual([]);
    expect(uncoveredClaims([claim('other.org')], { domain: 'example.com', method: 'dns' }, [], DOMAIN_RULES)).toEqual([]);
  });
});

describe('confirmedOf', () => {
  it('keeps the confirmed rows only, as name and method', () => {
    const rows = [
      { domain: 'a.com', method: 'dns' as const, verifiedAt: at },
      { domain: 'b.com', method: 'file' as const, verifiedAt: null },
      { domain: 'c.com', method: 'file' as const, verifiedAt: at },
    ];
    expect(confirmedOf(rows)).toEqual([
      { domain: 'a.com', method: 'dns' },
      { domain: 'c.com', method: 'file' },
    ]);
  });
});
