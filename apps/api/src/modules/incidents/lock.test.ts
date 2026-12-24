// The locks of a change of one incident, against a recording stand-in of the tenant scope (T-248, T-055 review round 2): the token of
// the request and the membership of its creator are locked BEFORE the incident row (company, then membership and token, then the
// incident), the same order as the removal of a member (company, membership, then the rows its ON DELETE SET NULL updates: the token,
// incidents.acked_by). The incidents module never reads api_tokens itself: the creator comes with the token access.
// incidents.integration.ts runs the same sequence against Postgres with a member removed at the same time.
import { describe, expect, it } from 'vitest';
import type { Principal, RequestContext } from '../../app/index.ts';
import type { Query } from './escalate.ts';
import { lockedForChange } from './lock.ts';
import type { Row } from './rows.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
const SERVICE = '0190a5b0-0000-7000-8000-0000000000a1';
const INCIDENT = '0190a5b0-0000-7000-8000-0000000000d1';
const OTHER_INCIDENT = '0190a5b0-0000-7000-8000-0000000000d2';
const TOKEN = '0190a5b0-0000-7000-8000-0000000000b1';
const CREATOR = '0190a5b0-0000-7000-8000-0000000000c1';
const USER = '0190a5b0-0000-7000-8000-000000000001';
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

type Tenant = NonNullable<RequestContext['tenant']>;

function incidentRow(): Row {
  return {
    id: INCIDENT,
    kind: 'check',
    env_id: ENV,
    root_check_id: '0190a5b0-0000-7000-8000-0000000000f1',
    root_service_id: SERVICE,
    agent_id: null,
    severity: 'critical',
    status: 'acknowledged',
    started_at: new Date(T0),
    acked_at: new Date(T0 + 60_000),
    acked_by: CREATOR,
    resolved_at: null,
    escalated: false,
    escalation_level: 0,
    escalation_plan_base: 0,
    last_notified_at: new Date(T0),
    last_step_at: new Date(T0),
    last_alert_at: new Date(T0),
    escalate_at: null,
    escalation_waits: null,
    maintenance: false,
    grouped_into: null,
    opened_round_at: new Date(T0 - 30_000),
    closed_round_at: null,
    escalation_policy_snapshot: null,
  };
}

interface Stored {
  /** The api_tokens row; null: revoked. */
  readonly token?: Row | null;
  /** The membership of the creator; null: not a member (any more). */
  readonly creator?: Row | null;
  /** The environments of the root service (default: the incident's); [] = the service left it (T-017, reading 1). */
  readonly serviceEnvIds?: readonly string[];
  /** Whether incident_pages holds a page of the caller about the incident (T-471). */
  readonly paged?: boolean;
}

/** Every statement and model read in the order they ran, as `<relation> <lock>`; model reads go through `models`, SQL through `query`. */
function stand(stored: Stored = {}): { tenant: Tenant; log: string[] } {
  const log: string[] = [];
  const LOCK = { SHARE: 'FOR SHARE', UPDATE: 'FOR UPDATE', KEY_SHARE: 'FOR KEY SHARE', NO_KEY_UPDATE: 'FOR NO KEY UPDATE' };
  const lockOf = (options: { readonly lock?: unknown }): string => (typeof options.lock === 'string' ? options.lock : 'none');
  const token =
    stored.token === undefined
      ? { id: TOKEN, scopes: ['incidents:read', 'incidents:write'], scopeKind: 'all', envScope: [], createdBy: CREATOR, expiresAt: null, lastUsedAt: null }
      : stored.token;
  const creator = stored.creator === undefined ? { userId: CREATOR, role: 'engineer', scopeKind: 'all', envScope: [], teams: [] } : stored.creator;
  const env = { id: ENV, name: 'Prod', key: 'prod', oncallEnabled: true, copiedFrom: null, createdAt: new Date(T0), archivedAt: null };
  const models = {
    Environment: {
      findAll: (options: { readonly lock?: unknown }) => {
        log.push(`environments ${lockOf(options)}`);
        return Promise.resolve([env]);
      },
    },
    Membership: {
      findOne: (options: { readonly lock?: unknown }) => {
        log.push(`memberships ${lockOf(options)}`);
        return Promise.resolve(creator);
      },
    },
    ApiToken: {
      findOne: (options: { readonly lock?: unknown }) => {
        log.push(`api_tokens ${lockOf(options)}`);
        return Promise.resolve(token);
      },
    },
  };
  const query: Query = (sql) => {
    // The relation of the statement itself, not of a subquery or a function call in its columns.
    let outer = sql;
    for (let inner = outer.replace(/\([^()]*\)/g, ''); inner !== outer; inner = outer.replace(/\([^()]*\)/g, '')) outer = inner;
    const relation = /FROM (\w+)/.exec(outer)?.[1] ?? sql.slice(0, 20);
    const lock = /FOR (NO KEY UPDATE|KEY SHARE|UPDATE|SHARE)/.exec(sql)?.[0] ?? 'none';
    log.push(`${relation} ${lock}`);
    if (relation === 'orgs') return Promise.resolve([{ found: 1 }]);
    if (relation === 'incidents') return Promise.resolve([incidentRow()]);
    if (relation === 'services') return Promise.resolve([{ id: SERVICE, env_ids: [...(stored.serviceEnvIds ?? [ENV])] }]);
    if (relation === 'incident_pages') return Promise.resolve(stored.paged === true ? [{ found: 1 }] : []);
    // Answered (and logged as `api_tokens <lock> (sql)`) so that a module reading the token itself is seen, not only refused.
    if (relation === 'api_tokens') {
      log[log.length - 1] += ' (sql)';
      return Promise.resolve(token === null ? [] : [{ created_by: token['createdBy'] }]);
    }
    return Promise.reject(new Error(`unexpected statement on ${relation}`));
  };
  const tenant = { orgId: ORG, query, models, transaction: { LOCK } } as unknown as Tenant;
  return { tenant, log };
}

