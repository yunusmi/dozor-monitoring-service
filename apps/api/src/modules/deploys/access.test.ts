import { describe, expect, it } from 'vitest';
import { ApiError, type Member, type Principal } from '../../app/index.ts';
import { DEPLOYED_BY_MAX, decideDeploy, deployCaller, refusal, stampedBy } from './access.ts';

const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const DEV = '0190a5b0-0000-7000-8000-0000000000e3';
const COMPANY = [PROD, STAGE, DEV];
const USER = '0190a5b0-0000-7000-8000-000000000001';

const user: Principal = { kind: 'user', userId: USER, via: 'session', sessionId: null, source: 'web' };
const member = (role: Member['role'], envScope: readonly string[] | null = null): Member => ({ userId: USER, role, envScope });
const token = (scopes: readonly ('deploys:write' | 'checks:write')[], envScope: readonly string[] | null = null): Principal => ({
  kind: 'token',
  tokenId: '0190a5b0-0000-7000-8000-00000000a0a0',
  orgId: '0190a5b0-0000-7000-8000-0000000000aa',
  scopes,
  envScope,
});

describe('deployCaller', () => {
  it('a person acts with the role and scope of the membership', () => {
    expect(deployCaller(user, member('engineer', [STAGE]))).toEqual({ kind: 'member', userId: USER, subject: { role: 'engineer', envScope: [STAGE] } });
  });

  it('a token stands for an engineer within its own environments', () => {
    expect(deployCaller(token(['deploys:write'], [PROD]), null)).toMatchObject({ kind: 'token', subject: { role: 'engineer', envScope: [PROD] } });
  });

  it('a token without deploys:write, a user without membership, anything else: refused', () => {
    expect(() => deployCaller(token(['checks:write']), null)).toThrow(expect.objectContaining({ code: 'insufficient_scope' }) as Error);
    expect(() => deployCaller(user, null)).toThrow(ApiError);
    expect(() => deployCaller(user, { ...member('owner'), userId: '0190a5b0-0000-7000-8000-000000000099' })).toThrow(ApiError);
    expect(() => deployCaller({ kind: 'anonymous' }, null)).toThrow(ApiError);
    expect(() => deployCaller({ kind: 'agent', agentId: USER, orgId: USER }, null)).toThrow(ApiError);
  });
});

describe('decideDeploy', () => {
  const target = (envId: string, serviceEnvIds: readonly string[]) => ({ envId, serviceEnvIds, companyEnvIds: COMPANY });

  it('an unlimited engineer deploys a service in one of its environments', () => {
    expect(decideDeploy({ role: 'engineer', envScope: null }, target(PROD, [PROD, STAGE]))).toBe('allowed');
  });

  it('a viewer may not (role from core)', () => {
    expect(decideDeploy({ role: 'viewer', envScope: null }, target(PROD, [PROD]))).toBe('denied');
  });

  it('a service in no environment of a limited member is not visible to them', () => {
    expect(decideDeploy({ role: 'engineer', envScope: [STAGE] }, target(PROD, [PROD]))).toBe('service_not_visible');
  });

  it('a limited member sees the service but deploys only in their environments', () => {
    expect(decideDeploy({ role: 'engineer', envScope: [STAGE] }, target(PROD, [PROD, STAGE]))).toBe('env_out_of_scope');
    expect(decideDeploy({ role: 'engineer', envScope: [STAGE] }, target(STAGE, [PROD, STAGE]))).toBe('allowed');
  });

  it('a deploy into an environment the service is not in is refused', () => {
    expect(decideDeploy({ role: 'admin', envScope: null }, target(DEV, [PROD]))).toBe('service_not_in_env');
    expect(decideDeploy({ role: 'engineer', envScope: [DEV, PROD] }, target(DEV, [PROD]))).toBe('service_not_in_env');
  });

  it('an environment of another company is denied by core', () => {
    const foreign = '0190a5b0-0000-7000-8000-0000000000f9';
    expect(decideDeploy({ role: 'owner', envScope: null }, { envId: foreign, serviceEnvIds: [foreign], companyEnvIds: COMPANY })).toBe('denied');
  });

  it('a corrupt record (limited owner, unknown role, empty scope) gets nothing', () => {
    expect(decideDeploy({ role: 'owner', envScope: [PROD] }, target(PROD, [PROD]))).not.toBe('allowed');
    expect(decideDeploy({ role: 'root', envScope: null }, target(PROD, [PROD]))).not.toBe('allowed');
    expect(decideDeploy({ role: 'engineer', envScope: [] }, target(PROD, [PROD]))).not.toBe('allowed');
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
