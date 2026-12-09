import { describe, expect, it } from 'vitest';
import { ApiError, type Member, type Principal } from '../../app/index.ts';
import type { TokenAccess } from '../tokens/access.ts';
import { DEPLOYED_BY_MAX, decideDeploy, type DeployCaller, deployCaller, refusal, stampedBy } from './access.ts';

const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const DEV = '0190a5b0-0000-7000-8000-0000000000e3';
const COMPANY = [PROD, STAGE, DEV];
const USER = '0190a5b0-0000-7000-8000-000000000001';

const user: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
const member = (role: Member['role'], envScope: readonly string[] | null = null): Member => ({ userId: USER, role, envScope });
const TOKEN = '0190a5b0-0000-7000-8000-00000000a0a0';
const token = (scopes: readonly ('deploys:write' | 'checks:write')[], envScope: readonly string[] | null = null): Principal => ({
  kind: 'token',
  tokenId: TOKEN,
  orgId: '0190a5b0-0000-7000-8000-0000000000aa',
  scopes,
  envScope,
});
/** The token as read again in the transaction: issued with `scopes`/`envScope`, its creator with `creator`. */
const access = (scopes: string[], envScope: string[] | null, creator: TokenAccess['creator'] = { role: 'admin', envScope: null }): TokenAccess => ({
  tokenId: TOKEN,
  token: { scopes, envScope, expiresAt: null },
  creator,
  expiresAt: null,
  lastUsedAt: null,
});
const asMember = (role: string, envScope: readonly string[] | null): DeployCaller => ({ kind: 'member', userId: USER, subject: { role, envScope } });
const NOW = Date.parse('2026-12-04T12:00:00Z');

describe('deployCaller', () => {
  it('a person acts with the role and scope of the membership', () => {
    expect(deployCaller(user, member('engineer', [STAGE]), null)).toEqual({ kind: 'member', userId: USER, subject: { role: 'engineer', envScope: [STAGE] } });
  });

  it('a token stands for an engineer within its CURRENT rights, read again in the transaction', () => {
    expect(deployCaller(token(['deploys:write'], [PROD]), null, access(['deploys:write'], [PROD]))).toMatchObject({ kind: 'token', subject: { role: 'engineer', envScope: [PROD] } });
    // The creator was limited to staging since: the token is too.
    expect(deployCaller(token(['deploys:write']), null, access(['deploys:write'], null, { role: 'engineer', envScope: [STAGE] }))).toMatchObject({ subject: { envScope: [STAGE] } });
  });

  it('a token whose creator became a viewer, or left, has lost deploys:write', () => {
    expect(() => deployCaller(token(['deploys:write']), null, access(['deploys:write'], null, { role: 'viewer', envScope: null }))).toThrow(expect.objectContaining({ code: 'insufficient_scope' }) as Error);
    expect(() => deployCaller(token(['deploys:write']), null, access(['deploys:write'], null, null))).toThrow(expect.objectContaining({ code: 'insufficient_scope' }) as Error);
  });

  it('a token without deploys:write, a user without membership, anything else: refused', () => {
    expect(() => deployCaller(token(['checks:write']), null, access(['checks:write'], null))).toThrow(expect.objectContaining({ code: 'insufficient_scope' }) as Error);
    expect(() => deployCaller(token(['deploys:write']), null, null)).toThrow(ApiError);
    expect(() => deployCaller(token(['deploys:write']), null, { ...access(['deploys:write'], null), tokenId: USER })).toThrow(ApiError);
    expect(() => deployCaller(user, null, null)).toThrow(ApiError);
    expect(() => deployCaller(user, { ...member('owner'), userId: '0190a5b0-0000-7000-8000-000000000099' }, null)).toThrow(ApiError);
    expect(() => deployCaller({ kind: 'anonymous' }, null, null)).toThrow(ApiError);
    expect(() => deployCaller({ kind: 'agent', agentId: USER, orgId: USER }, null, null)).toThrow(ApiError);
  });
});

