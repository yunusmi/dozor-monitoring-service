// Who may change an incident (access.ts), without a database: the token of the request comes as its access, read before the incident
// was locked (T-248), with the user id of its creator. Refusals: a limited caller env_scope_denied, an unlimited one forbidden on a live
// environment (T-055 review round 2) and invalid_state on an archived one (Q-65).
import { describe, expect, it } from 'vitest';
import { FoundationError, type Principal, type RequestContext } from '../../app/index.ts';
import type { LoadedTokenAccess } from '../tokens/access.ts';
import { assertMayChange, assertMayCreate, assertMayPublish, callerTokenAccess, type IncidentPlace, type NewIncidentPlace } from './access.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const DEV = '0190a5b0-0000-7000-8000-0000000000e2';
const ARCHIVED = '0190a5b0-0000-7000-8000-0000000000e3';
const TOKEN = '0190a5b0-0000-7000-8000-0000000000b1';
const OTHER_TOKEN = '0190a5b0-0000-7000-8000-0000000000b2';
const CREATOR = '0190a5b0-0000-7000-8000-0000000000c1';
const USER = '0190a5b0-0000-7000-8000-000000000001';
const NOW = Date.UTC(2026, 11, 15, 10, 0, 0);
/** The live environments of the company (ARCHIVED is not one of them). */
const LIVE = [PROD, DEV];
const SCOPES = ['incidents:read', 'incidents:write'] as const;

const onProd: IncidentPlace = { envId: PROD, serviceEnvIds: [PROD, DEV] };
const onArchived: IncidentPlace = { envId: ARCHIVED, serviceEnvIds: null };

const tokenPrincipal = (envScope: readonly string[] | null): Principal => ({ kind: 'token', tokenId: TOKEN, orgId: ORG, scopes: [...SCOPES], envScope });

/** `tenant`: a stand-in that must never be used (every token read is the caller's, before the incident lock). */
const untouched = new Proxy(
  {},
  {
    get: () => {
      throw new Error('the tenant scope was used');
    },
  },
);

function asToken(envScope: readonly string[] | null = null): RequestContext {
  return { principal: tokenPrincipal(envScope), member: null, tenant: untouched, now: new Date(NOW) } as unknown as RequestContext;
}

function asMember(role: string, envScope: readonly string[] | null = null): RequestContext {
  const principal: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
  return { principal, member: { userId: USER, role, envScope }, tenant: untouched, now: new Date(NOW) } as unknown as RequestContext;
}

/** The token as callerTokenAccess reads it: issued for every environment (or `envScope`), its creator now `role`. */
function access(o: { role?: string | null; envScope?: readonly string[] | null; tokenId?: string; expiresAt?: number | null } = {}): LoadedTokenAccess {
  const role = o.role === undefined ? 'engineer' : o.role;
  return {
    tokenId: o.tokenId ?? TOKEN,
    token: { scopes: [...SCOPES], envScope: o.envScope === undefined ? null : o.envScope, expiresAt: o.expiresAt ?? null },
    creator: role === null ? null : { role, envScope: null },
    creatorId: role === null ? null : CREATOR,
    expiresAt: o.expiresAt === undefined || o.expiresAt === null ? null : new Date(o.expiresAt),
    lastUsedAt: null,
  };
}

describe('assertMayChange with an API token', () => {
  it('a token whose creator may act: the events name the token, acked_by its creator, from the access alone (T-248, Q-100 interim)', () => {
    expect(assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access())).toEqual({ eventActorId: TOKEN, userId: CREATOR });
  });

  it('refuses an unlimited token on a live environment with forbidden when its creator lost the right (T-055 review round 2)', () => {
    const refused = (): unknown => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ role: 'viewer' }));
    expect(refused).toThrow(expect.objectContaining({ code: 'forbidden', message: 'your role does not allow this' }));
  });

  it('refuses an unlimited token whose creator left (no creator) with forbidden, never with a user for acked_by', () => {
    expect(() => assertMayChange(asToken(), 'incidents.resolve', onProd, LIVE, access({ role: null }))).toThrow(expect.objectContaining({ code: 'forbidden' }));
  });

  it('refuses an expired token at the instant of expiry (forbidden, not a 409)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ expiresAt: NOW }))).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ expiresAt: NOW + 1 })).eventActorId).toBe(TOKEN);
  });

  it('a refused unlimited token on an archived environment: invalid_state, not forbidden (Q-65)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onArchived, LIVE, access({ role: 'viewer' }))).toThrow(expect.objectContaining({ code: 'invalid_state' }));
  });

  it('a token limited to other environments: env_scope_denied', () => {
    expect(() => assertMayChange(asToken([DEV]), 'incidents.ack', onProd, LIVE, access({ envScope: [DEV] }))).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
  });

  it('a token caller without its access, or with the access of another token, is a defect of the route (fail closed, never a pass)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, null)).toThrow(FoundationError);
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ tokenId: OTHER_TOKEN }))).toThrow(FoundationError);
  });
});

describe('assertMayChange with a member', () => {
  it('the member is the actor; a token access is never looked at', () => {
    expect(assertMayChange(asMember('engineer'), 'incidents.ack', onProd, LIVE, null)).toEqual({ eventActorId: USER, userId: USER });
    expect(() => assertMayChange(asMember('viewer'), 'incidents.ack', onProd, LIVE, null)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', onProd, LIVE, null)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
  });
});

describe('assertMayPublish and assertMayCreate with an API token', () => {
  const newPlace: NewIncidentPlace = { envId: PROD, env: 'live', serviceEnvIds: [PROD] };

  it('publish: the token id when its creator may manage status pages, forbidden when not', () => {
    expect(assertMayPublish(asToken(), onProd, LIVE, access({ role: 'admin' }))).toBe(TOKEN);
    expect(() => assertMayPublish(asToken(), onProd, LIVE, access({ role: 'viewer' }))).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => assertMayPublish(asToken(), onProd, LIVE, null)).toThrow(FoundationError);
  });

  it('create: the token id when its creator may open, forbidden when the creator left', () => {
    expect(assertMayCreate(asToken(), newPlace, LIVE, access())).toBe(TOKEN);
    expect(() => assertMayCreate(asToken(), newPlace, LIVE, access({ role: null }))).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => assertMayCreate(asToken(), newPlace, LIVE, null)).toThrow(FoundationError);
  });
});

describe('callerTokenAccess', () => {
  it('reads nothing for a member or a caller without a company scope', async () => {
    expect(await callerTokenAccess(asMember('owner'))).toBeNull();
    const noTenant = { principal: tokenPrincipal(null), member: null, tenant: null, now: new Date(NOW) } as unknown as RequestContext;
    expect(await callerTokenAccess(noTenant)).toBeNull();
  });
});
