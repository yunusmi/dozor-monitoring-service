// The action-token authenticator and useActionToken against an in-memory ack_tokens table that behaves like the real statements (lookup
// by hash, one conditional UPDATE). The database version of the same cases is push.integration.ts and incidents.integration.ts.
import { createHash } from 'node:crypto';
import { issueToken } from '@dozor/crypto/tokens';
import { describe, expect, it } from 'vitest';
import { endpoints as ALL_ENDPOINTS } from '../../../../../packages/contracts/src/all-endpoints.ts';
import type { ApiDatabase, AuthRequest } from '../../app/index.ts';
import { type ActionTokenPrincipal, ActionTokenAuthenticator, actionTokenOf, useActionToken } from './authenticator.ts';

const ORG = '0190a5b2-0000-7000-8000-00000000000a';
const USER = '0190a5b2-0000-7000-8000-00000000000b';
const TOKEN_ID = '0190a5b2-0000-7000-8000-00000000000c';
const INCIDENT = '0190a5b2-0000-7000-8000-00000000000d';
const OTHER = '0190a5b2-0000-7000-8000-00000000000e';
const NOW = new Date(Date.UTC(2026, 11, 5, 3, 0));
const USE_SQL = `UPDATE ack_tokens SET used_at = now()
      WHERE org_id = $1 AND id = $2 AND incident_id = $3 AND user_id = $4 AND $5::text = ANY(actions) AND used_at IS NULL AND expires_at > now()
      RETURNING id`;

interface TokenRow {
  org_id: string;
  id: string;
  incident_id: string;
  user_id: string;
  token_hash: Buffer;
  expires_at: Date;
  used_at: Date | null;
  actions: string[];
}

type Query = (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;

/** `databaseNow`: the clock of the fake database, the only clock the authenticator judges the expiry by. */
function world(expiresAt = new Date(NOW.getTime() + 30 * 60_000), databaseNow = NOW, row: Partial<TokenRow> = {}) {
  const issued = issueToken('ack');
  const table: TokenRow[] = [{ org_id: ORG, id: TOKEN_ID, incident_id: INCIDENT, user_id: USER, token_hash: issued.hash, expires_at: expiresAt, used_at: null, actions: ['ACK', 'ESCALATE', 'SNOOZE'], ...row }];
  const scopes: string[] = [];
  const database = {
    lookup: (_kind: string, hash: Uint8Array, fn: (scope: { query: Query }) => Promise<unknown>) => {
      scopes.push('lookup');
      return fn({
        query: (sql, values = []) => {
          expect(sql).toContain('now() AS database_now');
          return Promise.resolve(
            table.filter((r) => r.token_hash.equals(Buffer.from(hash)) && r.token_hash.equals(values[0] as Buffer)).map((r) => ({ ...r, database_now: databaseNow })),
          );
        },
      });
    },
    tenant: () => {
      scopes.push('tenant');
      throw new Error('the authenticator writes nothing');
    },
  } as unknown as ApiDatabase;
  /** The query of the request transaction: the conditional UPDATE of useActionToken. */
  const query: Query = (sql, values = []) => {
    expect(sql).toBe(USE_SQL);
    const [org, id, incident, user, action] = values as [string, string, string, string, string];
    const hit = table.filter((r) => r.org_id === org && r.id === id && r.incident_id === incident && r.user_id === user && r.actions.includes(action) && r.used_at === null && r.expires_at > databaseNow);
    for (const r of hit) r.used_at = databaseNow;
    return Promise.resolve(hit.map((r) => ({ id: r.id })));
  };
  const authenticator = new ActionTokenAuthenticator(database);
  const request = (token: string | undefined, params: Record<string, string> = { id: INCIDENT }): AuthRequest => ({
    method: 'POST',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    params,
    cookie: () => undefined,
  });
  return { token: issued.token.expose(), table, scopes, authenticator, request, query };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: string }).code);
  }
  return 'no error';
}

async function principalOf(w: ReturnType<typeof world>, params?: Record<string, string>): Promise<ActionTokenPrincipal> {
  const principal = await w.authenticator.authenticate(w.request(w.token, params));
  if (principal?.kind !== 'action_token') throw new Error('not an action token principal');
  return principal;
}