describe('decideDeploy', () => {
  const target = (envId: string, serviceEnvIds: readonly string[]) => ({ envId, serviceEnvIds, companyEnvIds: COMPANY });

  it('an unlimited engineer deploys a service in one of its environments', () => {
    expect(decideDeploy(asMember('engineer', null), target(PROD, [PROD, STAGE]), NOW)).toBe('allowed');
  });

  it('a viewer may not (role from core)', () => {
    expect(decideDeploy(asMember('viewer', null), target(PROD, [PROD]), NOW)).toBe('denied');
  });

  it('a service in no environment of a limited member is not visible to them', () => {
    expect(decideDeploy(asMember('engineer', [STAGE]), target(PROD, [PROD]), NOW)).toBe('service_not_visible');
  });

  it('a limited member sees the service but deploys only in their environments', () => {
    expect(decideDeploy(asMember('engineer', [STAGE]), target(PROD, [PROD, STAGE]), NOW)).toBe('env_out_of_scope');
    expect(decideDeploy(asMember('engineer', [STAGE]), target(STAGE, [PROD, STAGE]), NOW)).toBe('allowed');
  });

  it('a deploy into an environment the service is not in is refused', () => {
    expect(decideDeploy(asMember('admin', null), target(DEV, [PROD]), NOW)).toBe('service_not_in_env');
    expect(decideDeploy(asMember('engineer', [DEV, PROD]), target(DEV, [PROD]), NOW)).toBe('service_not_in_env');
  });

  it('an environment of another company is answered like a missing one (T-238), never allowed', () => {
    const foreign = '0190a5b0-0000-7000-8000-0000000000f9';
    expect(decideDeploy(asMember('owner', null), { envId: foreign, serviceEnvIds: [foreign], companyEnvIds: COMPANY }, NOW)).toBe('env_not_found');
    expect(decideDeploy(asMember('owner', null), { envId: foreign, serviceEnvIds: [foreign, PROD], companyEnvIds: COMPANY }, NOW)).toBe('env_not_found');
  });

  describe('archived environments (Q-65, T-238): companyEnvIds are the live ones', () => {
    // PROD is archived: the module reads the live environments only, so it is not in companyEnvIds, yet still a row of the service.
    const live = [STAGE, DEV];
    const archivedTarget = (envId: string, serviceEnvIds: readonly string[]) => ({ envId, serviceEnvIds, companyEnvIds: live });

    it('a deploy into an archived environment is answered like a missing one, to a caller of every environment too', () => {
      expect(decideDeploy(asMember('owner', null), archivedTarget(PROD, [PROD, STAGE]), NOW)).toBe('env_not_found');
      expect(decideDeploy(asMember('engineer', null), archivedTarget(PROD, [PROD, STAGE]), NOW)).toBe('env_not_found');
      expect(refusal('env_not_found')).toMatchObject({ code: 'not_found', field: 'body.env', status: 404 });
    });

    it('a limited caller whose scope names the archived environment learns nothing about it', () => {
      expect(decideDeploy(asMember('engineer', [PROD, STAGE]), archivedTarget(PROD, [PROD, STAGE]), NOW)).toBe('env_out_of_scope');
      const caller = deployCaller(token(['deploys:write']), null, access(['deploys:write'], [PROD, STAGE]));
      expect(decideDeploy(caller, archivedTarget(PROD, [PROD, STAGE]), NOW)).toBe('env_out_of_scope');
    });

    it('a member limited to the archived environment only does not see the service at all', () => {
      expect(decideDeploy(asMember('engineer', [PROD]), archivedTarget(PROD, [PROD, STAGE]), NOW)).toBe('service_not_visible');
      expect(decideDeploy(asMember('engineer', [PROD]), archivedTarget(STAGE, [PROD, STAGE]), NOW)).toBe('service_not_visible');
    });

    it('an archived environment of the service neither blocks a deploy into a live one nor counts as a place of the service', () => {
      // Without the filter core would see an environment outside the company in the service and deny.
      expect(decideDeploy(asMember('engineer', null), archivedTarget(STAGE, [PROD, STAGE]), NOW)).toBe('allowed');
      expect(decideDeploy(asMember('engineer', [STAGE]), archivedTarget(STAGE, [PROD, STAGE]), NOW)).toBe('allowed');
      const caller = deployCaller(token(['deploys:write']), null, access(['deploys:write'], [STAGE]));
      expect(decideDeploy(caller, archivedTarget(STAGE, [PROD, STAGE]), NOW)).toBe('allowed');
      // A service only in the archived environment is in no live one: nothing to deploy to.
      expect(decideDeploy(asMember('admin', null), archivedTarget(STAGE, [PROD]), NOW)).toBe('service_not_in_env');
    });
  });

  it('a token is decided by tokenCanChange of core (deploys.mark, create-only)', () => {
    const caller = deployCaller(token(['deploys:write']), null, access(['deploys:write'], [STAGE]));
    expect(decideDeploy(caller, target(STAGE, [PROD, STAGE]), NOW)).toBe('allowed');
    expect(decideDeploy(caller, target(PROD, [PROD, STAGE]), NOW)).toBe('env_out_of_scope');
    const expired = deployCaller(token(['deploys:write']), null, { ...access(['deploys:write'], null), token: { scopes: ['deploys:write'], envScope: null, expiresAt: NOW - 1 } });
    expect(decideDeploy(expired, target(PROD, [PROD]), NOW)).toBe('denied');
  });

  it('a corrupt record (limited owner, unknown role, empty scope) gets nothing', () => {
    expect(decideDeploy(asMember('owner', [PROD]), target(PROD, [PROD]), NOW)).not.toBe('allowed');
    expect(decideDeploy(asMember('root', null), target(PROD, [PROD]), NOW)).not.toBe('allowed');
    expect(decideDeploy(asMember('engineer', []), target(PROD, [PROD]), NOW)).not.toBe('allowed');
  });
});

describe('refusal', () => {
  it('maps every decision to a code and a field, never a value', () => {
    expect(refusal('service_not_visible')).toMatchObject({ code: 'not_found', field: 'body.service', status: 404 });
    expect(refusal('env_out_of_scope')).toMatchObject({ code: 'env_scope_denied', field: 'body.env', status: 403 });
    expect(refusal('service_not_in_env')).toMatchObject({ code: 'validation_failed', field: 'body.env', status: 400 });
    expect(refusal('denied')).toMatchObject({ code: 'forbidden', status: 403 });
  });
});

describe('stampedBy', () => {
  it('the display name, else the address', () => {
    expect(stampedBy({ name: '  Аня К. ', email: 'anya@example.invalid' })).toBe('Аня К.');
    expect(stampedBy({ name: null, email: 'anya@example.invalid' })).toBe('anya@example.invalid');
    expect(stampedBy({ name: '   ', email: 'anya@example.invalid' })).toBe('anya@example.invalid');
  });

  it('never longer than the column, cut by code points', () => {
    const long = '😀'.repeat(300);
    const stamped = stampedBy({ name: long, email: 'x@example.invalid' });
    expect([...stamped]).toHaveLength(DEPLOYED_BY_MAX);
    expect(encodeURIComponent(stamped)).toBeTypeOf('string'); // throws on a lone surrogate
  });
});
