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
import { accessChangesProvider, announceAccessChange, type CommitHook, NoAccessChanges } from './access-changes.ts';
import { environmentSetError, firstError, memberError } from './errors.ts';
import { uniqueTeams } from './data.ts';
import { inviteSnapshot } from './invites.controller.ts';
import { acceptThrottleKey } from './accept.controller.ts';
import { DEFAULT_INVITE_MAIL_LIMITS, InviteCooldown, inviteAddressKey } from './invite-limits.ts';
import { type InviteLetter, invitePayload, OutboxInviteDelivery } from './invite-delivery.ts';
import { decrypt, DecryptError } from '@dozor/crypto/envelope';
import { issueToken } from '@dozor/crypto/tokens';
import { readInviteMessage } from '../../../../worker/src/notifier/invite/payload.ts';
import { apiModule, orgsProviders, SHIPPED_MFA_SWITCH, SHIPPED_PREVIEW_EMAIL } from './module.ts';
import { MFA_SWITCH, MFA_SWITCH_RULES, type MfaSwitchRule, mfaSwitchRefusal } from './mfa-policy.ts';
import { maskEmail, type PreviewEmail } from './preview.ts';
import { FORMER_OWNER_ROLE, TRANSFER_TARGET_ROLE, transferRefusals } from './transfer.controller.ts';
import { FALLBACK_SLUG, randomSlug, randomSuffix, RANDOM_ATTEMPTS, SLUG_ATTEMPTS, withFreeSlug } from './slug.ts';

