import { describe, expect, it } from 'vitest';
import { StatusPageAnswer } from './descriptors.ts';
import { challengeOf, readCustomDomain } from './domain.ts';
import { pageView } from './status.controller.ts';
import { keepIds } from './store.ts';

describe('status pages', () => {
  it('keepIds: an unchanged name keeps its id (also after a reorder), each old id once, renamed ones get new ids', () => {
    let n = 0;
    const next = () => `new-${String((n += 1))}`;
    const old = [{ id: 'a', name: 'API' }, { id: 'b', name: 'Web' }, { id: 'c', name: 'API' }];
    expect(keepIds(old, [{ name: 'Web', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'Docs', serviceIds: [] }], next)).toEqual(['b', 'a', 'c', 'new-1', 'new-2']);
    expect(keepIds([], [], next)).toEqual([]);
  });

  it('custom domain: normalised; internal, special-use and IP names refused; null clears', () => {
    expect(readCustomDomain('Status.Example.COM.')).toBe('status.example.com');
    expect(readCustomDomain(null)).toBeNull();
    for (const bad of ['localhost', 'status.local', '127.0.0.1', 'example', `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.com`]) {
      expect(() => readCustomDomain(bad), bad).toThrow();
    }
  });

  it('the page answer carries the TXT challenge of its domain, null without one, and passes the extended contract', () => {
    const row = { id: 'x', domain: 'status.example.com', method: 'dns' as const, challenge: 'c'.repeat(43), verifiedAt: null, lastCheckedAt: null, createdAt: new Date() };
    expect(challengeOf(row)).toEqual({ type: 'TXT', name: '_dozor-verification.status.example.com', content: `dozor-verification=${'c'.repeat(43)}` });
    const page = {
      id: '018f0000-0000-7000-8000-000000000001',
      name: 'Acme',
      slug: 'acme',
      customDomain: 'status.example.com',
      domainVerifiedAt: null,
      options: { subscriptions: true },
      createdAt: new Date(),
      components: [{ id: '018f0000-0000-7000-8000-000000000002', name: 'API', position: 0, serviceIds: [] }],
    };
    const view = pageView(page, new Map([[row.domain, row]]));
    expect(StatusPageAnswer.safeParse(view).success).toBe(true);
    expect(view.domain_challenge?.name).toBe('_dozor-verification.status.example.com');
    expect(pageView({ ...page, customDomain: null }, new Map()).domain_challenge).toBeNull();
    // a domain whose row is missing (deleted in the domains screen) shows no challenge until verify-domain makes one
    expect(pageView(page, new Map()).domain_challenge).toBeNull();
  });
});
