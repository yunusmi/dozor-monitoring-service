// Config, logger, audit diff, paging, idempotency helpers and the rate limiter: the parts without HTTP and database (and the T-173
// wiring of createApi with a database stand-in).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { isBoundedJsonObject } from '@dozor/contracts/common';
import { idempotencyMac } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { DbError, type UserScope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { auditSnapshot, buildDiff, isSecretKey, MAX_DIFF_BYTES } from './audit.ts';
import { createApi } from './bootstrap.ts';
import { ConfigError, loadConfig, proxyHint, REQUIRED_ENV } from './config.ts';
import { ApiError, FoundationError } from './errors.ts';
import {
  canonicalJson,
  canonicalRequest,
  IdempotentCall,
  type IdempotencyOwner,
  legacyRequestHash,
  readIdempotencyKey,
  requestHash,
  sha256,
} from './idempotency.ts';
import { createLogger, type LogLevel } from './logger.ts';
import { decodeCursor, encodeCursor, keysetQuery, toPage } from './pagination.ts';
import { addressKey, ForwardedHeaderWarning, RateLimiter } from './rate-limit.ts';
import { AMQP_URL, type ApiDatabase, type ApiModels } from './tokens.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
const keyring = parseKeyring(KEY);
const otherKeyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const URL_OK = 'postgresql://dozor_app:s3cret-pw@127.0.0.1:54329/dozor_t251';

describe('config: DATABASE_URL and ENCRYPTION_KEY only', () => {
  it('starts from the two variables, the rest has defaults', () => {
    expect(REQUIRED_ENV).toEqual(['DATABASE_URL', 'ENCRYPTION_KEY']);
    const config = loadConfig({ DATABASE_URL: URL_OK, ENCRYPTION_KEY: KEY });
    expect(config).toMatchObject({ port: 3000, host: '0.0.0.0', database: { host: '127.0.0.1', database: 'dozor_t251', tls: false } });
    expect(config.keyring.activeKeyId).toBe('k1');
    expect(loadConfig({ DATABASE_URL: 'postgresql://u:p@db.internal:5432/dozor', ENCRYPTION_KEY: KEY }).database.tls).toEqual({});
  });

  it('names the variable and the problem, never the value', () => {
    expect(() => loadConfig({ ENCRYPTION_KEY: KEY })).toThrow(new ConfigError('DATABASE_URL is not set'));
    expect(() => loadConfig({ DATABASE_URL: URL_OK })).toThrow(/ENCRYPTION_KEY is not set/);
    for (const env of [
      { DATABASE_URL: `${URL_OK}?sslmode=disable`, ENCRYPTION_KEY: KEY },
      { DATABASE_URL: 'mysql://dozor_app:s3cret-pw@x/y', ENCRYPTION_KEY: KEY },
      { DATABASE_URL: URL_OK, ENCRYPTION_KEY: 'k1:active:s3cret-pw' },
      { DATABASE_URL: URL_OK, ENCRYPTION_KEY: KEY, PORT: 's3cret-pw' },
    ]) {
      let message = '';
      try {
        loadConfig(env);
      } catch (error) {
        message = error instanceof ConfigError ? error.message : 'other';
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('s3cret');
    }
  });
});

describe('config: AMQP_URL (T-173, the rule of the worker)', () => {
  const base = { DATABASE_URL: URL_OK, ENCRYPTION_KEY: KEY };
  const messageOf = (value: string): string => {
    try {
      loadConfig({ ...base, AMQP_URL: value });
    } catch (error) {
      return error instanceof ConfigError ? error.message : 'other';
    }
    return '';
  };

  it('unset or empty: no broker', () => {
    expect(loadConfig(base).amqpUrl).toBeNull();
    expect(loadConfig({ ...base, AMQP_URL: '' }).amqpUrl).toBeNull();
  });

  it('amqp:// on this machine, amqps:// anywhere, as given', () => {
    for (const url of [
      'amqp://u:s3cret@127.0.0.1:5672/v',
      'amqp://u:s3cret@localhost/v',
      'amqp://u:s3cret@[::1]:5672/v',
      'amqps://u:s3cret@broker.internal:5671/v',
      'amqps://u:s3cret@127.0.0.1/v',
    ]) {
      expect(loadConfig({ ...base, AMQP_URL: url }).amqpUrl).toBe(url);
    }
  });

  it('refuses a remote amqp://, another protocol and a non-URL, naming the variable and never the value', () => {
    expect(messageOf('amqp://u:s3cret@broker.internal:5672/v')).toBe('AMQP_URL: a remote host needs TLS');
    expect(messageOf('amqp://u:s3cret@127.0.0.2/v')).toBe('AMQP_URL: a remote host needs TLS');
    expect(messageOf('http://u:s3cret@127.0.0.1/v')).toBe('AMQP_URL: protocol must be one of amqp:, amqps:');
    expect(messageOf('redis://u:s3cret@127.0.0.1/v')).toBe('AMQP_URL: protocol must be one of amqp:, amqps:');
    expect(messageOf('u:s3cret@127.0.0.1')).toMatch(/^AMQP_URL: /);
    expect(messageOf('not a url s3cret')).toBe('AMQP_URL: not a URL');
    expect(messageOf(' ')).toBe('AMQP_URL: not a URL');
  });
});

describe('config: proxy hint (T-173)', () => {
  const base = { DATABASE_URL: URL_OK, ENCRYPTION_KEY: KEY };

  it('a HOST of this machine only without TRUSTED_PROXIES is a sign of a local proxy', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) expect(loadConfig({ ...base, HOST: host }).proxyHint).toBe('loopback_host');
    expect(proxyHint('[::1]', [])).toBe('loopback_host');
  });

  it('no hint with TRUSTED_PROXIES, or for a HOST reachable from outside', () => {
    expect(loadConfig({ ...base, HOST: '127.0.0.1', TRUSTED_PROXIES: '127.0.0.1' }).proxyHint).toBeNull();
    for (const host of [undefined, '0.0.0.0', '::', '10.0.0.5', 'api.internal']) {
      expect(loadConfig(host === undefined ? base : { ...base, HOST: host }).proxyHint).toBeNull();
    }
  });
});