describe('ActionTokenAuthenticator', () => {
  it('a valid token: its member, its company, its incident and its row; nothing is written by the authenticator', async () => {
    const w = world();
    expect(await w.authenticator.authenticate(w.request(w.token))).toEqual({ kind: 'action_token', orgId: ORG, userId: USER, incidentId: INCIDENT, tokenId: TOKEN_ID, source: 'push' });
    expect(w.table[0]?.used_at).toBeNull();
    expect(w.scopes).toEqual(['lookup']);
  });

  it('the incident comes from the token, never from the path: another id, no id or a malformed one changes nothing (the route decides)', async () => {
    const w = world();
    for (const params of [{ id: OTHER }, {}, { id: 'not-a-uuid' }, { incident: OTHER }]) {
      expect(await principalOf(w, params)).toMatchObject({ incidentId: INCIDENT, tokenId: TOKEN_ID, source: 'push' });
    }
    expect(w.table[0]?.used_at).toBeNull();
  });

  it('ids of the row are given in lower case', async () => {
    const w = world(undefined, undefined, { incident_id: INCIDENT.toUpperCase(), user_id: USER.toUpperCase(), id: TOKEN_ID.toUpperCase(), org_id: ORG.toUpperCase() });
    expect(await principalOf(w)).toEqual({ kind: 'action_token', orgId: ORG, userId: USER, incidentId: INCIDENT, tokenId: TOKEN_ID, source: 'push' });
  });

  it('a row that is not what the worker writes is token_invalid (fails closed)', async () => {
    for (const row of [{ incident_id: 'x' }, { user_id: '' }, { org_id: 'nope' }, { id: 't1' }] as Partial<TokenRow>[]) {
      const w = world(undefined, undefined, row);
      expect(await codeOf(w.authenticator.authenticate(w.request(w.token)))).toBe('token_invalid');
    }
  });

  it('a used token is refused', async () => {
    const w = world(undefined, undefined, { used_at: NOW });
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token)))).toBe('token_invalid');
  });

  it('an expired token is token_expired and not used', async () => {
    const w = world(new Date(NOW.getTime() - 1));
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token)))).toBe('token_expired');
    expect(w.table[0]?.used_at).toBeNull();
    const exact = world(NOW);
    expect(await codeOf(exact.authenticator.authenticate(exact.request(exact.token)))).toBe('token_expired');
  });

  it('the expiry is judged on the database clock only (no API clock is involved)', async () => {
    const later = world(new Date(NOW.getTime() + 60_000), new Date(NOW.getTime() + 2 * 60_000));
    expect(await codeOf(later.authenticator.authenticate(later.request(later.token)))).toBe('token_expired');
    const earlier = world(new Date(NOW.getTime() - 60_000), new Date(NOW.getTime() - 2 * 60_000));
    expect(await earlier.authenticator.authenticate(earlier.request(earlier.token))).toMatchObject({ userId: USER });
  });

  it('a malformed or unknown dz_ack_ token is token_invalid', async () => {
    const w = world();
    // The last character replaced by one that always differs (a random token may already end in 'x').
    const altered = `${w.token.slice(0, -1)}${w.token.endsWith('x') ? 'y' : 'x'}`;
    expect(altered).not.toBe(w.token);
    expect(await codeOf(w.authenticator.authenticate(w.request(altered)))).toBe('token_invalid');
    expect(await codeOf(w.authenticator.authenticate(w.request(issueToken('ack').token.expose())))).toBe('token_invalid');
    expect(w.table[0]?.used_at).toBeNull();
  });

  it('another credential is not ours: null, so the other ways of the descriptor decide', async () => {
    const w = world();
    expect(await w.authenticator.authenticate(w.request(undefined))).toBeNull();
    expect(await w.authenticator.authenticate(w.request(issueToken('access').token.expose()))).toBeNull();
    expect(await w.authenticator.authenticate(w.request(issueToken('ci').token.expose()))).toBeNull();
    expect(w.scopes).toEqual([]);
  });

  it('the stored hash is the SHA-256 of the token (the worker stores nothing else)', () => {
    const w = world();
    expect(w.table[0]?.token_hash.equals(createHash('sha256').update(w.token).digest())).toBe(true);
  });
});

