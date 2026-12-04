// Unit tests of the orgs module without a database: the routes and their actions, the answers to core's errors, the slug search.
// The handlers against a real database: orgs.integration.ts (README.md of this module).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { DbError } from '@dozor/database/client';
import { validateSlug } from '@dozor/core/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectRoutes, createApi } from '../../app/bootstrap.ts';
import { ApiError, FoundationError } from '../../app/errors.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import type { RequestContext } from '../../app/context.ts';
import { announceAccessChange, type CommitHook } from './access-changes.ts';
import { environmentSetError, firstError, memberError } from './errors.ts';
import { uniqueTeams } from './members.controller.ts';
import { apiModule } from './module.ts';
import { FALLBACK_SLUG, randomSlug, randomSuffix, RANDOM_ATTEMPTS, SLUG_ATTEMPTS, withFreeSlug } from './slug.ts';

describe('routes', () => {
  it('every handler is bound with the action whose role is the minRole of its descriptor', () => {
    const routes = collectRoutes([apiModule]);
    const byId = Object.fromEntries(routes.map((route) => [route.endpoint.id, { action: route.action, newOrg: route.newOrg }]));
    expect(byId).toEqual({
      'orgs.create': { action: null, newOrg: true },
      'orgs.get': { action: 'view', newOrg: false },
      'orgs.update': { action: 'org.settings', newOrg: false },
      'orgs.leave': { action: 'view', newOrg: false },
      'orgs.members.list': { action: 'view', newOrg: false },
      'orgs.members.update': { action: 'roles.manage', newOrg: false },
      'orgs.members.remove': { action: 'members.manage', newOrg: false },
      'orgs.invites.create': { action: 'members.manage', newOrg: false },
    });
  });
});

describe('errors of core', () => {
  it('the first error by priority decides', () => {
    expect(firstError([])).toBeNull();
    expect(firstError(['env_scope_unknown', 'not_allowed'])).toBe('not_allowed');
    expect(firstError(['already_member', 'last_owner'])).toBe('last_owner');
    expect(firstError(['invite_expired', 'inviter_lost_rights'])).toBe('invite_expired');
  });

  it.each([
    ['not_allowed', 'forbidden', 403, undefined],
    ['target_is_owner', 'forbidden', 403, undefined],
    ['self_removal_is_leaving', 'invalid_state', 409, undefined],
    ['last_owner', 'conflict', 409, undefined],
    ['owner_via_transfer_only', 'validation_failed', 400, 'body.role'],
    ['role_invalid', 'validation_failed', 400, 'body.role'],
    ['owner_cannot_be_limited', 'validation_failed', 400, 'body.env_scope'],
    ['env_scope_invalid', 'validation_failed', 400, 'body.env_scope'],
    ['env_scope_empty', 'validation_failed', 400, 'body.env_scope'],
    ['env_scope_unknown', 'validation_failed', 400, 'body.env_scope'],
    ['already_member', 'conflict', 409, 'body.email'],
    ['invite_accepted', 'token_invalid', 401, undefined],
    ['invite_expired', 'token_expired', 401, undefined],
    ['inviter_lost_rights', 'invalid_state', 409, undefined],
  ] as const)('%s answers %s', (code, apiCode, status, field) => {
    const error = memberError(code);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: apiCode, status, field });
  });

  it('a corrupt stored row is a fault of the server, not of the request', () => {
    expect(memberError('owner_count_invalid')).toBeInstanceOf(FoundationError);
    expect(memberError('target_role_invalid')).toBeInstanceOf(FoundationError);
  });

  it('environments of a new company: the field of the first problem', () => {
    expect(environmentSetError([])).toBeNull();
    expect(environmentSetError([{ code: 'production_required' }])).toMatchObject({ code: 'validation_failed', field: 'body.environments' });
    expect(environmentSetError([{ code: 'env_key', index: 2, error: 'env_key_too_short' }])).toMatchObject({ field: 'body.environments.2.key' });
    expect(environmentSetError([{ code: 'env_name', index: 0, error: 'env_name_taken' }])).toMatchObject({ field: 'body.environments.0.name' });
  });
});

describe('access changes for live connections (T-056)', () => {
  const ORG_ID = '0190a5b0-0000-7000-8000-0000000000aa';
  const USER_ID = '0190a5b0-0000-7000-8000-000000000001';

  it('with a commit hook on the request: announced through it, sent only when the hook runs its callbacks', () => {
    const pending: (() => void)[] = [];
    const ctx = { afterCommit: (callback: () => void) => pending.push(callback) } as unknown as RequestContext;
    const sent: string[] = [];
    const calls: [string, string | null][] = [];
    const changes = {
      accessChanged: (hook: CommitHook, orgId: string, userId: string | null) => {
        calls.push([orgId, userId]);
        hook.afterCommit(() => sent.push(`${orgId}/${String(userId)}`));
      },
    };
    announceAccessChange(changes, ctx, ORG_ID, USER_ID);
    expect(calls).toEqual([[ORG_ID, USER_ID]]);
    expect(sent).toEqual([]);
    for (const callback of pending) callback();
    expect(sent).toEqual([`${ORG_ID}/${USER_ID}`]);
  });

  it('without a commit hook (the foundation today): nothing is announced', () => {
    const calls: unknown[] = [];
    announceAccessChange({ accessChanged: (...args: unknown[]) => void calls.push(args) }, {} as RequestContext, ORG_ID, USER_ID);
    expect(calls).toEqual([]);
  });
});