describe('logger: error and request are redacted separately', () => {
  const capture = (): { lines: { level: LogLevel; record: Record<string, unknown> }[]; logger: ReturnType<typeof createLogger> } => {
    const lines: { level: LogLevel; record: Record<string, unknown> }[] = [];
    const logger = createLogger((level, line) => lines.push({ level, record: JSON.parse(line) as Record<string, unknown> }));
    return { lines, logger };
  };

  it('hides secrets in both and keeps the error readable after a huge request', () => {
    const { lines, logger } = capture();
    const huge = { requestId: 'r', method: 'POST', endpoint: 'x', route: '/x', principal: 'x'.repeat(70_000) } as const;
    logger.error('request.failed', new Error('connect failed: password=hunter2 for user bob'), huge);
    const record = lines[0]?.record ?? {};
    const error = JSON.stringify(record['error']);
    expect(error).toContain('connect failed');
    expect(error).not.toContain('hunter2');
    expect(lines[0]?.level).toBe('error');
    expect(JSON.stringify(record['request'])).not.toContain('x'.repeat(70_000));
  });

  it('writes info with redacted fields', () => {
    const { lines, logger } = capture();
    logger.info('api.started', { token: 'dz_ci_abcdefghijklmnopqrstuvwxyz0123456789ABCD', port: 3000 });
    expect(JSON.stringify(lines[0]?.record)).not.toContain('abcdefghijklmnop');
  });
});

