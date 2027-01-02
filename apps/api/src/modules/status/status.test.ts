import { describe, expect, it } from 'vitest';
import { StatusPageView } from '@dozor/contracts/status-pages';
import { challengeOf, readCustomDomain } from './domain.ts';
import { availabilityRate, pageView } from './status.controller.ts';
import { ApiError } from '../../app/index.ts';
import { assertComponentIds, keepIds } from './store.ts';

describe('status pages', () => {
  it('keepIds: an unchanged name keeps its id (also after a reorder), each old id once, renamed ones get new ids', () => {
    let n = 0;
    const next = () => `new-${String((n += 1))}`;
    const old = [{ id: 'a', name: 'API' }, { id: 'b', name: 'Web' }, { id: 'c', name: 'API' }];
    expect(keepIds(old, [{ name: 'Web', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'Docs', serviceIds: [] }], next)).toEqual(['b', 'a', 'c', 'new-1', 'new-2']);
    expect(keepIds([], [], next)).toEqual([]);
  });

  it('keepIds (T-269, ComponentInput.id): a named id is kept through a rename; it is never given to another entry by name', () => {
    let n = 0;
    const next = () => `new-${String((n += 1))}`;
    const old = [{ id: 'a', name: 'API' }, { id: 'b', name: 'Web' }];
    // `a` renamed to Gateway; a new entry called API must not take `a` by its old name
    expect(keepIds(old, [{ id: 'a', name: 'Gateway', serviceIds: [] }, { name: 'API', serviceIds: [] }, { name: 'Web', serviceIds: [] }], next)).toEqual(['a', 'new-1', 'b']);
    // swapped names, ids named: each keeps its own
    expect(keepIds(old, [{ id: 'b', name: 'API', serviceIds: [] }, { id: 'a', name: 'Web', serviceIds: [] }], next)).toEqual(['b', 'a']);
  });

  it('assertComponentIds: an id of another page or named twice is refused on its entry; a new page takes no id', () => {
    const old = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
    expect(() => assertComponentIds(old, [{ id: 'a', name: 'A', serviceIds: [] }, { name: 'B', serviceIds: [] }])).not.toThrow();
    const refusal = (fn: () => void): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return null;
    };
    const foreign = refusal(() => assertComponentIds(old, [{ name: 'A', serviceIds: [] }, { id: 'zzz', name: 'Z', serviceIds: [] }]));
    expect(foreign).toBeInstanceOf(ApiError);
    expect(foreign).toMatchObject({ code: 'validation_failed', field: 'body.components.1.id' });
    expect(refusal(() => assertComponentIds(old, [{ id: 'a', name: 'A', serviceIds: [] }, { id: 'a', name: 'A2', serviceIds: [] }]))).toMatchObject({ field: 'body.components.1.id' });
    expect(refusal(() => assertComponentIds([], [{ id: 'a', name: 'A', serviceIds: [] }]))).toMatchObject({ field: 'body.components.0.id' });
    expect(() => keepIds(old, [{ id: 'zzz', name: 'Z', serviceIds: [] }], () => 'x')).toThrow(ApiError);
  });

  it('custom domain: normalised; internal, special-use and IP names refused; null clears', () => {
    expect(readCustomDomain('Status.Example.COM.')).toBe('status.example.com');
    expect(readCustomDomain(null)).toBeNull();
    for (const bad of ['localhost', 'status.local', '127.0.0.1', 'example', `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.com`]) {
      expect(() => readCustomDomain(bad), bad).toThrow();
    }
  });

  it('limits address checks per company and resets after a minute', () => {
    const rate = availabilityRate();
    for (let i = 0; i < 60; i++) expect(rate.hit('a', 0)).toBeNull();
    expect(rate.hit('a', 1000)).toBe(59);
    expect(rate.hit('b', 1000)).toBeNull();
    expect(rate.hit('a', 60_000)).toBeNull();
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
    expect(pageView(page, new Map()).public_url).toBeNull();
    expect(pageView(page, new Map(), 'https://pages.example').public_url).toBe('https://pages.example/acme');
    expect(pageView({ ...page, domainVerifiedAt: new Date(0) }, new Map(), 'https://pages.example').public_url).toBe('https://status.example.com');
    const view = pageView(page, new Map([[row.domain, row]]));
    expect(StatusPageView.safeParse(view).success).toBe(true);
    expect(view.domain_challenge?.name).toBe('_dozor-verification.status.example.com');
    expect(pageView({ ...page, customDomain: null }, new Map()).domain_challenge).toBeNull();
    // a domain whose row is missing (deleted in the domains screen) shows no challenge until verify-domain makes one
    expect(pageView(page, new Map()).domain_challenge).toBeNull();
  });
});
