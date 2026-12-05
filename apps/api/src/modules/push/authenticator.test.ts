// The action-token authenticator against an in-memory ack_tokens table that behaves like the real statements (lookup by hash, one
// conditional UPDATE). The database version of the same cases is push.integration.ts.
import { createHash } from 'node:crypto';
import { issueToken } from '@dozor/crypto/tokens';
import { describe, expect, it } from 'vitest';
import type { ApiDatabase, AuthRequest } from '../../app/index.ts';
import { ActionTokenAuthenticator, actionTokenOf } from './authenticator.ts';

const ORG = '0190a5b2-0000-7000-8000-00000000000a';
const USER = '0190a5b2-0000-7000-8000-00000000000b';
const INCIDENT = '0190a5b2-0000-7000-8000-00000000000d';
const OTHER = '0190a5b2-0000-7000-8000-00000000000e';
const NOW = new Date(Date.UTC(2026, 11, 5, 3, 0));

interface TokenRow {
  org_id: string;
  id: string;
  incident_id: string;
  user_id: string;
  token_hash: Buffer;
  expires_at: Date;
  used_at: Date | null;
}

/** `databaseNow`: the clock of the fake database, the only clock the authenticator judges the expiry by. */
function world(expiresAt = new Date(NOW.getTime() + 30 * 60_000), databaseNow = NOW) {
  const issued = issueToken('ack');
  const table: TokenRow[] = [{ org_id: ORG, id: 't1', incident_id: INCIDENT, user_id: USER, token_hash: issued.hash, expires_at: expiresAt, used_at: null }];
  const scopes: string[] = [];
  const database = {
    lookup: (_kind: string, hash: Uint8Array, fn: (scope: { query: (sql: string, values: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) => {
      scopes.push('lookup');
      return fn({
        query: (sql, values) => {
          expect(sql).toContain('now() AS database_now');
          return Promise.resolve(
            table.filter((row) => row.token_hash.equals(Buffer.from(hash)) && row.token_hash.equals(values[0] as Buffer)).map((row) => ({ ...row, database_now: databaseNow })),
          );
        },
      });
    },
    tenant: (orgId: string, fn: (scope: { query: (sql: string, values: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) => {
      scopes.push(`tenant:${orgId}`);
      return fn({
        query: (sql, values) => {
          expect(sql).toBe('UPDATE ack_tokens SET used_at = now() WHERE org_id = $1 AND id = $2 AND used_at IS NULL AND expires_at > now() RETURNING id');
          const [org, id] = values as [string, string];
          const now = databaseNow;
          const hit = table.filter((row) => row.org_id === org && row.id === id && row.used_at === null && row.expires_at > now);
          for (const row of hit) row.used_at = now;
          return Promise.resolve(hit.map((row) => ({ id: row.id })));
        },
      });
    },
  } as unknown as ApiDatabase;
  const authenticator = new ActionTokenAuthenticator(database);
  const request = (token: string | undefined, id: string | null = INCIDENT): AuthRequest => ({
    method: 'POST',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    params: id === null ? {} : { id },
    cookie: () => undefined,
  });
  return { token: issued.token.expose(), table, scopes, authenticator, request };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: string }).code);
  }
  return 'no error';
}

describe('ActionTokenAuthenticator', () => {
  it('a valid token acts as its member in its company, once, and is marked used', async () => {
    const w = world();
    expect(await w.authenticator.authenticate(w.request(w.token))).toEqual({ kind: 'action_token', orgId: ORG, userId: USER });
    expect(w.table[0]?.used_at).toEqual(NOW);
    expect(w.scopes).toEqual(['lookup', `tenant:${ORG}`]);
  });

  it('a replayed token is refused', async () => {
    const w = world();
    await w.authenticator.authenticate(w.request(w.token));
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token)))).toBe('token_invalid');
  });

  it('two requests at once with the same token: exactly one gets through', async () => {
    const w = world();
    const results = await Promise.allSettled([w.authenticator.authenticate(w.request(w.token)), w.authenticator.authenticate(w.request(w.token))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('a token of another incident is refused and NOT used up: it still works for its own incident', async () => {
    const w = world();
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token, OTHER)))).toBe('token_invalid');
    expect(w.table[0]?.used_at).toBeNull();
    expect(w.scopes).toEqual(['lookup']);
    expect(await w.authenticator.authenticate(w.request(w.token, INCIDENT.toUpperCase()))).toMatchObject({ userId: USER });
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

  it('a malformed or unknown dz_ack_ token, or a route without an incident id, is token_invalid', async () => {
    const w = world();
    expect(await codeOf(w.authenticator.authenticate(w.request(`${w.token.slice(0, -1)}x`)))).toBe('token_invalid');
    expect(await codeOf(w.authenticator.authenticate(w.request(issueToken('ack').token.expose())))).toBe('token_invalid');
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token, null)))).toBe('token_invalid');
    expect(await codeOf(w.authenticator.authenticate(w.request(w.token, 'not-a-uuid')))).toBe('token_invalid');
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
