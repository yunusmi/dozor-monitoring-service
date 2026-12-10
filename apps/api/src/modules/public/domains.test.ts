// The page of a custom domain (T-294): the Host a browser sends, normalised to the stored name, and the per-process cache.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { DomainAnswer, DomainParams, MAX_HOST_PARAM, publicDomain } from '@dozor/contracts/public';
import { publicSet } from './descriptors.ts';
import { DomainCache, type DomainReader, evictDomains, MAX_HOST_INPUT, normaliseHost } from './domains.ts';

const NOW = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));

describe('normaliseHost', () => {
  it('lower case, without the port and the final dot', () => {
    expect(normaliseHost('status.acme.com')).toBe('status.acme.com');
    expect(normaliseHost('Status.ACME.com')).toBe('status.acme.com');
    expect(normaliseHost('status.acme.com:8443')).toBe('status.acme.com');
    expect(normaliseHost('status.acme.com.')).toBe('status.acme.com');
    expect(normaliseHost('STATUS.acme.com.:443')).toBe('status.acme.com');
  });

  it('the name rules of the domains module: no address, no single label, no special-use or unicode name', () => {
    for (const bad of [
      '',
      'localhost',
      'localhost:4321',
      'acme',
      '127.0.0.1',
      '127.0.0.1:80',
      '0x7f.1',
      '[::1]',
      '[::1]:443',
      '::1',
      'status.acme.local',
      'status.acme.test',
      'статус.рф',
      'xn--80ak6aa92e.com',
      '*.acme.com',
      '.acme.com',
      'acme..com',
      'status.acme.com:',
      'status.acme.com:99999999',
      'status.acme.com:443:443',
      `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(130)}com`,
    ]) {
      expect(normaliseHost(bad), bad).toBeNull();
    }
  });

  it('hostile strings are refused, never passed on', () => {
    for (const bad of [
      'acme.com/../admin',
      'acme.com/x',
      'acme.com?x=1',
      'acme.com#x',
      'user@acme.com',
      'acme.com\r\nx-evil: 1',
      'acme.com\u0000.evil.com',
      "acme.com' OR '1'='1",
      'acme.com%2fx',
      'acme.com acme.org',
      'acme.com,acme.org',
      'a'.repeat(MAX_HOST_INPUT + 1),
    ]) {
      expect(normaliseHost(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('domain descriptor', () => {
  it('under both prefixes of Q-68; the host is bounded text, the answer a slug', () => {
    expect(publicSet('/public/v1').domain.path).toBe('/public/v1/domains/{host}');
    expect(publicSet('/api/public/v1').domain.path).toBe('/api/public/v1/domains/{host}');
    expect(publicSet('/api/public/v1').domain.id).toBe('public.domain.api');
    expect(DomainParams.safeParse({ host: 'status.acme.com:443' }).success).toBe(true);
    expect(DomainParams.safeParse({ host: 'x'.repeat(261) }).success).toBe(false);
    expect(DomainParams.safeParse({ host: 'a\u0000b.com' }).success).toBe(false);
    expect(DomainAnswer.safeParse({ page: 'acme' }).success).toBe(true);
    expect(DomainAnswer.safeParse({ page: 'Acme Inc' }).success).toBe(false);
  });

  it('is the contract descriptor (T-295): the local TODO-contract is gone, the bound of {host} is the one the handler reads', () => {
    expect(publicSet('/public/v1').domain).toBe(publicDomain);
    expect(publicSet('/api/public/v1').domain).toMatchObject({ params: DomainParams, response: DomainAnswer, auth: publicDomain.auth });
    expect(MAX_HOST_INPUT).toBe(MAX_HOST_PARAM);
  });
});

describe('domain cache', () => {
  function reader(rows: Record<string, string>, gate?: Promise<void>): DomainReader & { reads: string[] } {
    const reads: string[] = [];
    const read = async <T,>(host: string, fn: (scope: never) => Promise<T>): Promise<T> => {
      reads.push(host);
      if (gate !== undefined) await gate;
      const slug = rows[host];
      return fn({ query: () => Promise.resolve(slug === undefined ? [] : [{ slug }]) } as never);
    };
    return Object.assign(read, { reads });
  }

  const notFound = (error: unknown): boolean => error instanceof ApiError && error.code === 'not_found';

  it('a verified host: one read per 30 s; a time from the future is not believed', async () => {
    const r = reader({ 'status.acme.com': 'acme' });
    const cache = new DomainCache();
    expect(await cache.get(r, 'status.acme.com', NOW)).toBe('acme');
    expect(await cache.get(r, 'status.acme.com', new Date(NOW.getTime() + 29_999))).toBe('acme');
    expect(r.reads).toHaveLength(1);
    await cache.get(r, 'status.acme.com', new Date(NOW.getTime() + 30_000));
    expect(r.reads).toHaveLength(2);
    await cache.get(r, 'status.acme.com', new Date(NOW.getTime() - 60_000));
    expect(r.reads).toHaveLength(3);
  });

  it('an unknown host is 404 and not kept (made-up names cannot evict real ones)', async () => {
    const r = reader({});
    const cache = new DomainCache();
    await expect(cache.get(r, 'nobody.example.org', NOW)).rejects.toSatisfy(notFound);
    await expect(cache.get(r, 'nobody.example.org', NOW)).rejects.toSatisfy(notFound);
    expect(r.reads).toHaveLength(2);
    expect(cache.size).toBe(0);
    expect(cache.reading).toBe(0);
  });

  it('parallel misses of one host share one read; a failed read is not kept', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const r = reader({ 'status.acme.com': 'acme' }, gate);
    const cache = new DomainCache();
    const both = Promise.all([cache.get(r, 'status.acme.com', NOW), cache.get(r, 'status.acme.com', NOW)]);
    open();
    expect(await both).toEqual(['acme', 'acme']);
    expect(r.reads).toHaveLength(1);

    const failing: DomainReader = () => Promise.reject(new Error('database down'));
    const other = new DomainCache();
    await expect(other.get(failing, 'status.acme.com', NOW)).rejects.toThrow('database down');
    expect(other.reading).toBe(0);
    expect(await other.get(r, 'status.acme.com', NOW)).toBe('acme');
  });

  it('bounded: the oldest host goes first; an eviction during a read keeps that read out of the cache', async () => {
    const r = reader({ 'a.acme.com': 'aaa', 'b.acme.com': 'bbb', 'c.acme.com': 'ccc' });
    const cache = new DomainCache(30_000, 2);
    for (const host of ['a.acme.com', 'b.acme.com', 'c.acme.com']) await cache.get(r, host, NOW);
    expect(cache.size).toBe(2);
    await cache.get(r, 'a.acme.com', NOW);
    expect(r.reads).toHaveLength(4);

    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow = reader({ 'd.acme.com': 'ddd' }, gate);
    const fresh = new DomainCache();
    const pending = fresh.get(slow, 'd.acme.com', NOW);
    fresh.evict('d.acme.com');
    open();
    expect(await pending).toBe('ddd');
    expect(fresh.size).toBe(0);
  });

  it('evictDomains (T-309): the named hosts leave every cache of the process, others and null stay as they are', async () => {
    const r = reader({ 'a.acme.com': 'aaa', 'b.acme.com': 'bbb' });
    const first = new DomainCache();
    const second = new DomainCache();
    for (const cache of [first, second]) for (const host of ['a.acme.com', 'b.acme.com']) await cache.get(r, host, NOW);
    expect(r.reads).toHaveLength(4);
    evictDomains(['a.acme.com', null]);
    expect([first.size, second.size]).toEqual([1, 1]);
    // b is still a hit in both; a is read again in both.
    for (const cache of [first, second]) for (const host of ['a.acme.com', 'b.acme.com']) await cache.get(r, host, NOW);
    expect(r.reads.slice(4)).toEqual(['a.acme.com', 'a.acme.com']);
    evictDomains([]);
    expect([first.size, second.size]).toEqual([2, 2]);
  });

  it('evictDomains during a read: the waiters get the read, the cache does not keep it', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow = reader({ 'e.acme.com': 'eee' }, gate);
    const cache = new DomainCache();
    const pending = cache.get(slow, 'e.acme.com', NOW);
    evictDomains(['e.acme.com']);
    expect(cache.reading).toBe(0);
    open();
    expect(await pending).toBe('eee');
    expect(cache.size).toBe(0);
  });
});
