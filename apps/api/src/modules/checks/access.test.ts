// What a caller sees of a check when an environment is archived (Q-65, T-238): companyEnvIds are the live environments of the company
// (services/store.ts companyEnvIds), and checkView takes the check through checkObject, so an archived environment shows nothing.
import { describe, expect, it } from 'vitest';
import type { Member, Principal, RequestContext } from '../../app/index.ts';
import type { TokenAccess } from '../tokens/access.ts';
import { callerScope, checkObject, checkView } from './access.ts';

const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const DEV = '0190a5b0-0000-7000-8000-0000000000e3';
const USER = '0190a5b0-0000-7000-8000-000000000001';
/** PROD is archived: only the live ones are read. */
const LIVE = [STAGE, DEV];

const user: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
const asMember = (role: Member['role'], envScope: readonly string[] | null): RequestContext =>
  ({ member: { userId: USER, role, envScope }, principal: user }) as unknown as RequestContext;
const NOW = new Date('2026-12-24T12:00:00.000Z');
const asToken = (envScope: readonly string[] | null): RequestContext =>
  ({ member: null, principal: { kind: 'token', tokenId: USER, orgId: USER, scopes: ['checks:write'], envScope }, now: NOW }) as unknown as RequestContext;
/** The token row and its creator as tokenAccessOf reads them (T-481): an unlimited admin made it. */
const accessOf = (envScope: readonly string[] | null): TokenAccess => ({
  tokenId: USER,
  token: { scopes: ['checks:write'], envScope, expiresAt: null },
  creator: { role: 'admin', envScope: null },
  expiresAt: null,
  lastUsedAt: null,
});

describe('checkObject', () => {
  it('leaves archived environments out of both lists and never widens an own list', () => {
    expect(checkObject([PROD, STAGE], [PROD, STAGE, DEV], LIVE)).toEqual({ kind: 'check', envIds: [STAGE], serviceEnvIds: [STAGE, DEV] });
    // An own list of the archived environment only stays a list (empty), never "those of the service".
    expect(checkObject([PROD], [PROD, STAGE], LIVE)).toEqual({ kind: 'check', envIds: [], serviceEnvIds: [STAGE] });
    expect(checkObject(null, [PROD], LIVE)).toEqual({ kind: 'check', envIds: null, serviceEnvIds: [] });
  });
});

describe('checkView with an archived environment', () => {
  it('a member limited to the archived environment does not see the check', () => {
    expect(checkView(asMember('viewer', [PROD]), null, [PROD, STAGE], LIVE)).toEqual({ visible: false, envIds: [] });
    expect(checkView(asMember('engineer', [PROD]), [PROD], [PROD, STAGE], LIVE).visible).toBe(false);
  });

  it('a member of the archived and a live environment sees the live one only', () => {
    expect(checkView(asMember('viewer', [PROD, STAGE]), null, [PROD, STAGE], LIVE)).toEqual({ visible: true, envIds: [STAGE] });
    expect(checkView(asMember('viewer', [PROD, STAGE]), [PROD, STAGE], [PROD, STAGE], LIVE)).toEqual({ visible: true, envIds: [STAGE] });
  });

  it('a caller of every environment gets no data of the archived environment', () => {
    expect(checkView(asMember('owner', null), null, [PROD, STAGE], LIVE)).toEqual({ visible: true, envIds: [STAGE] });
    // A check only in the archived environment is still a check of the company (it comes back with a restore), with nothing to show.
    expect(checkView(asMember('admin', null), [PROD], [PROD, STAGE], LIVE)).toEqual({ visible: true, envIds: [] });
  });

  it('a token is judged by core tokenObjectView over its row and creator (T-481), archived environments granting nothing', () => {
    expect(checkView(asToken([PROD]), null, [PROD, STAGE], LIVE, accessOf([PROD])).visible).toBe(false);
    expect(checkView(asToken([PROD, STAGE]), null, [PROD, STAGE], LIVE, accessOf([PROD, STAGE]))).toEqual({ visible: true, envIds: [STAGE] });
    expect(checkView(asToken(null), null, [PROD, STAGE], LIVE, accessOf(null))).toEqual({ visible: true, envIds: [STAGE] });
  });

  it('uses the same narrowed scope for the response if the creator was limited after authentication', () => {
    const ctx = asToken(null);
    const access: TokenAccess = { ...accessOf(null), creator: { role: 'engineer', envScope: [DEV] } };
    expect(checkView(ctx, LIVE, LIVE, LIVE, access)).toEqual({ visible: true, envIds: [DEV] });
    expect(callerScope(ctx, access)).toEqual([DEV]);
  });

  it('a token whose row was not read sees nothing (no viewer stand-in any more)', () => {
    expect(checkView(asToken([PROD, STAGE]), null, [PROD, STAGE], LIVE)).toEqual({ visible: false, envIds: [] });
    expect(checkView(asToken(null), null, [PROD, STAGE], LIVE, null)).toEqual({ visible: false, envIds: [] });
  });

  it('nothing for a caller who is neither a member nor a token', () => {
    const anonymous = { member: null, principal: { kind: 'anonymous' } } as unknown as RequestContext;
    expect(checkView(anonymous, null, [STAGE], LIVE)).toEqual({ visible: false, envIds: [] });
  });
});