describe('audit diff', () => {
  it('keeps only what changed and drops secret columns', () => {
    const diff = buildDiff({ name: 'a', tokenHash: 'h', keep: 1 }, { name: 'b', token_hash: 'h2', keep: 1, value_enc: 'x', password: 'p' });
    expect(diff).toEqual({ before: { name: 'a' }, after: { name: 'b' } });
    expect(buildDiff(null, { id: 'x', at: new Date(0) })).toEqual({ after: { id: 'x', at: '1970-01-01T00:00:00.000Z' } });
    expect(buildDiff(null, null)).toBeNull();
    for (const key of ['keyHash', 'response_body', 'totp_secret_enc', 'codeMac', 'api_token', 'value']) expect(isSecretKey(key)).toBe(true);
    for (const key of ['name', 'orgId', 'env_ids', 'status']) expect(isSecretKey(key)).toBe(false);
  });

  it('is truncated to the bounds of the contract before the insert', () => {
    const big = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}`, 'y'.repeat(5000)]));
    const diff = buildDiff(null, big);
    expect(isBoundedJsonObject(diff)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(diff))).toBeLessThanOrEqual(MAX_DIFF_BYTES);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i += 1) deep = { deep };
    expect(isBoundedJsonObject(buildDiff(null, deep))).toBe(true);
  });

  it('refuses a model instance and secret attributes; reads a row attribute by attribute', () => {
    class Row {
      get(key: string): unknown {
        return { name: 'n', tokenHash: 'h' }[key];
      }
    }
    expect(() => buildDiff(null, { row: new Row() })).toThrow(FoundationError);
    expect(auditSnapshot(new Row(), ['name'])).toEqual({ name: 'n' });
    expect(() => auditSnapshot(new Row(), ['tokenHash'])).toThrow(FoundationError);
  });
});

describe('paging by (at, id) at millisecond precision', () => {
  const id = '0190a5b0-0000-7000-8000-000000000001';
  it('round-trips a cursor and refuses anything else', () => {
    const at = new Date('2026-12-04T10:00:00.123Z');
    expect(decodeCursor(encodeCursor({ at, id }))).toEqual({ at, id });
    expect(decodeCursor(undefined)).toBeUndefined();
    const finer = Buffer.from(`2026-12-04T10:00:00.1234Z|${id}`).toString('base64url');
    for (const bad of [finer, 'not*base64', Buffer.from('x|y').toString('base64url'), 'A'.repeat(600)]) {
      expect(() => decodeCursor(bad)).toThrow(ApiError);
    }
  });

  it('builds (at < c.at) or (at = c.at and id < c.id), newest first, one row more', () => {
    const at = new Date('2026-12-04T10:00:00.123Z');
    const query = keysetQuery({ at, id }, 2);
    expect(query.order).toEqual([['at', 'DESC'], ['id', 'DESC']]);
    expect(query.limit).toBe(3);
    const OR = Symbol.for('or');
    const AND = Symbol.for('and');
    const pageWhere = { [OR]: [{ at: { [Symbol.for('lt')]: at } }, { at, id: { [Symbol.for('lt')]: id } }] };
    expect(query.where()).toEqual({ [AND]: [{}, pageWhere] });
    // A filter with its own Op.or is kept beside the page condition, never overwritten by a spread.
    const filters = { [OR]: [{ status: 'down' }, { status: 'paused' }] };
    expect(query.where(filters)).toEqual({ [AND]: [filters, pageWhere] });
    expect(keysetQuery(undefined, 5).where({ name: 'x' })).toEqual({ [AND]: [{ name: 'x' }, {}] });
    const page = toPage([1, 2, 3], 2, () => ({ at, id }), (n) => n * 10);
    expect(page.items).toEqual([10, 20]);
    expect(page.next_cursor).toBe(encodeCursor({ at, id }));
    expect(toPage([1], 2, () => ({ at, id }), (n) => n).next_cursor).toBeNull();
  });
});

describe('idempotency helpers', () => {
  it('hashes the same request the same way whatever the key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    const a = requestHash(keyring, 'x.create', { params: {}, query: {}, body: { a: 1, b: 2 } });
    expect(a.stored.equals(requestHash(keyring, 'x.create', { params: {}, query: {}, body: { b: 2, a: 1 } }).stored)).toBe(true);
    expect(a.stored.equals(requestHash(keyring, 'y.create', { params: {}, query: {}, body: { b: 2, a: 1 } }).stored)).toBe(false);
  });
});

describe('the request hash is keyed (T-173)', () => {
  const input = { params: { id: 'x' }, query: {}, body: { name: 'n', value: 's3cret' } };
  const canonical = canonicalRequest('secrets.create', input);

  it('stores the HMAC under the keyring, never the bare SHA-256 of the request', () => {
    const hash = requestHash(keyring, 'secrets.create', input);
    expect(hash.stored).toHaveLength(32);
    expect(hash.stored.equals(idempotencyMac(keyring, canonical))).toBe(true);
    expect(hash.stored.equals(legacyRequestHash('secrets.create', input))).toBe(false);
    expect(hash.stored.equals(sha256(canonical))).toBe(false);
    // Another keyring, another MAC: a list of candidate values cannot be checked without the key.
    expect(hash.stored.equals(requestHash(otherKeyring, 'secrets.create', input).stored)).toBe(false);
  });

  it('matches its own MAC, a MAC under an older key of the keyring, and the legacy SHA-256 of the same request', () => {
    const hash = requestHash(keyring, 'secrets.create', input);
    expect(hash.matches(hash.stored)).toBe(true);
    expect(hash.matches(legacyRequestHash('secrets.create', input))).toBe(true);
    const rotated = parseKeyring(`k1:decrypt:${KEY.slice('k1:active:'.length)},k2:active:${randomBytes(32).toString('base64')}`);
    const after = requestHash(rotated, 'secrets.create', input);
    expect(after.stored.equals(hash.stored)).toBe(false);
    expect(after.matches(hash.stored)).toBe(true);
  });

  it('matches nothing of another request, keyed or legacy, nor a MAC under a key the keyring does not have', () => {
    const hash = requestHash(keyring, 'secrets.create', input);
    const other = { ...input, body: { name: 'n', value: 'guess' } };
    expect(hash.matches(requestHash(keyring, 'secrets.create', other).stored)).toBe(false);
    expect(hash.matches(legacyRequestHash('secrets.create', other))).toBe(false);
    expect(hash.matches(legacyRequestHash('secrets.update', input))).toBe(false);
    expect(hash.matches(requestHash(otherKeyring, 'secrets.create', input).stored)).toBe(false);
    for (const bad of [Buffer.alloc(0), Buffer.alloc(32), Buffer.concat([hash.stored, Buffer.alloc(1)]), hash.stored.subarray(1)]) {
      expect(hash.matches(bad)).toBe(false);
    }
  });
});

describe('IdempotentCall.begin with a stored row (T-173 dual compare)', () => {
  const NOW = new Date('2026-12-14T12:00:00Z');
  const input = { params: {}, query: {}, body: { url: 'https://example.com', value: 's3cret' } };
  interface FakeRow {
    endpoint: string;
    requestHash: Buffer;
    responseStatus: number | null;
    responseBody: unknown;
    completedAt: Date | null;
    expiresAt: Date;
    destroyed: boolean;
    destroy(): Promise<void>;
  }
  /** An account owner whose insert always finds `row` already there (or inserts when there is none). */
  const ownerWith = (found: FakeRow | null): { owner: IdempotencyOwner; created: unknown[] } => {
    const created: unknown[] = [];
    const current = found;
    const model = {
      create: (values: unknown) => {
        if (current !== null && !current.destroyed) return Promise.reject(new DbError('unique_violation'));
        created.push(values);
        return Promise.resolve(values);
      },
      findOne: () => Promise.resolve(current !== null && !current.destroyed ? current : null),
    };
    const scope = { userId: '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b', transaction: null, models: { AccountIdempotencyKey: model }, savepoint: (fn: () => Promise<void>) => fn() };
    return { owner: { table: 'account', scope: scope as unknown as UserScope<ApiModels> }, created };
  };
  const rowOf = (hash: Buffer, expiresAt = new Date(NOW.getTime() + 60_000)): FakeRow => {
    const row: FakeRow = {
      endpoint: 'x.create', requestHash: hash, responseStatus: 201, responseBody: { id: 1 }, completedAt: NOW, expiresAt, destroyed: false,
      destroy: () => {
        row.destroyed = true;
        return Promise.resolve();
      },
    };
    return row;
  };
  const begin = (found: FakeRow | null) => {
    const { owner, created } = ownerWith(found);
    const call = new IdempotentCall(owner, 'key-12345678', 'x.create', requestHash(keyring, 'x.create', input), NOW);
    return { result: call.begin(), created };
  };

  it('a new key is inserted with the MAC, not the SHA-256', async () => {
    const { result, created } = begin(null);
    expect(await result).toBeNull();
    const [values] = created as { requestHash: Buffer }[];
    expect(values?.requestHash.equals(requestHash(keyring, 'x.create', input).stored)).toBe(true);
    expect(values?.requestHash.equals(legacyRequestHash('x.create', input))).toBe(false);
  });

  it('a row with the MAC, or a not expired legacy row with the SHA-256, replays its answer', async () => {
    expect(await begin(rowOf(requestHash(keyring, 'x.create', input).stored)).result).toEqual({ status: 201, body: { id: 1 }, stored: true });
    expect(await begin(rowOf(legacyRequestHash('x.create', input))).result).toEqual({ status: 201, body: { id: 1 }, stored: true });
  });

  it('a row of another request is a conflict, keyed or legacy', async () => {
    const other = { ...input, body: { ...input.body, value: 'other' } };
    await expect(begin(rowOf(requestHash(keyring, 'x.create', other).stored)).result).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(begin(rowOf(legacyRequestHash('x.create', other))).result).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('after 24 h a legacy row is expired: deleted, and the request runs again under a MAC (exactly at expiry too)', async () => {
    for (const expiresAt of [NOW, new Date(NOW.getTime() - 1)]) {
      const legacy = rowOf(legacyRequestHash('x.create', input), expiresAt);
      const { result, created } = begin(legacy);
      expect(await result).toBeNull();
      expect(legacy.destroyed).toBe(true);
      expect((created as { requestHash: Buffer }[])[0]?.requestHash.equals(requestHash(keyring, 'x.create', input).stored)).toBe(true);
    }
  });
});

describe('idempotency header', () => {

  it('validates the header by the contract', () => {
    expect(readIdempotencyKey(undefined)).toBeUndefined();
    expect(readIdempotencyKey('abcdefgh')).toBe('abcdefgh');
    expect(() => readIdempotencyKey('short')).toThrow(ApiError);
    expect(() => readIdempotencyKey(['abcdefgh', 'abcdefgh'])).toThrow(ApiError);
  });
});

describe('forwarded header without trusted proxies (T-173)', () => {
  it('warns once, on the first request with X-Forwarded-For or Forwarded', () => {
    for (const header of ['x-forwarded-for', 'forwarded']) {
      let warned = 0;
      const warning = new ForwardedHeaderWarning([], () => (warned += 1));
      warning.observe({ host: 'api' });
      expect(warned).toBe(0);
      warning.observe({ [header]: '203.0.113.7' });
      warning.observe({ [header]: '203.0.113.8' });
      warning.observe({ 'x-forwarded-for': ['a', 'b'], forwarded: 'for=x' });
      expect(warned).toBe(1);
    }
  });

  it('an empty header counts too (it was sent); with trusted proxies it never warns', () => {
    let warned = 0;
    new ForwardedHeaderWarning([], () => (warned += 1)).observe({ 'x-forwarded-for': '' });
    expect(warned).toBe(1);
    const trusted = new ForwardedHeaderWarning(['127.0.0.1'], () => (warned += 1));
    trusted.observe({ 'x-forwarded-for': '203.0.113.7', forwarded: 'for=203.0.113.7' });
    expect(warned).toBe(1);
  });
});

describe('wiring of createApi (T-173): the forwarded-header warning and the AMQP_URL token', () => {
  const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;
  const start = async (extra: { trustedProxies?: readonly string[]; amqpUrl?: string | null }) => {
    const lines: { level: LogLevel; record: Record<string, unknown> }[] = [];
    const logger = createLogger((level, line) => lines.push({ level, record: JSON.parse(line) as Record<string, unknown> }));
    const app = await createApi({ database, keyring, logger, modules: [], ...extra });
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    return { app, base, lines };
  };
  const warnings = (lines: readonly { level: LogLevel; record: Record<string, unknown> }[]) =>
    lines.filter((line) => line.level === 'warn' && line.record['event'] === 'api.forwarded_header_untrusted');

  it('without TRUSTED_PROXIES the first request with X-Forwarded-For warns once, and the header value is not logged', async () => {
    const { app, base, lines } = await start({});
    try {
      await fetch(`${base}/nothing`);
      expect(warnings(lines)).toHaveLength(0);
      await fetch(`${base}/nothing`, { headers: { 'x-forwarded-for': '203.0.113.77' } });
      await fetch(`${base}/nothing`, { headers: { 'x-forwarded-for': '203.0.113.78' } });
      expect(warnings(lines)).toHaveLength(1);
      expect(JSON.stringify(lines)).not.toContain('203.0.113.7');
    } finally {
      await app.close();
    }
  });

  it('with TRUSTED_PROXIES it never warns', async () => {
    const { app, base, lines } = await start({ trustedProxies: ['127.0.0.1'] });
    try {
      await fetch(`${base}/nothing`, { headers: { 'x-forwarded-for': '203.0.113.77' } });
      expect(warnings(lines)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('the AMQP_URL token is the given URL, null without one', async () => {
    const withBroker = await start({ amqpUrl: 'amqp://u:p@127.0.0.1/v' });
    const without = await start({});
    try {
      expect(withBroker.app.get<string | null>(AMQP_URL, { strict: false })).toBe('amqp://u:p@127.0.0.1/v');
      expect(without.app.get<string | null>(AMQP_URL, { strict: false })).toBeNull();
    } finally {
      await withBroker.app.close();
      await without.app.close();
    }
  });
});

describe('rate limiter', () => {
  it('counts a fixed window per key and tells when to come back', () => {
    const limiter = new RateLimiter({ limit: 2, windowMs: 10_000 });
    expect(limiter.hit('a', 0)).toBeNull();
    expect(limiter.hit('a', 1)).toBeNull();
    expect(limiter.hit('a', 2_000)).toBe(8);
    expect(limiter.hit('b', 2_000)).toBeNull();
    expect(limiter.hit('a', 10_000)).toBeNull();
  });

  it('a full table evicts the oldest window, never refuses a new key and never grows', () => {
    const limiter = new RateLimiter({ limit: 2, windowMs: 1_000 }, 2);
    limiter.hit('a', 0);
    limiter.hit('b', 5);
    expect(limiter.hit('c', 10)).toBeNull();
    expect(limiter.size).toBe(2);
    // 'a' was evicted (oldest window), so it starts afresh; 'b' still counts.
    expect(limiter.hit('a', 20)).toBeNull();
    expect(limiter.size).toBe(2);
    expect(limiter.hit('c', 30)).toBeNull();
    expect(limiter.hit('c', 31)).not.toBeNull();
  });

  it('a flood of new keys cannot lock out a known caller, and expired windows go first', () => {
    const limiter = new RateLimiter({ limit: 3, windowMs: 1_000 }, 100);
    for (let i = 0; i < 1_000; i += 1) expect(limiter.hit(`flood-${i}`, i % 900)).toBeNull();
    expect(limiter.size).toBeLessThanOrEqual(100);
    expect(limiter.hit('known', 950)).toBeNull();
    const fresh = new RateLimiter({ limit: 1, windowMs: 100 }, 3);
    fresh.hit('x', 0);
    fresh.hit('y', 50);
    fresh.hit('z', 120);
    // 'x' expired at 100 and is dropped from the front; 'y' still holds its window.
    expect(fresh.size).toBe(2);
    expect(fresh.hit('y', 140)).not.toBeNull();
    // A window that restarts moves to the end of the order.
    expect(fresh.hit('y', 151)).toBeNull();
  });

  it('keys an address: IPv4 as is, IPv4-mapped IPv6 as IPv4, IPv6 by its /64', () => {
    expect(addressKey('192.0.2.7')).toBe('192.0.2.7');
    expect(addressKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(addressKey('::ffff:c000:207')).toBe('192.0.2.7');
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:DB8:1:2:ffff::9')).toBe('2001:db8:1:2::/64');
    expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    for (const odd of [undefined, '', 'not-an-ip', '1:2:3']) expect(addressKey(odd)).toBe('unknown');
  });
});
