import { describe, expect, it, vi } from 'vitest';
import { createHttpTeamSource, parseCreatedToken, parseInvite, parseInvites, parseMembers, parseTokens, type TeamSource } from './source';

const UUID = '5b1f6f3a-8d3e-4c63-9a52-0d3b6f1c2a11';
const TOKEN_ROW = { id: UUID, name: 'CI', scopes: ['deploys:write'], env_scope: null, expires_at: null, last_used_at: null, created_by: UUID, prefix: 'dz_ci_7f' };

interface Captured { method?: string; path: string; body?: unknown; idempotencyKey?: string; parse: (raw: unknown) => unknown }

function http() {
  const calls: Captured[] = [];
  const api = { request: vi.fn((options: Captured) => { calls.push(options); return Promise.resolve(undefined); }) };
  const source: TeamSource = createHttpTeamSource(api as never, 'org 1');
  return { source, calls };
}

describe('parseCreatedToken', () => {
  it('splits the value from the token record, so the record can be cached without it', () => {
    const issued = parseCreatedToken({ ...TOKEN_ROW, token: 'dz_ci_7f_SECRETVALUE' });
    expect(issued.value).toBe('dz_ci_7f_SECRETVALUE');
    expect(JSON.stringify(issued.token)).not.toContain('SECRETVALUE');
    expect(issued.token).toMatchObject({ id: UUID, prefix: 'dz_ci_7f' });
  });
  it('refuses an answer without the value', () => {
    expect(() => parseCreatedToken(TOKEN_ROW)).toThrow();
  });
});

describe('tolerant list parsing', () => {
  it('reads a plain array and {items}, and keeps an unknown role as a string', () => {
    const member = { user_id: UUID, email: 'a@b.cd', name: null, role: 'auditor', env_scope: null, teams: [] };
    expect(parseMembers([member])[0]?.role).toBe('auditor');
    expect(parseMembers({ items: [member] })).toHaveLength(1);
    expect(parseTokens([TOKEN_ROW])).toHaveLength(1);
  });
  it('rejects something that is not a list', () => {
    expect(() => parseMembers({ nope: 1 })).toThrow();
    expect(() => parseInvites('x')).toThrow();
  });
});

describe('invites with teams (T-249)', () => {
  const INVITE_ROW = { id: UUID, email: 'a@b.cd', role: 'viewer', env_scope: null, expires_at: '2026-12-22T10:00:00.000Z', accepted_at: null };
  it('reads the teams of an invite, and none when a server of before T-249 leaves them out', () => {
    expect(parseInvite({ ...INVITE_ROW, teams: ['Backend'] }).teams).toEqual(['Backend']);
    expect(parseInvite(INVITE_ROW).teams).toEqual([]);
    expect(parseInvites({ items: [INVITE_ROW, { ...INVITE_ROW, teams: ['ML'] }] }).map((i) => i.teams)).toEqual([[], ['ML']]);
  });
  it('still refuses teams that are not a list of text', () => {
    expect(() => parseInvite({ ...INVITE_ROW, teams: 'Backend' })).toThrow();
    expect(() => parseInvite({ ...INVITE_ROW, teams: null })).toThrow();
    expect(() => parseInvite({ ...INVITE_ROW, teams: [1] })).toThrow();
  });
  it('the answers of create and resend go through the same reading', async () => {
    const { source, calls } = http();
    await source.createInvite({ email: 'a@b.cd', role: 'viewer', envScope: null, teams: [] }, 'key-62345678');
    await source.resendInvite('i1', 'key-72345678');
    for (const call of calls) expect(call.parse(INVITE_ROW)).toMatchObject({ teams: [] });
  });
});

describe('the HTTP source', () => {
  it('builds company paths, escapes ids and sends the bodies of the contract', async () => {
    const { source, calls } = http();
    const ac = new AbortController();
    await source.listMembers(ac.signal);
    await source.updateMember('u/1', { role: 'viewer' });
    await source.updateMember('u1', { envScope: ['e1'] });
    await source.removeMember('u1');
    await source.createInvite({ email: 'a@b.cd', role: 'engineer', envScope: null, teams: [] }, 'key-12345678');
    await source.resendInvite('i1', 'key-22345678');
    await source.revokeInvite('i1');
    await source.createToken({ name: 'CI', scopes: ['deploys:write'], envScope: null, expiresAt: null }, 'key-32345678');
    await source.revokeToken('t1');
    const seen = calls.map((c) => `${c.method ?? 'GET'} ${c.path}`);
    expect(seen).toEqual([
      'GET /orgs/org%201/members',
      'PATCH /orgs/org%201/members/u%2F1',
      'PATCH /orgs/org%201/members/u1',
      'DELETE /orgs/org%201/members/u1',
      'POST /orgs/org%201/invites',
      'POST /orgs/org%201/invites/i1/resend',
      'DELETE /orgs/org%201/invites/i1',
      'POST /orgs/org%201/api-tokens',
      'DELETE /orgs/org%201/api-tokens/t1',
    ]);
    expect(calls[1]?.body).toEqual({ role: 'viewer' });
    expect(calls[2]?.body).toEqual({ env_scope: ['e1'] });
    expect(calls[4]).toMatchObject({ idempotencyKey: 'key-12345678', body: { email: 'a@b.cd', role: 'engineer', env_scope: null } });
    expect(calls[7]).toMatchObject({ idempotencyKey: 'key-32345678', body: { name: 'CI', scopes: ['deploys:write'], env_scope: null, expires_at: null } });
    // only the POSTs carry a key
    expect(calls.filter((c) => c.idempotencyKey !== undefined)).toHaveLength(3);
  });

  it('T-249: sends the teams of an invite only when there are some (a server of before T-249 refuses an unknown field)', async () => {
    const { source, calls } = http();
    await source.createInvite({ email: 'a@b.cd', role: 'viewer', envScope: ['e1'], teams: ['Backend', 'ML'] }, 'key-42345678');
    await source.createInvite({ email: 'b@b.cd', role: 'viewer', envScope: null, teams: [] }, 'key-52345678');
    expect(calls[0]?.body).toEqual({ email: 'a@b.cd', role: 'viewer', env_scope: ['e1'], teams: ['Backend', 'ML'] });
    expect(calls[1]?.body).toEqual({ email: 'b@b.cd', role: 'viewer', env_scope: null });
    expect(calls[1]?.body).not.toHaveProperty('teams');
  });

  it('reads the token answer through parseCreatedToken', async () => {
    const { source, calls } = http();
    await source.createToken({ name: 'CI', scopes: ['deploys:write'], envScope: null, expiresAt: null }, 'key-32345678');
    const issued = calls[0]?.parse({ ...TOKEN_ROW, token: 'V' }) as { value: string };
    expect(issued.value).toBe('V');
  });
});