describe('routes', () => {
  it('every handler is bound with the action whose role is the minRole of its descriptor', () => {
    const routes = collectRoutes([apiModule]);
    const byId = Object.fromEntries(routes.map((route) => [route.endpoint.id, { action: route.action, newOrg: route.newOrg }]));
    expect(byId).toEqual({
      'orgs.create': { action: null, newOrg: true },
      'orgs.get': { action: 'view', newOrg: false },
      'orgs.update': { action: 'org.settings', newOrg: false },
      'orgs.leave': { action: 'org.leave', newOrg: false },
      'orgs.transferOwnership': { action: 'org.transfer_ownership', newOrg: false },
      'orgs.members.list': { action: 'view', newOrg: false },
      'orgs.members.update': { action: 'roles.manage', newOrg: false },
      'orgs.members.remove': { action: 'members.manage', newOrg: false },
      'orgs.invites.create': { action: 'members.manage', newOrg: false },
      'orgs.invites.list': { action: 'members.manage', newOrg: false },
      'orgs.invites.resend': { action: 'members.manage', newOrg: false },
      'orgs.invites.revoke': { action: 'members.manage', newOrg: false },
      'invites.accept': { action: null, newOrg: false },
      'invites.preview': { action: null, newOrg: false },
    });
    // T-144: no route names an action of its own any more, the descriptor carries it.
    expect(routes.filter((route) => route.routeAction !== undefined).map((route) => route.endpoint.id)).toEqual([]);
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
    ['transfer_to_self', 'invalid_state', 409, 'body.user_id'],
    ['transfer_target_limited', 'invalid_state', 409, 'body.user_id'],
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

describe('ownership transfer: who may receive it (T-383)', () => {
  const owner = { role: 'owner', envScope: null };
  const admin = { role: 'admin', envScope: null };

  it('the owner to an unlimited admin: nothing refused', () => {
    expect(transferRefusals(owner, admin, false)).toEqual([]);
  });

  it('only an admin receives it: an engineer, a viewer or another owner is refused with the admin rule', () => {
    for (const role of ['engineer', 'viewer', 'owner']) expect(transferRefusals(owner, { role, envScope: null }, false), role).toEqual(['transfer_target_not_admin']);
  });

  it('the rules of core come first: limited, self; not the owner: not_allowed alone', () => {
    expect(transferRefusals(owner, { role: 'admin', envScope: ['env'] }, false)).toEqual(['transfer_target_limited']);
    expect(transferRefusals(owner, { role: 'engineer', envScope: ['env'] }, false)).toEqual(['transfer_target_limited', 'transfer_target_not_admin']);
    expect(transferRefusals(owner, owner, true)).toEqual(['transfer_to_self', 'transfer_target_not_admin']);
    for (const role of ['admin', 'engineer', 'viewer', 'ghost', '']) expect(transferRefusals({ role, envScope: null }, admin, false), role).toEqual(['not_allowed']);
    expect(transferRefusals({ role: 'owner', envScope: ['env'] }, admin, false)).toEqual(['not_allowed']);
  });

  it('a stored role that is no role is a fault of the server, never a bad body.role', () => {
    expect(transferRefusals(owner, { role: 'ghost', envScope: null }, false)).toEqual(['target_role_invalid']);
    expect(memberError('target_role_invalid')).toBeInstanceOf(FoundationError);
  });

  it('the target is an admin, and the former owner stays as an admin', () => {
    expect([TRANSFER_TARGET_ROLE, FORMER_OWNER_ROLE]).toEqual(['admin', 'admin']);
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

  it('ACCESS_CHANGES is REALTIME when the application has it, else nothing is told', () => {
    const realtime = { accessChanged: () => undefined };
    const factory = accessChangesProvider as { useFactory: (realtime: unknown) => unknown };
    expect(factory.useFactory(realtime)).toBe(realtime);
    expect(factory.useFactory(undefined)).toBeInstanceOf(NoAccessChanges);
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
    expect(await withFreeSlug(scope, 'Компания Клуб', insert)).toBe('kompaniya-klub');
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
    ['GET', '/api/v1/orgs/acme/invites'],
    ['POST', '/api/v1/orgs/acme/invites/0190a5b0-0000-7000-8000-000000000001/resend'],
    ['DELETE', '/api/v1/orgs/acme/invites/0190a5b0-0000-7000-8000-000000000001'],
  ])('%s %s answers 401 and touches no database', async (method, path) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('unauthenticated');
    expect(touched).toEqual([]);
  });

  it('accept with a token that is not an invite token: token_invalid before any database work; refused tries are counted (429)', async () => {
    const accept = (token: string) =>
      fetch(`${base}/api/v1/invites/${token}/accept`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}' });
    for (const token of ['nope', 'dz_at_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'dz_inv_short']) {
      const response = await accept(token);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('token_invalid');
    }
    expect(touched).toEqual([]);
    // Five refused tries from one address lock it: the sixth and the seventh are 429 with Retry-After.
    await accept('nope');
    await accept('nope');
    const limited = await accept('nope');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await limited.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    expect(touched).toEqual([]);
  });
});

describe('the letter of an invite: one outbox row (T-251)', () => {
  const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
  const INVITE = '0190a5b0-0000-7000-8000-0000000000bb';
  const ring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
  const issued = issueToken('invite');
  const letter = (locale: 'ru' | 'en' = 'ru'): InviteLetter => ({ inviteId: INVITE, locale, token: issued.token });

  it('the payload is {v, inviteId, locale, token} with the token sealed for this company and invite only', () => {
    const payload = invitePayload(ring, ORG, letter('en'));
    expect(Object.keys(payload).sort()).toEqual(['inviteId', 'locale', 'token', 'v']);
    expect(payload).toMatchObject({ v: 1, inviteId: INVITE, locale: 'en' });
    expect(JSON.stringify(payload)).not.toContain(issued.token.expose());
    expect(JSON.stringify(payload)).not.toContain('dz_inv_');
    const sealed = Buffer.from(payload.token, 'base64');
    expect(decrypt(ring, { purpose: 'invite-token', orgId: ORG, inviteId: INVITE }, sealed).expose()).toBe(issued.token.expose());
    for (const place of [
      { purpose: 'invite-token', orgId: INVITE, inviteId: INVITE },
      { purpose: 'invite-token', orgId: ORG, inviteId: ORG },
      { purpose: 'heartbeat-token', orgId: ORG, checkId: INVITE },
    ] as const) {
      expect(() => decrypt(ring, place, sealed)).toThrow(DecryptError);
    }
    // a fresh nonce every time: two letters of the same token are different rows
    expect(invitePayload(ring, ORG, letter('en')).token).not.toBe(payload.token);
  });

  it('is exactly what the worker reads (InviteLetterSchema of notifier/invite)', () => {
    for (const locale of ['ru', 'en'] as const) {
      const payload = invitePayload(ring, ORG, letter(locale));
      expect(readInviteMessage(JSON.parse(JSON.stringify(payload)))).toEqual({ kind: 'invite_letter', payload });
    }
  });

  it('is written in the transaction of the request, as one INSERT into the outbox; a failure fails the request', async () => {
    const statements: { sql: string; values: readonly unknown[] }[] = [];
    const scope = {
      orgId: ORG,
      query: (sql: string, values: readonly unknown[] = []) => {
        statements.push({ sql, values });
        return Promise.resolve([]);
      },
    } as unknown as Parameters<OutboxInviteDelivery['deliver']>[0];
    await new OutboxInviteDelivery(ring).deliver(scope, letter());
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toBe(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2::jsonb)`);
    expect(statements[0]?.values[0]).toBe(ORG);
    const written = JSON.parse(String(statements[0]?.values[1])) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['inviteId', 'locale', 'token', 'v']);
    const refused = { orgId: ORG, query: () => Promise.reject(new Error('23514')) } as unknown as Parameters<OutboxInviteDelivery['deliver']>[0];
    await expect(new OutboxInviteDelivery(ring).deliver(refused, letter())).rejects.toThrow('23514');
  });
});

describe('the audit snapshot of an invite', () => {
  it('keeps no address, token or hash (PII policy, Q-62 4)', () => {
    const row = {
      id: '0190a5b0-0000-7000-8000-0000000000bb', orgId: '0190a5b0-0000-7000-8000-0000000000aa', email: 'person@example.invalid', role: 'viewer',
      scopeKind: 'all', envScope: [], teams: ['SRE'], invitedBy: null, tokenHash: Buffer.alloc(32, 7), expiresAt: new Date(0), acceptedAt: null, createdAt: new Date(0),
    } as unknown as Parameters<typeof inviteSnapshot>[0];
    const snapshot = inviteSnapshot(row);
    expect(Object.keys(snapshot).sort()).toEqual(['env_scope', 'expires_at', 'id', 'invited_by', 'role', 'teams']);
    expect(snapshot['teams']).toEqual(['SRE']);
    expect(JSON.stringify(snapshot)).not.toMatch(/example\.invalid|0707/);
  });
});

describe('limits of invite letters (INTERIM, Q-104)', () => {
  it('the defaults: the cooldown of sign-in mail, 100 a company and 10 an address within 24 hours', () => {
    expect(DEFAULT_INVITE_MAIL_LIMITS).toEqual({ cooldownMs: 60_000, dailyPerCompany: 100, dailyPerAddress: 10, windowMs: 86_400_000 });
    expect(Object.isFrozen(DEFAULT_INVITE_MAIL_LIMITS)).toBe(true);
  });

  const A = '0190a5b0-0000-7000-8000-0000000000a1';
  const B = '0190a5b0-0000-7000-8000-0000000000b2';
  const waitOf = (r: { wait: number }): number => r.wait;

  it('one letter per normalised address per company per cooldown, exactly at the boundary the next one goes', () => {
    const cooldown = new InviteCooldown(60_000, 100, 86_400_000);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 1_000))).toBe(0);
    expect(waitOf(cooldown.take(A, ' A@Example.INVALID ', 1_001))).toBe(59_999);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 60_999))).toBe(1);
    expect(waitOf(cooldown.take(A, 'b@example.invalid', 60_999))).toBe(0);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 61_000))).toBe(0);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 61_000))).toBe(60_000);
    expect(inviteAddressKey('a@example.invalid')).not.toContain('example');
  });

  it('the cooldown of one company never delays another company (and the refusal names no other company)', () => {
    const cooldown = new InviteCooldown(60_000, 100, 86_400_000);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 1_000))).toBe(0);
    expect(waitOf(cooldown.take(B, 'a@example.invalid', 1_001))).toBe(0);
    expect(inviteAddressKey('a@example.invalid', A)).not.toBe(inviteAddressKey('a@example.invalid', B));
  });

  it('the cap counts distinct companies: one company never trips it for another, N distinct companies do; the wait is the whole window', () => {
    const cooldown = new InviteCooldown(10, 3, 1_000);
    for (let i = 0; i < 20; i += 1) expect(waitOf(cooldown.take(A, 'a@example.invalid', 100 + i * 20))).toBe(0);
    expect(waitOf(cooldown.take(B, 'a@example.invalid', 600))).toBe(0);
    expect(waitOf(cooldown.take('0190a5b0-0000-7000-8000-0000000000c3', 'a@example.invalid', 601))).toBe(0);
    expect(cooldown.take('0190a5b0-0000-7000-8000-0000000000d4', 'a@example.invalid', 700)).toEqual({ ok: false, wait: 1_000, why: 'address_cap' });
    expect(waitOf(cooldown.take(A, 'other@example.invalid', 700))).toBe(0);
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 701))).toBe(0); // a counted company is not refused by the cap
    expect(waitOf(cooldown.take('0190a5b0-0000-7000-8000-0000000000d4', 'a@example.invalid', 1_200))).toBe(0); // A's slot aged out
  });

  it('a refused letter reserves nothing; a released reservation gives the cooldown and the cap slot back', () => {
    const cooldown = new InviteCooldown(60_000, 1, 1_000_000);
    const first = cooldown.take(A, 'a@example.invalid', 1_000);
    if (!first.ok) throw new Error('expected a reservation');
    expect(cooldown.take(B, 'a@example.invalid', 1_001)).toMatchObject({ why: 'address_cap' });
    first.release();
    first.release(); // twice is harmless
    const again = cooldown.take(A, 'a@example.invalid', 1_002);
    expect(again.wait).toBe(0);
    // Parallel callers: the second is refused while the first is still reserved.
    expect(waitOf(cooldown.take(A, 'a@example.invalid', 1_003))).toBeGreaterThan(0);
  });

  it('releasing a failed repeat from a company already counted keeps that company\'s earlier cap slot', () => {
    const cooldown = new InviteCooldown(10, 3, 1_000);
    const address = 'a@example.invalid';
    expect(waitOf(cooldown.take(A, address, 0))).toBe(0); // A's letter is sent: its slot is counted
    const repeat = cooldown.take(A, address, 100); // after the cooldown A takes again ...
    if (!repeat.ok) throw new Error('expected a reservation');
    repeat.release(); // ... and the send fails: the repeat is given back, A's earlier slot stays
    expect(waitOf(cooldown.take(B, address, 200))).toBe(0);
    expect(waitOf(cooldown.take('0190a5b0-0000-7000-8000-0000000000c3', address, 201))).toBe(0); // the cap (3) minus A's slot is now full
    expect(cooldown.take('0190a5b0-0000-7000-8000-0000000000d4', address, 300)).toEqual({ ok: false, wait: 1_000, why: 'address_cap' });
    expect(waitOf(cooldown.take(A, address, 400))).toBe(0); // A still holds its slot and is not refused
  });
});

describe('the key of refused acceptances', () => {
  const request = (ip: string | undefined, remote: string) => ({ ip, socket: { remoteAddress: remote } }) as unknown as Parameters<typeof acceptThrottleKey>[0];

  it('the address Express gives (trusted proxies followed), else the socket; IPv6 by its /64', () => {
    expect(acceptThrottleKey(request('203.0.113.7', '127.0.0.1'))).toBe('invite-accept:203.0.113.7');
    expect(acceptThrottleKey(request(undefined, '198.51.100.1'))).toBe('invite-accept:198.51.100.1');
    expect(acceptThrottleKey(request('2001:db8:1:2::1', '127.0.0.1'))).toBe(acceptThrottleKey(request('2001:db8:1:2:ffff:ffff:ffff:fffe', '127.0.0.1')));
    expect(acceptThrottleKey(request('2001:db8:1:2::1', '127.0.0.1'))).not.toBe(acceptThrottleKey(request('2001:db8:1:3::1', '127.0.0.1')));
    expect(acceptThrottleKey(request('::ffff:192.0.2.1', '127.0.0.1'))).toBe('invite-accept:192.0.2.1');
  });
});

describe('the invite preview (T-250)', () => {
  it('a masked address keeps the first character and the domain; nothing that is not an address is shown', () => {
    expect(maskEmail('anna@example.com')).toBe('a***@example.com');
    expect(maskEmail('Ёлка@пример.рф')).toBe('Ё***@пример.рф');
    // A character outside the BMP is one character, not half of a surrogate pair.
    expect(maskEmail('😀x@example.com')).toBe('😀***@example.com');
    expect(maskEmail('"a@b"@example.com')).toBe('"***@example.com');
    expect(maskEmail('a@example.com')).toBe('a***@example.com');
    for (const odd of ['', 'no-at', '@example.com']) expect(maskEmail(odd)).toBe('***');
    expect(maskEmail('anna.smith@example.com')).not.toContain('nna');
  });

  it('the address mode is given explicitly; anything but full or masked refuses to start', () => {
    expect(SHIPPED_PREVIEW_EMAIL).toBe('full');
    for (const mode of ['full', 'masked'] as const) expect(orgsProviders({ previewEmail: mode, mfaSwitch: 'own_second_factor' })).toContainEqual(expect.objectContaining({ useValue: mode }));
    for (const bad of ['partial', '', undefined]) {
      expect(() => orgsProviders({ previewEmail: bad as PreviewEmail, mfaSwitch: 'own_second_factor' })).toThrow(/previewEmail/);
    }
  });

  describe('HTTP without a database', () => {
    let app: INestApplication;
    let base = '';
    const touched: string[] = [];
    const lines: string[] = [];
    const refuse = (name: string) => (): Promise<never> => {
      touched.push(name);
      return Promise.reject(new Error('no database'));
    };
    const database = { models: {}, tenant: refuse('tenant'), user: refuse('user'), lookup: refuse('lookup'), close: () => Promise.resolve() } as unknown as ApiDatabase;

    beforeAll(async () => {
      app = await createApi({
        database,
        keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
        logger: createLogger((_level, line) => void lines.push(line)),
        modules: [apiModule],
        limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
      });
      await app.listen(0, '127.0.0.1');
      base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    });
    afterAll(async () => {
      await app.close();
    });

    const preview = (token: string) => fetch(`${base}/api/v1/invites/${encodeURIComponent(token)}`);
    const accept = (token: string) =>
      fetch(`${base}/api/v1/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}' });

    it('cross-site previews and acceptances are refused (403) before the counter: they lock nobody out', async () => {
      for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }]) {
        for (let i = 0; i < 6; i += 1) {
          const response = await fetch(`${base}/api/v1/invites/junk`, { headers });
          expect(response.status).toBe(403);
          expect(response.headers.get('cache-control')).toBe('no-store');
          expect(((await response.json()) as { error: { code: string } }).error.code).toBe('forbidden');
          const accepted = await fetch(`${base}/api/v1/invites/junk/accept`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
          expect(accepted.status).toBe(403);
        }
      }
      expect(touched).toEqual([]);
      // Not counted: the next test reaches its lock only at its own fifth refused try.
    });

    it('a token that is not an invite token: token_invalid, not cached, before any database work; preview and accept share one budget', async () => {
      const tokens = ['nope', 'dz_at_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'dz_inv_short'];
      const bodies: string[] = [];
      for (const token of tokens) {
        const response = await preview(token);
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
        bodies.push(await response.text());
      }
      expect(new Set(bodies).size).toBe(1);
      expect(JSON.parse(bodies[0] ?? '')).toEqual({ error: { code: 'token_invalid', message: 'the invite is not valid' } });
      // The answer of accept to the same token is the same body: one answer for an unusable link on both routes.
      expect(await (await accept('nope')).text()).toBe(bodies[0]);
      expect(touched).toEqual([]);
      // 3 refused previews + 1 refused acceptance + 1 more preview: the fifth locks the address for BOTH routes.
      expect((await preview('nope')).status).toBe(401);
      const lockedPreview = await preview('nope');
      expect(lockedPreview.status).toBe(429);
      expect(Number(lockedPreview.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(lockedPreview.headers.get('cache-control')).toBe('no-store');
      expect(((await lockedPreview.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
      expect((await accept('nope')).status).toBe(429);
      expect(touched).toEqual([]);
    });

    it('no token in the logs', () => {
      expect(lines.join('\n')).not.toMatch(/dz_inv_|dz_at_a|nope/);
    });
  });
});

describe('company-required second factor: the switch (T-382)', () => {
  it('switching on under own_second_factor needs the owner to have one; under none it needs nothing', () => {
    expect(mfaSwitchRefusal('own_second_factor', true, false)).toBe('own_second_factor_missing');
    expect(mfaSwitchRefusal('own_second_factor', true, true)).toBeNull();
    expect(mfaSwitchRefusal('none', true, false)).toBeNull();
  });

  it('switching off, or sending the stored value, is never refused by the rule', () => {
    for (const rule of MFA_SWITCH_RULES) {
      expect(mfaSwitchRefusal(rule, false, false)).toBeNull();
      expect(mfaSwitchRefusal(rule, false, true)).toBeNull();
    }
  });

  it('the rule is given explicitly; anything else refuses to start; the shipped one is own_second_factor (INTERIM)', () => {
    expect(SHIPPED_MFA_SWITCH).toBe('own_second_factor');
    for (const rule of MFA_SWITCH_RULES) {
      expect(orgsProviders({ previewEmail: 'full', mfaSwitch: rule })).toContainEqual({ provide: MFA_SWITCH, useValue: rule });
    }
    for (const bad of ['owner', '', undefined]) {
      expect(() => orgsProviders({ previewEmail: 'full', mfaSwitch: bad as MfaSwitchRule })).toThrow(/mfaSwitch/);
    }
  });
});