describe('useActionToken', () => {
  it('uses the token once: a second use (a replay, or the request that waited for the row) is token_invalid', async () => {
    const w = world();
    const principal = await principalOf(w);
    await useActionToken(w.query, ORG, principal, 'ACK');
    expect(w.table[0]?.used_at).toEqual(NOW);
    expect(await codeOf(useActionToken(w.query, ORG, principal, 'ACK'))).toBe('token_invalid');
    // And the authenticator refuses it from now on.
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token)))).toBe('token_invalid');
  });

  it('two requests at once with the same token: exactly one uses it', async () => {
    const w = world();
    const [p1, p2] = [await principalOf(w), await principalOf(w)];
    const results = await Promise.allSettled([useActionToken(w.query, ORG, p1, 'ACK'), useActionToken(w.query, ORG, p2, 'ACK')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('expired between the authentication and the use: token_invalid, nothing written', async () => {
    const w = world(new Date(NOW.getTime() + 60_000));
    const principal = await principalOf(w);
    const row = w.table[0];
    if (row === undefined) throw new Error('a row');
    row.expires_at = new Date(NOW.getTime() - 1);
    expect(await codeOf(useActionToken(w.query, ORG, principal, 'ACK'))).toBe('token_invalid');
    expect(row.used_at).toBeNull();
  });

  it('bound to the row, the incident and the member of the token: a principal changed on the way uses nothing', async () => {
    const w = world();
    const principal = await principalOf(w);
    for (const changed of [{ ...principal, incidentId: OTHER }, { ...principal, userId: OTHER }, { ...principal, tokenId: OTHER }]) {
      expect(await codeOf(useActionToken(w.query, ORG, changed, 'ACK'))).toBe('token_invalid');
    }
    expect(w.table[0]?.used_at).toBeNull();
  });

  it('only for an action the token was made for: another action is token_invalid and leaves it good for its own', async () => {
    const w = world(undefined, undefined, { actions: ['ACK'] });
    const principal = await principalOf(w);
    for (const action of ['ESCALATE', 'SNOOZE'] as const) expect(await codeOf(useActionToken(w.query, ORG, principal, action))).toBe('token_invalid');
    expect(w.table[0]?.used_at).toBeNull();
    await useActionToken(w.query, ORG, principal, 'ACK');
    expect(w.table[0]?.used_at).toEqual(NOW);
    const none = world(undefined, undefined, { actions: [] });
    expect(await codeOf(useActionToken(none.query, ORG, await principalOf(none), 'ACK'))).toBe('token_invalid');
  });

  it('an action that is not a push action is a defect, never sent to the database', async () => {
    const w = world();
    const principal = await principalOf(w);
    const bad: unknown = 'ack';
    await expect(useActionToken(w.query, ORG, principal, bad as 'ACK')).rejects.toThrow('unknown push action');
    expect(w.table[0]?.used_at).toBeNull();
  });

  it('only in the scope of its own company', async () => {
    const w = world();
    const principal = await principalOf(w);
    await expect(useActionToken(w.query, OTHER, principal, 'ACK')).rejects.toThrow('own company');
    expect(w.table[0]?.used_at).toBeNull();
  });
});

describe('routes that take an action token', () => {
  it('are exactly ack, escalate and snooze of one incident (each binds the token to its incident and uses it up in its transaction)', () => {
    const taking = ALL_ENDPOINTS.filter((endpoint) => endpoint.auth.some((method) => method.kind === 'action_token'));
    expect(taking.map((endpoint) => endpoint.id).sort()).toEqual(['incidents.ack', 'incidents.escalate', 'incidents.snooze']);
    for (const endpoint of taking) expect(endpoint.path).toMatch(/^\/api\/v1\/incidents\/\{id\}\/[a-z]+$/);
  });
});

describe('actionTokenOf', () => {
  it('reads only a dz_ack_ bearer', () => {
    expect(actionTokenOf('Bearer dz_ack_abc')).toBe('dz_ack_abc');
    expect(actionTokenOf('bearer  dz_ack_abc ')).toBe('dz_ack_abc');
    expect(actionTokenOf('Bearer dz_at_abc')).toBeNull();
    expect(actionTokenOf('Basic dz_ack_abc')).toBeNull();
    expect(actionTokenOf(['Bearer dz_ack_abc'])).toBeNull();
    expect(actionTokenOf(`Bearer dz_ack_${'a'.repeat(400)}`)).toBeNull();
  });
});
