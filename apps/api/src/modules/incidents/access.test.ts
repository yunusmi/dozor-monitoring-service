// Who may change an incident (access.ts), without a database: the token of the request comes as its access, read before the incident
// was locked (T-248), with the user id of its creator. Refusals: a limited caller env_scope_denied, an unlimited one forbidden on a live
// environment (T-055 review round 2) and invalid_state on an archived one (Q-65).
import { describe, expect, it } from 'vitest';
import { FoundationError, type Principal, type RequestContext } from '../../app/index.ts';
import type { LoadedTokenAccess } from '../tokens/access.ts';
import {
  ALERTED_ACCESS_PARAMS,
  type AlertedAccessParams,
  alertedAsk,
  assertMayChange,
  assertMayCreate,
  assertMayPublish,
  callerTokenAccess,
  type IncidentAction,
  type IncidentPlace,
  type NewIncidentPlace,
  sightOf,
  wasAlerted,
} from './access.ts';
import type { Query } from './escalate.ts';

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
    expect(assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access(), false)).toEqual({ eventActorId: TOKEN, userId: CREATOR });
  });

  it('refuses an unlimited token on a live environment with forbidden when its creator lost the right (T-055 review round 2)', () => {
    const refused = (): unknown => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ role: 'viewer' }), false);
    expect(refused).toThrow(expect.objectContaining({ code: 'forbidden', message: 'your role does not allow this' }));
  });

  it('refuses an unlimited token whose creator left (no creator) with forbidden, never with a user for acked_by', () => {
    expect(() => assertMayChange(asToken(), 'incidents.resolve', onProd, LIVE, access({ role: null }), false)).toThrow(expect.objectContaining({ code: 'forbidden' }));
  });

  it('refuses an expired token at the instant of expiry (forbidden, not a 409)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ expiresAt: NOW }), false)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ expiresAt: NOW + 1 }), false).eventActorId).toBe(TOKEN);
  });

  it('a refused unlimited token on an archived environment: invalid_state, not forbidden (Q-65)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onArchived, LIVE, access({ role: 'viewer' }), false)).toThrow(expect.objectContaining({ code: 'invalid_state' }));
  });

  it('a token limited to other environments: env_scope_denied', () => {
    expect(() => assertMayChange(asToken([DEV]), 'incidents.ack', onProd, LIVE, access({ envScope: [DEV] }), false)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
  });

  it('a token caller without its access, or with the access of another token, is a defect of the route (fail closed, never a pass)', () => {
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, null, false)).toThrow(FoundationError);
    expect(() => assertMayChange(asToken(), 'incidents.ack', onProd, LIVE, access({ tokenId: OTHER_TOKEN }), false)).toThrow(FoundationError);
  });
});

