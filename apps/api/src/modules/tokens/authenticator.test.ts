// The authenticator with a database stand-in: the lookup by hash, the row and the membership of the creator as the scopes return
// them. The real database: tokens.integration.ts.
import 'reflect-metadata';
import { issueToken } from '@dozor/crypto/tokens';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiDatabase, AuthRequest, Principal } from '../../app/index.ts';
import { ApiTokenAuthenticator } from './authenticator.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const TOKEN_ID = '0190a5b0-0000-7000-8000-0000000000bb';
const CREATOR = '0190a5b0-0000-7000-8000-0000000000cc';
const DEV = '0190a5b0-0000-7000-8000-0000000000d1';
const PROD = '0190a5b0-0000-7000-8000-0000000000d2';
const NOW = new Date('2026-12-04T12:00:00.000Z');
const ALL = ['checks:write', 'deploys:write', 'heartbeat:write', 'incidents:read', 'incidents:write', 'metrics:read', 'services:write'];

interface Row {
  id: string;
  tokenHash: Buffer;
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

let rows: Row[];
let members: MemberRow[];
/** Ids of the archived environments of the company (environments.archived_at IS NOT NULL). */
let archived: string[];
let touched: Date[];
let updatedRows: number;

const issued = issueToken('ci');
const value = issued.token.expose();

function where(options: unknown): Record<string, unknown> {
  return (options as { where: Record<string, unknown> }).where;
}

const models = {
  ApiToken: {
    findOne: (options: unknown) => {
      const w = where(options);
      const found = w['tokenHash'] instanceof Buffer ? rows.find((r) => r.tokenHash.equals(w['tokenHash'] as Buffer)) : rows.find((r) => r.id === w['id']);
      return Promise.resolve(found === undefined ? null : { ...found, orgId: ORG });
    },
    update: (values: { lastUsedAt: Date }) => {
      touched.push(values.lastUsedAt);
      return Promise.resolve([updatedRows]);
    },
  },
  Membership: {
    findOne: (options: unknown) => Promise.resolve(members.find((m) => m.userId === where(options)['userId']) ?? null),
  },
  Environment: {
    // Only the query of tokens/access.ts is answered: the archived ones. Any other condition is a mistake of the code under test.
    findAll: (options: unknown) => {
      const condition = where(options)['archivedAt'] as Record<symbol, unknown> | undefined;
      const symbols = condition === undefined ? [] : Object.getOwnPropertySymbols(condition);
      if (symbols.length !== 1 || condition?.[symbols[0]!] !== null || symbols[0]!.description !== 'ne') throw new Error('unexpected environment query');
      return Promise.resolve(archived.map((id) => ({ id, archivedAt: new Date(0) })));
    },
  },
};

const database = {
  lookup: (_kind: string, _value: unknown, fn: (scope: unknown) => Promise<unknown>) => fn({ models, transaction: {} }),
  tenant: (orgId: string, fn: (scope: unknown) => Promise<unknown>) => fn({ orgId, models, transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } } }),
} as unknown as ApiDatabase;

const authenticator = new ApiTokenAuthenticator(database, () => NOW);

function request(authorization: string | undefined): AuthRequest {
  return { method: 'GET', headers: authorization === undefined ? {} : { authorization }, params: {}, cookie: () => undefined };
}

async function principal(authorization = `Bearer ${value}`): Promise<Principal | null> {
  return authenticator.authenticate(request(authorization));
}

beforeEach(() => {
  rows = [{ id: TOKEN_ID, tokenHash: issued.hash, scopes: [...ALL], scopeKind: 'all', envScope: [], createdBy: CREATOR, expiresAt: null, lastUsedAt: null }];
  members = [{ userId: CREATOR, role: 'admin', scopeKind: 'all', envScope: [], teams: [] }];
  archived = [];
  touched = [];
  updatedRows = 1;
});