describe('teams', () => {
  it('repeats are dropped, the order is kept', () => {
    expect(uniqueTeams(['ops', 'dev', 'ops'])).toEqual(['ops', 'dev']);
  });
});

/** A scope whose savepoint runs the callback; `taken` slugs fail like the unique index orgs_slug_key does. */
function slugScope(taken: (slug: string) => boolean) {
  const tried: string[] = [];
  const scope = { savepoint: <T>(fn: () => Promise<T>): Promise<T> => fn() };
  const insert = (slug: string): Promise<string> => {
    tried.push(slug);
    return taken(slug) ? Promise.reject(new DbError('unique_violation', { constraint: 'orgs_slug_key' })) : Promise.resolve(slug);
  };
  return { scope, insert, tried };
}

describe('slug of a new company', () => {
  it('the name itself when it is free', async () => {
    const { scope, insert } = slugScope(() => false);
    expect(await withFreeSlug(scope, 'Падел Клуб', insert)).toBe('padel-klub');
  });

  it('a taken slug moves on to the numbered ones', async () => {
    const { scope, insert, tried } = slugScope((slug) => slug === 'acme' || slug === 'acme-2');
    expect(await withFreeSlug(scope, 'Acme', insert)).toBe('acme-3');
    expect(tried).toEqual(['acme', 'acme-2', 'acme-3']);
  });

  it('a reserved name gets a number, an empty one the fallback', async () => {
    const { scope, insert } = slugScope(() => false);
    expect(await withFreeSlug(scope, 'api', insert)).toBe('api-2');
    expect(await withFreeSlug(scope, '!!!', insert)).toBe(FALLBACK_SLUG);
  });

  it('after the numbered attempts a random suffix, then slug_taken', async () => {
    const { scope, insert, tried } = slugScope(() => true);
    await expect(withFreeSlug(scope, 'Acme', insert, () => 'zz9zz9')).rejects.toMatchObject({ code: 'slug_taken', field: 'body.name' });
    expect(tried).toHaveLength(SLUG_ATTEMPTS + RANDOM_ATTEMPTS);
    expect(tried.at(-1)).toBe('acme-zz9zz9');
    const free = slugScope((slug) => !slug.endsWith('-abc123'));
    expect(await withFreeSlug(free.scope, 'Acme', free.insert, () => 'abc123')).toBe('acme-abc123');
  });

  it('other errors are not taken for a used slug', async () => {
    const scope = { savepoint: <T>(fn: () => Promise<T>): Promise<T> => fn() };
    const other = new DbError('unique_violation', { constraint: 'orgs_pkey' });
    await expect(withFreeSlug(scope, 'Acme', () => Promise.reject(other))).rejects.toBe(other);
  });

  it('random slugs are always valid', () => {
    for (const name of ['', 'api', 'a'.repeat(120), 'Очень длинное название компании для проверки длины адреса', '-x-']) {
      expect(validateSlug(randomSlug(name, randomSuffix())).ok).toBe(true);
    }
    expect(randomSuffix(() => Buffer.from([0, 35, 36, 255, 10, 26]))).toBe('a9adk0');
  });
});

describe('HTTP without a session authenticator', () => {
  let app: INestApplication;
  let base = '';
  const touched: string[] = [];
  // The database is never reached: the guard refuses first.
  const refuse = (name: string) => (): Promise<never> => {
    touched.push(name);
    return Promise.reject(new Error('no database'));
  };
  const database = { models: {}, tenant: refuse('tenant'), user: refuse('user'), lookup: refuse('lookup'), close: () => Promise.resolve() } as unknown as ApiDatabase;

  beforeAll(async () => {
    app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger(() => undefined),
      modules: [apiModule],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['POST', '/api/v1/orgs'],
    ['GET', '/api/v1/orgs/acme'],
    ['PATCH', '/api/v1/orgs/acme'],
    ['POST', '/api/v1/orgs/acme/leave'],
    ['GET', '/api/v1/orgs/acme/members'],
    ['PATCH', '/api/v1/orgs/acme/members/0190a5b0-0000-7000-8000-000000000001'],
    ['DELETE', '/api/v1/orgs/acme/members/0190a5b0-0000-7000-8000-000000000001'],
    ['POST', '/api/v1/orgs/acme/invites'],
  ])('%s %s answers 401 and touches no database', async (method, path) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('unauthenticated');
    expect(touched).toEqual([]);
  });
});
