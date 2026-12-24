// What a caller sees of a service (Q-58, T-178): a member through objectView; a token on the services routes through the token row and
// the CURRENT membership of its creator read again (loadTokenAccess) and core tokenObjectView with the scope of the route
// (`services:write`, or `checks:write` on the checks routes, T-481), and checkView of checks/access.ts the same way. The tenant is a
// stand-in that answers the reads of tokens/access.ts; the real database: services.integration.ts and checks.integration.ts.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Member, Principal, RequestContext } from '../../app/index.ts';
import { checkView, tokenAccessOf } from '../checks/access.ts';
import type { Tenant as ChecksTenant } from '../checks/store.ts';
import { assertSees, seeService, serviceView, type ServiceRouteScope } from './access.ts';
import type { StoredService, Tenant } from './store.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const TOKEN_ID = '0190a5b0-0000-7000-8000-0000000000bb';
const CREATOR = '0190a5b0-0000-7000-8000-0000000000cc';
const USER = '0190a5b0-0000-7000-8000-000000000001';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const DEV = '0190a5b0-0000-7000-8000-0000000000e3';
const COMPANY = [PROD, STAGE, DEV];
const NOW = new Date('2026-12-24T12:00:00.000Z');
const HIDDEN = { visible: false, envIds: [] };

interface TokenRow {
  id: string;
  scopes: string[];
  scopeKind: 'all' | 'list';
  envScope: string[];
  createdBy: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
}
interface MemberRow {
  userId: string;
  role: string;
  scopeKind: 'all' | 'list';
  envScope: string[];
  teams: string[];
}

let tokenRow: TokenRow | null;
let member: MemberRow | null;
let archived: string[];
/** How many times the token row was read: every token route reads it, members do not. */
let tokenReads: number;

const where = (options: unknown): Record<string, unknown> => (options as { where: Record<string, unknown> }).where;

const tenant = {
  orgId: ORG,
  transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
  models: {
    ApiToken: {
      findOne: (options: unknown) => {
        tokenReads++;
        return Promise.resolve(tokenRow !== null && tokenRow.id === where(options)['id'] ? { ...tokenRow, orgId: ORG } : null);
      },
    },
    Membership: {
      findOne: (options: unknown) => Promise.resolve(member !== null && member.userId === where(options)['userId'] ? member : null),
    },
    Environment: {
      findAll: () => Promise.resolve(archived.map((id) => ({ id, archivedAt: new Date(0) }))),
    },
  },
} as unknown as Tenant;

const service = (envIds: readonly string[]): StoredService => ({
  id: '0190a5b0-0000-7000-8000-0000000000f1',
  name: 'shop',
  type: 'http',
  ownerTeam: null,
  managedBy: 'terraform',
  createdAt: NOW,
  envs: envIds.map((envId) => ({ envId, baseUrl: null, enabled: true })) as unknown as StoredService['envs'],
  deps: [],
});

/** The principal as the pipeline gives it: the rights read again in the transaction (already narrowed to the creator). */
const asToken = (scopes: readonly string[], envScope: readonly string[] | null): RequestContext =>
  ({ member: null, principal: { kind: 'token', tokenId: TOKEN_ID, orgId: ORG, scopes, envScope }, now: NOW, tenant }) as unknown as RequestContext;
const user: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
const asMember = (role: Member['role'], envScope: readonly string[] | null): RequestContext =>
  ({ member: { userId: USER, role, envScope }, principal: user, now: NOW, tenant }) as unknown as RequestContext;

const view = (ctx: RequestContext, envIds: readonly string[], via: ServiceRouteScope = 'services:write') => serviceView(ctx, tenant, service(envIds), COMPANY, via);

beforeEach(() => {
  tokenRow = { id: TOKEN_ID, scopes: ['services:write'], scopeKind: 'list', envScope: [DEV, STAGE], createdBy: CREATOR, expiresAt: null, lastUsedAt: null };
  member = { userId: CREATOR, role: 'admin', scopeKind: 'all', envScope: [], teams: [] };
  archived = [];
  tokenReads = 0;
});