describe('assertMayChange with a member', () => {
  it('the member is the actor; a token access is never looked at', () => {
    expect(assertMayChange(asMember('engineer'), 'incidents.ack', onProd, LIVE, null, false)).toEqual({ eventActorId: USER, userId: USER });
    expect(() => assertMayChange(asMember('viewer'), 'incidents.ack', onProd, LIVE, null, false)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', onProd, LIVE, null, false)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
  });
});

// T-471 (Q-58, owner 2026-12-24): the person paged about an incident sees it and acknowledges it outside their environments.
describe('the alerted person (T-471)', () => {
  const INCIDENT = '0190a5b0-0000-7000-8000-0000000000d1';
  /** An incident of DEV whose service has since left DEV (T-017, reading 1). */
  const leftDev: IncidentPlace = { envId: DEV, serviceEnvIds: [PROD] };
  const OTHER_ACTIONS: readonly IncidentAction[] = ['incidents.resolve', 'incidents.escalate', 'incidents.note', 'postmortems.manage'];

  /** A query that answers `rows` and records every statement; `refuse`: any statement is a failure of the test. */
  function recorder(rows: Record<string, unknown>[] | 'refuse'): { query: Query; log: { sql: string; values: readonly unknown[] }[] } {
    const log: { sql: string; values: readonly unknown[] }[] = [];
    const query: Query = (sql, values = []) => {
      log.push({ sql, values });
      return rows === 'refuse' ? Promise.reject(new Error('no statement expected')) : Promise.resolve(rows);
    };
    return { query, log };
  }

  describe('assertMayChange', () => {
    it('a limited member alerted for an incident outside their environments acknowledges it as themself', () => {
      expect(assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', onProd, LIVE, null, true)).toEqual({ eventActorId: USER, userId: USER });
      expect(assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', leftDev, LIVE, null, true)).toEqual({ eventActorId: USER, userId: USER });
      expect(assertMayChange(asMember('admin', [DEV]), 'incidents.ack', onProd, LIVE, null, true)).toEqual({ eventActorId: USER, userId: USER });
    });

    it('not alerted: env_scope_denied as before, also for an incident whose service left their environment', () => {
      expect(() => assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', onProd, LIVE, null, false)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
      expect(() => assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', leftDev, LIVE, null, false)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    });

    it('alerted opens the ack only: resolve, escalate, notes and postmortems stay env_scope_denied', () => {
      for (const action of OTHER_ACTIONS) {
        expect(() => assertMayChange(asMember('engineer', [DEV]), action, onProd, LIVE, null, true), action).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
      }
    });

    it('an alerted viewer is refused by role (forbidden), never given the ack', () => {
      expect(() => assertMayChange(asMember('viewer', [DEV]), 'incidents.ack', onProd, LIVE, null, true)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    });

    it('an archived environment opens nothing to the alerted person', () => {
      expect(() => assertMayChange(asMember('engineer', [DEV]), 'incidents.ack', onArchived, LIVE, null, true)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    });

    it('an API token is never alerted: a limited token stays refused whatever the flag says', () => {
      expect(() => assertMayChange(asToken([DEV]), 'incidents.ack', onProd, LIVE, access({ envScope: [DEV] }), true)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    });

    it('an unlimited member is unchanged by the flag', () => {
      expect(assertMayChange(asMember('engineer'), 'incidents.ack', onProd, LIVE, null, true)).toEqual({ eventActorId: USER, userId: USER });
      expect(() => assertMayChange(asMember('viewer'), 'incidents.ack', onProd, LIVE, null, true)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    });
  });

  describe('alertedAsk', () => {
    it('only for a limited member: an unlimited member and an API token are never asked', () => {
      expect(alertedAsk(asMember('engineer'), ALERTED_ACCESS_PARAMS)).toBeNull();
      expect(alertedAsk(asToken([DEV]), ALERTED_ACCESS_PARAMS)).toBeNull();
      expect(alertedAsk(asMember('engineer', [DEV]), ALERTED_ACCESS_PARAMS)).toEqual({ userId: USER, dueBy: new Date(NOW) });
    });

    it('the interim counts pages whose time has come; planned counts every recorded page', () => {
      expect(ALERTED_ACCESS_PARAMS.pages).toBe('rung');
      expect(alertedAsk(asMember('engineer', [DEV]), { pages: 'planned' })).toEqual({ userId: USER, dueBy: null });
    });

    it('fails closed on a malformed parameter or an instant that is not a time', () => {
      const bad = { pages: 'sometimes' } as unknown as AlertedAccessParams;
      expect(() => alertedAsk(asMember('engineer', [DEV]), bad)).toThrow(FoundationError);
      const principal: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
      const nan = { principal, member: { userId: USER, role: 'engineer', envScope: [DEV] }, tenant: untouched, now: new Date(Number.NaN) } as unknown as RequestContext;
      expect(() => alertedAsk(nan, ALERTED_ACCESS_PARAMS)).toThrow(FoundationError);
    });
  });

  describe('wasAlerted', () => {
    it('one statement on incident_pages of this company, incident and person, due by the instant', async () => {
      const { query, log } = recorder([{ found: 1 }]);
      expect(await wasAlerted(query, ORG, INCIDENT, { userId: USER, dueBy: new Date(NOW) })).toBe(true);
      expect(log).toHaveLength(1);
      expect(log[0]?.sql).toMatch(/FROM incident_pages WHERE org_id = \$1 AND incident_id = \$2 AND user_id = \$3 AND at <= \$4::timestamptz LIMIT 1$/);
      expect(log[0]?.values).toEqual([ORG, INCIDENT, USER, new Date(NOW)]);
    });

    it('planned: no time condition; no row is false', async () => {
      const { query, log } = recorder([]);
      expect(await wasAlerted(query, ORG, INCIDENT, { userId: USER, dueBy: null })).toBe(false);
      expect(log[0]?.sql).not.toContain('at <=');
      expect(log[0]?.values).toEqual([ORG, INCIDENT, USER]);
    });
  });

  describe('sightOf', () => {
    it('a caller who sees the incident anyway is not asked about pages', async () => {
      const { query } = recorder('refuse');
      expect(await sightOf(asMember('engineer'), query, ORG, INCIDENT, onProd, LIVE, ALERTED_ACCESS_PARAMS)).toMatchObject({ visible: true, alerted: false });
      const own = await sightOf(asMember('engineer', [PROD]), query, ORG, INCIDENT, onProd, LIVE, ALERTED_ACCESS_PARAMS);
      expect(own).toEqual({ visible: true, envIds: [PROD], alerted: false });
    });

    it('a limited member paged about it sees it whole (its environment), else not at all', async () => {
      const paged = recorder([{ found: 1 }]);
      expect(await sightOf(asMember('engineer', [DEV]), paged.query, ORG, INCIDENT, onProd, LIVE, ALERTED_ACCESS_PARAMS)).toEqual({ visible: true, envIds: [PROD], alerted: true });
      expect(paged.log[0]?.values).toEqual([ORG, INCIDENT, USER, new Date(NOW)]);
      expect(await sightOf(asMember('viewer', [DEV]), paged.query, ORG, INCIDENT, leftDev, LIVE, ALERTED_ACCESS_PARAMS)).toEqual({ visible: true, envIds: [DEV], alerted: true });
      const never = recorder([]);
      expect(await sightOf(asMember('engineer', [DEV]), never.query, ORG, INCIDENT, onProd, LIVE, ALERTED_ACCESS_PARAMS)).toEqual({ visible: false, envIds: [], alerted: false });
    });

    it('an archived environment or an API token: not visible, and nothing is asked', async () => {
      const { query } = recorder('refuse');
      expect(await sightOf(asMember('engineer', [DEV]), query, ORG, INCIDENT, onArchived, LIVE, ALERTED_ACCESS_PARAMS)).toMatchObject({ visible: false, alerted: false });
      expect(await sightOf(asToken([DEV]), query, ORG, INCIDENT, onProd, LIVE, ALERTED_ACCESS_PARAMS)).toMatchObject({ visible: false, alerted: false });
    });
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
