import { describe, expect, it } from 'vitest';
import {
  CHECK_KINDS,
  ERROR_CODES,
  EnvScope,
  ErrorResponse,
  ErrorResponseTolerant,
  IdempotencyKey,
  JsonPayload,
  MAX_PAGE_LIMIT,
  Page,
  PageQuery,
  Region,
  Role,
  RunFrom,
  SERVICE_TYPES,
  SecretRef,
  Slug,
  Timestamp,
  Uuid,
  buildPath,
  pathParamNames,
} from './index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';

describe('timestamps', () => {
  it('require an explicit offset', () => {
    expect(Timestamp.safeParse('2026-12-01T10:00:00Z').success).toBe(true);
    expect(Timestamp.safeParse('2026-12-01T10:00:00+03:00').success).toBe(true);
    expect(Timestamp.safeParse('2026-12-01T10:00:00').success).toBe(false);
    expect(Timestamp.safeParse('2026-12-01').success).toBe(false);
    expect(Timestamp.safeParse('not a date').success).toBe(false);
    expect(Timestamp.safeParse('2026-13-01T10:00:00Z').success).toBe(false);
  });
});

describe('ids, slugs, enums', () => {
  it('accept a uuid and reject anything else', () => {
    expect(Uuid.safeParse(ID).success).toBe(true);
    expect(Uuid.safeParse('abc').success).toBe(false);
    expect(Uuid.safeParse(`${ID} `).success).toBe(false);
  });
  it('slug: 3..40, lower-case, single hyphens', () => {
    for (const ok of ['abc', 'padel-app', 'a1b']) expect(Slug.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['ab', 'a'.repeat(41), 'Abc', 'a--b', '-ab', 'ab-', 'a b', 'ab_c']) expect(Slug.safeParse(bad).success, bad).toBe(false);
    expect(Slug.safeParse('a'.repeat(40)).success).toBe(true);
    expect(Slug.safeParse('a'.repeat(3)).success).toBe(true);
  });
  it('region, role, scope', () => {
    expect(Region.safeParse('ru').success).toBe(true);
    expect(Region.safeParse('us').success).toBe(false);
    expect(Role.options).toEqual(['owner', 'admin', 'engineer', 'viewer']);
    expect(EnvScope.safeParse(null).success).toBe(true);
    expect(EnvScope.safeParse([]).success).toBe(true);
    expect(EnvScope.safeParse(Array.from({ length: 101 }, () => ID)).success).toBe(false);
  });
  it('run_from: cloud region or agent id', () => {
    expect(RunFrom.safeParse('fra').success).toBe(true);
    expect(RunFrom.safeParse(`agent:${ID}`).success).toBe(true);
    expect(RunFrom.safeParse('agent:x').success).toBe(false);
    expect(RunFrom.safeParse('par').success).toBe(false);
  });
  it('keeps kafka as a check kind and a service type (API.md, DATA_MODEL)', () => {
    expect(CHECK_KINDS).toContain('kafka');
    expect(SERVICE_TYPES).toContain('kafka');
  });
  it('secret reference is {secret: name} and nothing else', () => {
    expect(SecretRef.safeParse({ secret: 'db-password' }).success).toBe(true);
    expect(SecretRef.safeParse({ secret: 'db-password', value: 'x' }).success).toBe(false);
    expect(SecretRef.safeParse({ secret: '' }).success).toBe(false);
    expect(SecretRef.safeParse('db-password').success).toBe(false);
  });
});

describe('pagination', () => {
  it('defaults the limit and coerces the query string', () => {
    expect(PageQuery.parse({})).toEqual({ limit: 50 });
    expect(PageQuery.parse({ limit: '25', cursor: 'abc' })).toEqual({ limit: 25, cursor: 'abc' });
  });
  it('bounds the limit exactly', () => {
    expect(PageQuery.safeParse({ limit: String(MAX_PAGE_LIMIT) }).success).toBe(true);
    expect(PageQuery.safeParse({ limit: String(MAX_PAGE_LIMIT + 1) }).success).toBe(false);
    expect(PageQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(PageQuery.safeParse({ limit: '1' }).success).toBe(true);
    expect(PageQuery.safeParse({ limit: 'abc' }).success).toBe(false);
    expect(PageQuery.safeParse({ limit: '1.5' }).success).toBe(false);
    expect(PageQuery.safeParse({ limit: 'NaN' }).success).toBe(false);
    expect(PageQuery.safeParse({ cursor: 'x'.repeat(513) }).success).toBe(false);
    expect(PageQuery.safeParse({ cursor: '' }).success).toBe(false);
  });
  it('rejects unknown query keys', () => {
    expect(PageQuery.safeParse({ page: '2' }).success).toBe(false);
  });
  it('page has a bounded list and a nullable cursor', () => {
    const P = Page(Uuid);
    expect(P.safeParse({ items: [ID], next_cursor: null }).success).toBe(true);
    expect(P.safeParse({ items: Array.from({ length: MAX_PAGE_LIMIT + 1 }, () => ID), next_cursor: null }).success).toBe(false);
  });
});

describe('errors', () => {
  it('have the shape {error:{code,message,field?}} with a code of the closed list', () => {
    expect(ErrorResponse.safeParse({ error: { code: 'validation_failed', message: 'bad', field: 'email' } }).success).toBe(true);
    expect(ErrorResponse.safeParse({ error: { code: 'nope', message: 'bad' } }).success).toBe(false);
    expect(ErrorResponse.safeParse({ error: { code: 'forbidden' } }).success).toBe(false);
    expect(ErrorResponse.safeParse({ code: 'forbidden', message: 'x' }).success).toBe(false);
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });
  it('a released client survives a code added later', () => {
    expect(ErrorResponseTolerant.safeParse({ error: { code: 'brand_new_code', message: 'x', extra: 1 } }).success).toBe(true);
    expect(ErrorResponseTolerant.safeParse({ error: { code: 'x'.repeat(65), message: 'x' } }).success).toBe(false);
  });
});

describe('Idempotency-Key', () => {
  it('is printable ASCII of 8..255 characters', () => {
    expect(IdempotencyKey.safeParse('abcdefgh').success).toBe(true);
    expect(IdempotencyKey.safeParse('a'.repeat(255)).success).toBe(true);
    expect(IdempotencyKey.safeParse('a'.repeat(256)).success).toBe(false);
    expect(IdempotencyKey.safeParse('short').success).toBe(false);
    expect(IdempotencyKey.safeParse('has space in it').success).toBe(false);
    expect(IdempotencyKey.safeParse('line\nbreak-key').success).toBe(false);
  });
});

describe('bounded json payloads', () => {
  it('accept scalars and one nested level, reject deeper values and huge records', () => {
    expect(JsonPayload.safeParse({ a: 1, b: { c: 'x', d: [1, 2] } }).success).toBe(true);
    expect(JsonPayload.safeParse({ a: { b: { c: 1 } } }).success).toBe(false);
    const big = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, i]));
    expect(JsonPayload.safeParse(big).success).toBe(false);
    expect(JsonPayload.safeParse({ n: Number.POSITIVE_INFINITY }).success).toBe(false);
  });
});

describe('path templates', () => {
  it('list placeholders and fill them with percent-encoding', () => {
    expect(pathParamNames('/a/{x}/b/{y}')).toEqual(['x', 'y']);
    expect(buildPath('/a/{x}/b', { x: 'a/b c' })).toBe('/a/a%2Fb%20c/b');
    expect(() => buildPath('/a/{x}', {})).toThrow(RangeError);
  });
});