describe('serviceView of a services:write token (services routes)', () => {
  it('sees a service only within the environments of the token, read again from its row', async () => {
    const ctx = asToken(['services:write'], [DEV, STAGE]);
    expect(await view(ctx, COMPANY)).toEqual({ visible: true, envIds: [STAGE, DEV] });
    expect(await view(ctx, [PROD, DEV])).toEqual({ visible: true, envIds: [DEV] });
    expect(await view(ctx, [PROD])).toEqual(HIDDEN);
    expect(await view(ctx, [])).toEqual(HIDDEN);
    expect(tokenReads).toBeGreaterThan(0);
  });

  it('the stored row decides, not the principal: a token of every environment sees every one, also a service in none yet', async () => {
    tokenRow = { ...tokenRow!, scopeKind: 'all', envScope: [] };
    // The principal says DEV only; the row read again in the transaction says every environment.
    const ctx = asToken(['services:write'], [DEV]);
    expect(await view(ctx, COMPANY)).toEqual({ visible: true, envIds: COMPANY });
    expect(await view(ctx, [])).toEqual({ visible: true, envIds: [] });
  });

  it('an expired token sees nothing, exactly at its expiry too', async () => {
    const ctx = asToken(['services:write'], [DEV, STAGE]);
    tokenRow = { ...tokenRow!, expiresAt: NOW };
    expect(await view(ctx, [DEV])).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, expiresAt: new Date(NOW.getTime() - 1) };
    expect(await view(ctx, [DEV])).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, expiresAt: new Date(NOW.getTime() + 1) };
    expect(await view(ctx, [DEV])).toEqual({ visible: true, envIds: [DEV] });
  });

  it('a token whose creator lost the role, the environment or the membership sees nothing', async () => {
    const ctx = asToken(['services:write'], [DEV, STAGE]);
    member = { ...member!, role: 'viewer' };
    expect(await view(ctx, [DEV])).toEqual(HIDDEN);
    member = { ...member, role: 'engineer', scopeKind: 'list', envScope: [PROD] };
    expect(await view(ctx, [DEV, STAGE])).toEqual(HIDDEN);
    member = { ...member, envScope: [STAGE] };
    expect(await view(ctx, [DEV, STAGE])).toEqual({ visible: true, envIds: [STAGE] });
    // An environment of the creator that is archived grants nothing.
    archived = [STAGE];
    expect(await view(ctx, [DEV, STAGE], 'services:write')).toEqual(HIDDEN);
    archived = [];
    member = null;
    expect(await view(ctx, [DEV])).toEqual(HIDDEN);
    member = { userId: CREATOR, role: 'admin', scopeKind: 'all', envScope: [], teams: [] };
    tokenRow = { ...tokenRow!, createdBy: null };
    expect(await view(ctx, [DEV])).toEqual(HIDDEN);
  });

  it('a token without services:write on its row sees nothing on the services routes', async () => {
    tokenRow = { ...tokenRow!, scopes: ['checks:write'] };
    expect(await view(asToken(['checks:write'], [DEV, STAGE]), [DEV])).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, scopes: ['metrics:read', 'deploys:write'] };
    expect(await view(asToken(['metrics:read', 'deploys:write'], [DEV, STAGE]), [DEV])).toEqual(HIDDEN);
  });

  it('a revoked token is refused with token_invalid', async () => {
    tokenRow = null;
    await expect(view(asToken(['services:write'], [DEV]), [DEV])).rejects.toMatchObject({ code: 'token_invalid' });
  });

  it('a route scope that is neither of the two sees nothing', async () => {
    expect(await view(asToken(['services:write'], [DEV, STAGE]), [DEV], 'metrics:read' as unknown as ServiceRouteScope)).toEqual(HIDDEN);
  });
});

describe('serviceView of a token on the checks routes (T-481)', () => {
  beforeEach(() => {
    tokenRow = { ...tokenRow!, scopes: ['checks:write'] };
  });

  it('a checks:write token sees the service of its checks within the environments of its row, read again', async () => {
    const ctx = asToken(['checks:write'], [DEV, STAGE]);
    expect(await view(ctx, [PROD, DEV], 'checks:write')).toEqual({ visible: true, envIds: [DEV] });
    expect(await view(ctx, [PROD], 'checks:write')).toEqual(HIDDEN);
    expect(tokenReads).toBeGreaterThan(0);
    // The row decides, not the principal.
    tokenRow = { ...tokenRow!, scopeKind: 'all', envScope: [] };
    expect(await view(asToken(['checks:write'], [DEV]), [PROD], 'checks:write')).toEqual({ visible: true, envIds: [PROD] });
  });

  it('an expired token or one whose creator lost the role or the environment sees nothing; a limited creator narrows it', async () => {
    const ctx = asToken(['checks:write'], [DEV, STAGE]);
    tokenRow = { ...tokenRow!, expiresAt: NOW };
    expect(await view(ctx, [DEV], 'checks:write')).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, expiresAt: null };
    member = { ...member!, role: 'viewer' };
    expect(await view(ctx, [DEV], 'checks:write')).toEqual(HIDDEN);
    member = { ...member, role: 'engineer', scopeKind: 'list', envScope: [PROD] };
    expect(await view(ctx, [DEV, STAGE], 'checks:write')).toEqual(HIDDEN);
    member = { ...member, envScope: [STAGE, PROD] };
    expect(await view(ctx, COMPANY, 'checks:write')).toEqual({ visible: true, envIds: [STAGE] });
    member = null;
    expect(await view(ctx, [DEV], 'checks:write')).toEqual(HIDDEN);
  });

  it('a services:write-only token sees nothing through checks:write, and a checks:write-only one nothing through services:write', async () => {
    tokenRow = { ...tokenRow!, scopes: ['services:write'] };
    expect(await view(asToken(['services:write'], [DEV, STAGE]), [DEV], 'checks:write')).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, scopes: ['checks:write'] };
    expect(await view(asToken(['checks:write'], [DEV, STAGE]), [DEV], 'services:write')).toEqual(HIDDEN);
  });
});