const tokenPrincipal: Principal = { kind: 'token', tokenId: TOKEN, orgId: ORG, scopes: ['incidents:read', 'incidents:write'], envScope: null };
const userPrincipal: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };

function context(tenant: Tenant, principal: Principal = tokenPrincipal, envScope: readonly string[] | null = null): RequestContext {
  const member = principal.kind === 'user' ? { userId: USER, role: 'engineer', envScope } : null;
  return { principal, member, tenant, now: new Date(T0 + 120_000) } as unknown as RequestContext;
}

/** The statements that take a row lock, in order. */
const locks = (log: readonly string[]): string[] => log.filter((entry) => !entry.endsWith(' none'));

describe('lockedForChange: lock order (T-248)', () => {
  it('an API token: company, then the membership of its creator and the token, then the incident', async () => {
    const { tenant, log } = stand();
    await lockedForChange(context(tenant), tenant, INCIDENT, 'incidents.ack', null);
    expect(locks(log)).toEqual(['orgs FOR KEY SHARE', 'memberships FOR SHARE', 'api_tokens FOR SHARE', 'incidents FOR NO KEY UPDATE']);
  });

  it('the actor of a token is the token for events and its creator for acked_by, from the token access alone (no read of api_tokens)', async () => {
    const { tenant, log } = stand();
    const locked = await lockedForChange(context(tenant), tenant, INCIDENT, 'incidents.ack', null);
    expect(locked.actor).toEqual({ eventActorId: TOKEN, userId: CREATOR });
    // api_tokens is read by the tokens module only (twice: without, then with the lock); no statement of this module names it.
    expect(log.filter((entry) => entry.startsWith('api_tokens'))).toEqual(['api_tokens none', 'api_tokens FOR SHARE']);
  });

  it('a token revoked meanwhile is token_invalid before the incident is locked', async () => {
    const { tenant, log } = stand({ token: null });
    await expect(lockedForChange(context(tenant), tenant, INCIDENT, 'incidents.ack', null)).rejects.toMatchObject({ code: 'token_invalid' });
    expect(log.some((entry) => entry.startsWith('incidents'))).toBe(false);
  });

  it('a creator who is no longer a member: forbidden, and the incident was locked only after the membership was looked at', async () => {
    const { tenant, log } = stand({ creator: null });
    await expect(lockedForChange(context(tenant), tenant, INCIDENT, 'incidents.ack', null)).rejects.toMatchObject({ code: 'forbidden' });
    expect(locks(log)).toEqual(['orgs FOR KEY SHARE', 'memberships FOR SHARE', 'api_tokens FOR SHARE', 'incidents FOR NO KEY UPDATE']);
  });

  it('a member: the pipeline locked the membership already; here only company and incident, no token read', async () => {
    const { tenant, log } = stand();
    const locked = await lockedForChange(context(tenant, userPrincipal), tenant, INCIDENT, 'incidents.ack', null);
    expect(locked.actor).toEqual({ eventActorId: USER, userId: USER });
    expect(locks(log)).toEqual(['orgs FOR KEY SHARE', 'incidents FOR NO KEY UPDATE']);
    expect(log.some((entry) => entry.startsWith('api_tokens') || entry.startsWith('memberships'))).toBe(false);
  });

  it('a limited member who does not see the incident: the page is read after the incident lock, without a lock (T-471)', async () => {
    const paged = stand({ serviceEnvIds: [], paged: true });
    const locked = await lockedForChange(context(paged.tenant, userPrincipal, [ENV]), paged.tenant, INCIDENT, 'incidents.ack', null);
    expect(locked.actor).toEqual({ eventActorId: USER, userId: USER });
    expect(paged.log.filter((entry) => entry.startsWith('incidents') || entry.startsWith('incident_pages'))).toEqual(['incidents FOR NO KEY UPDATE', 'incidents none', 'incident_pages none']);
    expect(locks(paged.log)).toEqual(['orgs FOR KEY SHARE', 'incidents FOR NO KEY UPDATE']);
    const never = stand({ serviceEnvIds: [] });
    await expect(lockedForChange(context(never.tenant, userPrincipal, [ENV]), never.tenant, INCIDENT, 'incidents.ack', null)).rejects.toMatchObject({ code: 'not_found' });
    const resolve = stand({ serviceEnvIds: [], paged: true });
    await expect(lockedForChange(context(resolve.tenant, userPrincipal, [ENV]), resolve.tenant, INCIDENT, 'incidents.resolve', null)).rejects.toMatchObject({ code: 'env_scope_denied' });
  });

  it('a member who sees the incident anyway reads no page', async () => {
    const { tenant, log } = stand({ paged: true });
    await lockedForChange(context(tenant, userPrincipal, [ENV]), tenant, INCIDENT, 'incidents.ack', null);
    expect(log.some((entry) => entry.startsWith('incident_pages'))).toBe(false);
  });

  it('an action token for another incident is a 404 before any statement', async () => {
    const { tenant, log } = stand();
    const action: Principal = { kind: 'action_token', userId: USER, orgId: ORG, incidentId: OTHER_INCIDENT, tokenId: TOKEN, source: 'push' };
    await expect(lockedForChange(context(tenant, action), tenant, INCIDENT, 'incidents.ack', 'ACK')).rejects.toMatchObject({ code: 'not_found' });
    expect(log).toEqual([]);
  });
});