describe('ApiTokenAuthenticator', () => {
  it('is the api_token way', () => {
    expect(authenticator.kind).toBe('api_token');
  });

  it('recognises nothing without an API token (another way may)', async () => {
    expect(await authenticator.authenticate(request(undefined))).toBeNull();
    expect(await principal(`Bearer ${issueToken('access').token.expose()}`)).toBeNull();
    expect(await principal('Basic Zm9vOmJhcg==')).toBeNull();
  });

  it('a token of an admin with every scope and environment gets them all', async () => {
    const found = await principal();
    expect(found).toMatchObject({ kind: 'token', tokenId: TOKEN_ID, orgId: ORG, envScope: null });
    expect(found?.kind === 'token' ? [...found.scopes].sort() : null).toEqual(ALL);
  });

  it('refuses a malformed value with our prefix, an unknown and a revoked token', async () => {
    await expect(principal('Bearer dz_ci_nonsense')).rejects.toMatchObject({ code: 'token_invalid' });
    await expect(principal(`Bearer ${issueToken('ci').token.expose()}`)).rejects.toMatchObject({ code: 'token_invalid' });
    rows = [];
    await expect(principal()).rejects.toMatchObject({ code: 'token_invalid' });
  });

  it('refuses an expired token, also at exactly its expiry', async () => {
    rows[0]!.expiresAt = NOW;
    await expect(principal()).rejects.toMatchObject({ code: 'token_expired' });
    rows[0]!.expiresAt = new Date(NOW.getTime() + 1);
    expect(await principal()).toMatchObject({ kind: 'token' });
  });

  it('a creator demoted to viewer leaves only the reading scopes (Q-39)', async () => {
    members[0]!.role = 'viewer';
    const found = await principal();
    expect(found).toMatchObject({ envScope: null });
    expect(found?.kind === 'token' ? [...found.scopes].sort() : null).toEqual(['incidents:read', 'metrics:read']);
  });

  it('a creator limited to some environments limits the token to the intersection', async () => {
    rows[0]!.scopeKind = 'list';
    rows[0]!.envScope = [DEV, PROD];
    members[0] = { ...members[0]!, role: 'engineer', scopeKind: 'list', envScope: [DEV] };
    expect(await principal()).toMatchObject({ envScope: [DEV] });
    members[0] = { ...members[0], scopeKind: 'list', envScope: [] };
    expect(await principal()).toMatchObject({ envScope: [] });
  });

  it('archived environments grant nothing: they leave the token and the creator scope, a list never widens (T-177)', async () => {
    rows[0]!.scopeKind = 'list';
    rows[0]!.envScope = [DEV, PROD];
    archived = [PROD.toUpperCase()];
    expect(await principal()).toMatchObject({ envScope: [DEV] });
    // Every environment of the token archived: nothing, never every environment.
    archived = [DEV, PROD];
    expect(await principal()).toMatchObject({ envScope: [] });
    // A token of every environment stays so (the readers skip archived environments themselves); a creator limited to an archived one
    // gives the token nothing there.
    rows[0] = { ...rows[0]!, scopeKind: 'all', envScope: [] };
    archived = [PROD];
    expect(await principal()).toMatchObject({ envScope: null });
    members[0] = { ...members[0]!, role: 'engineer', scopeKind: 'list', envScope: [DEV, PROD] };
    expect(await principal()).toMatchObject({ envScope: [DEV] });
    members[0] = { ...members[0], scopeKind: 'list', envScope: [PROD] };
    expect(await principal()).toMatchObject({ envScope: [] });
  });

  it('a creator who left (created_by null) or is not a member gives no scope at all', async () => {
    rows[0]!.createdBy = null;
    expect(await principal()).toMatchObject({ scopes: [], envScope: [] });
    rows[0]!.createdBy = CREATOR;
    members = [];
    expect(await principal()).toMatchObject({ scopes: [], envScope: [] });
  });

  it('a limited owner (a corrupt record) gives nothing', async () => {
    members[0] = { ...members[0]!, role: 'owner', scopeKind: 'list', envScope: [DEV] };
    expect(await principal()).toMatchObject({ scopes: [] });
  });

  it('a corrupt stored scope is refused (no access is better than too much)', async () => {
    rows[0]!.scopeKind = 'all';
    rows[0]!.envScope = [DEV];
    await expect(principal()).rejects.toThrow();
  });

  it('a token revoked between the read and the last_used_at write is refused', async () => {
    updatedRows = 0;
    await expect(principal()).rejects.toMatchObject({ code: 'token_invalid' });
  });

  it('writes last_used_at at most once a minute', async () => {
    await principal();
    expect(touched).toEqual([NOW]);
    rows[0]!.lastUsedAt = new Date(NOW.getTime() - 30_000);
    await principal();
    expect(touched).toHaveLength(1);
  });

  describe('reread (the pipeline, in the transaction of the request)', () => {
    const scope = { orgId: ORG, models, transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } } } as never;
    const was = { kind: 'token', tokenId: TOKEN_ID, orgId: ORG, scopes: [], envScope: null } as Principal;

    it('gives the current rights of the token and its creator', async () => {
      members[0]!.role = 'viewer';
      for (const lock of ['share', 'none'] as const) {
        const fresh = await authenticator.reread(scope, was, lock);
        expect(fresh).toMatchObject({ kind: 'token', tokenId: TOKEN_ID, orgId: ORG, envScope: null });
        expect(fresh.kind === 'token' ? [...fresh.scopes].sort() : null).toEqual(['incidents:read', 'metrics:read']);
      }
    });

    it('refuses a token revoked or expired meanwhile, a creator who left leaves no scope', async () => {
      rows[0]!.expiresAt = NOW;
      await expect(authenticator.reread(scope, was, 'share')).rejects.toMatchObject({ code: 'token_expired' });
      rows[0]!.expiresAt = null;
      rows[0]!.createdBy = null;
      expect(await authenticator.reread(scope, was, 'share')).toMatchObject({ scopes: [], envScope: [] });
      rows = [];
      await expect(authenticator.reread(scope, was, 'share')).rejects.toMatchObject({ code: 'token_invalid' });
    });

    it('archived environments leave the scope also in the transaction of the request', async () => {
      rows[0]!.scopeKind = 'list';
      rows[0]!.envScope = [DEV, PROD];
      archived = [DEV];
      for (const lock of ['share', 'none'] as const) expect(await authenticator.reread(scope, was, lock)).toMatchObject({ envScope: [PROD] });
    });

    it('refuses a principal that is not a token', async () => {
      await expect(authenticator.reread(scope, { kind: 'agent', agentId: TOKEN_ID, orgId: ORG }, 'none')).rejects.toMatchObject({ code: 'forbidden' });
    });
  });
});