describe('checkView of checks/access.ts (T-481)', () => {
  const checksTenant: ChecksTenant = tenant;
  const see = async (ctx: RequestContext, envIds: readonly string[] | null, serviceEnvIds: readonly string[]) =>
    checkView(ctx, envIds, serviceEnvIds, COMPANY, await tokenAccessOf(ctx, checksTenant));

  beforeEach(() => {
    tokenRow = { ...tokenRow!, scopes: ['checks:write'] };
  });

  it('a checks:write token sees a check within the environments of its row and of its creator', async () => {
    const ctx = asToken(['checks:write'], [DEV, STAGE]);
    expect(await see(ctx, null, COMPANY)).toEqual({ visible: true, envIds: [STAGE, DEV] });
    expect(await see(ctx, [PROD, DEV], COMPANY)).toEqual({ visible: true, envIds: [DEV] });
    expect(await see(ctx, [PROD], COMPANY)).toEqual(HIDDEN);
    member = { ...member!, role: 'engineer', scopeKind: 'list', envScope: [STAGE, PROD] };
    expect(await see(ctx, null, COMPANY)).toEqual({ visible: true, envIds: [STAGE] });
    tokenRow = { ...tokenRow!, scopeKind: 'all', envScope: [] };
    expect(await see(ctx, null, COMPANY)).toEqual({ visible: true, envIds: [PROD, STAGE] });
  });

  it('an expired token, a creator who lost the role, the environment or the membership, another scope: nothing', async () => {
    const ctx = asToken(['checks:write'], [DEV, STAGE]);
    tokenRow = { ...tokenRow!, expiresAt: NOW };
    expect(await see(ctx, null, [DEV])).toEqual(HIDDEN);
    tokenRow = { ...tokenRow, expiresAt: null };
    member = { ...member!, role: 'viewer' };
    expect(await see(ctx, null, [DEV])).toEqual(HIDDEN);
    member = { ...member, role: 'admin', scopeKind: 'list', envScope: [PROD] };
    expect(await see(ctx, null, [DEV, STAGE])).toEqual(HIDDEN);
    member = null;
    expect(await see(ctx, null, [DEV])).toEqual(HIDDEN);
    member = { userId: CREATOR, role: 'admin', scopeKind: 'all', envScope: [], teams: [] };
    tokenRow = { ...tokenRow, scopes: ['services:write'] };
    expect(await see(asToken(['services:write'], [DEV, STAGE]), null, [DEV])).toEqual(HIDDEN);
  });

  it('a token whose row was not read (no access passed) sees nothing; a member needs no token read', async () => {
    expect(checkView(asToken(['checks:write'], null), null, [DEV], COMPANY)).toEqual(HIDDEN);
    expect(checkView(asToken(['checks:write'], null), null, [DEV], COMPANY, null)).toEqual(HIDDEN);
    expect(await see(asMember('viewer', [DEV]), null, [PROD, DEV])).toEqual({ visible: true, envIds: [DEV] });
    expect(tokenReads).toBe(0);
  });
});

describe('serviceView of a member and of other callers', () => {
  it('a member sees by objectView on every route, without reading a token', async () => {
    for (const via of ['services:write', 'checks:write'] as const) {
      expect(await view(asMember('viewer', [DEV]), [PROD, DEV], via)).toEqual({ visible: true, envIds: [DEV] });
      expect(await view(asMember('viewer', [DEV]), [PROD], via)).toEqual(HIDDEN);
      expect(await view(asMember('admin', null), [PROD], via)).toEqual({ visible: true, envIds: [PROD] });
    }
    expect(tokenReads).toBe(0);
  });

  it('an agent or another principal sees nothing', async () => {
    const agent = { member: null, principal: { kind: 'agent', agentId: USER, orgId: ORG }, now: NOW, tenant } as unknown as RequestContext;
    expect(await view(agent, [DEV])).toEqual(HIDDEN);
    expect(await view(agent, [DEV], 'checks:write')).toEqual(HIDDEN);
  });
});

describe('seeService and assertSees', () => {
  it('a missing or unseen service is a 404; a seen one comes back with its view', async () => {
    const ctx = asToken(['services:write'], [DEV, STAGE]);
    await expect(seeService(ctx, tenant, null, COMPANY, 'services:write')).rejects.toMatchObject({ code: 'not_found' });
    await expect(assertSees(ctx, tenant, service([PROD]), COMPANY, 'services:write')).rejects.toMatchObject({ code: 'not_found' });
    const seen = await seeService(ctx, tenant, service([PROD, DEV]), COMPANY, 'services:write');
    expect(seen.view).toEqual({ visible: true, envIds: [DEV] });
    expect(await assertSees(ctx, tenant, service([DEV]), COMPANY, 'services:write')).toMatchObject({ name: 'shop' });
    tokenRow = { ...tokenRow!, expiresAt: NOW };
    await expect(assertSees(ctx, tenant, service([DEV]), COMPANY, 'services:write')).rejects.toMatchObject({ code: 'not_found' });
  });
});
