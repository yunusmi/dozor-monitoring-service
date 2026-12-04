import { ACTIONS, can } from '@dozor/core/config';
import { defineEndpoint, type Endpoint, NONE, USER } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
// Test support of the contracts package: every REST endpoint in one list (production code has no shared registry).
import { endpoints as allEndpoints } from '../../../../packages/contracts/src/all-endpoints.ts';
import { bodyKeys, checkFieldRoles, checkMember, checkRouteAccess, enforceFieldRoles, roleOfAction } from './access.ts';
import { ApiError } from './errors.ts';

const body = z.strictObject({ name: z.string(), custom_domain: z.string().nullable().optional() });
const make = (over: Partial<Parameters<typeof defineEndpoint>[0]> = {}): Endpoint =>
  defineEndpoint({ ...NONE, id: 'x.update', method: 'PATCH', path: '/api/v1/x', auth: USER, body, response: z.object({}), summary: 'x', minRole: 'engineer', ...over } as Parameters<typeof defineEndpoint>[0]);

describe('role derived from the action of core', () => {
  it('is the lowest role core allows, for every action', () => {
    for (const action of ACTIONS) {
      const role = roleOfAction(action);
      expect(role).not.toBeNull();
      if (role === null) continue;
      expect(can({ role, envScope: null }, action)).toBe(true);
    }
    expect(roleOfAction('services.manage')).toBe('engineer');
    expect(roleOfAction('org.delete')).toBe('owner');
    expect(roleOfAction('view')).toBe('viewer');
  });

  it('a route whose action gives another role than the descriptor fails at start', () => {
    expect(() => checkRouteAccess(make({ minRole: 'engineer' }), 'services.manage')).not.toThrow();
    expect(() => checkRouteAccess(make({ minRole: 'admin' }), 'services.manage')).toThrow(/gives role engineer, the descriptor says admin/);
    expect(() => checkRouteAccess(make({ minRole: 'engineer' }), null)).toThrow(/needs an action/);
    expect(() => checkRouteAccess(make({ minRole: 'engineer' }), 'no.such' as never)).toThrow(/unknown action/);
  });

  it('minRole user and endpoints without a role take no action (handled explicitly)', () => {
    expect(() => checkRouteAccess(make({ minRole: 'user' }), null)).not.toThrow();
    expect(() => checkRouteAccess(make({ minRole: 'user' }), 'view')).toThrow(/takes no action/);
    const open = defineEndpoint({ ...NONE, id: 'p.get', method: 'GET', path: '/p', auth: [{ kind: 'public' }], response: z.object({}), summary: 'p' });
    expect(open.minRole).toBeNull();
    expect(() => checkRouteAccess(open, null)).not.toThrow();
    expect(() => checkRouteAccess(open, 'view')).toThrow(/takes no action/);
  });
});

describe('fieldRoles at start', () => {
  it('every descriptor of the contracts has well-formed fieldRoles (test over all descriptors)', () => {
    expect(allEndpoints.length).toBeGreaterThan(100);
    for (const endpoint of allEndpoints) expect(() => checkFieldRoles(endpoint), endpoint.id).not.toThrow();
    expect(allEndpoints.filter((e) => Object.keys(e.fieldRoles).length > 0).map((e) => e.id)).toEqual(['statusPages.create', 'statusPages.update']);
  });

  it('an unknown field or role fails, so does a role not above the endpoint or user', () => {
    expect(() => checkFieldRoles(make({ fieldRoles: { custom_domain: 'admin' } }))).not.toThrow();
    expect(() => checkFieldRoles(make({ fieldRoles: { nope: 'admin' } }))).toThrow(/not a field of the body/);
    expect(() => checkFieldRoles(make({ fieldRoles: { custom_domain: 'king' as never } }))).toThrow(/unknown role/);
    expect(() => checkFieldRoles(make({ fieldRoles: { custom_domain: 'user' } }))).toThrow(/unknown role/);
    expect(() => checkFieldRoles(make({ fieldRoles: { custom_domain: 'engineer' } }))).toThrow(/not above/);
    expect(() => checkFieldRoles(make({ minRole: 'user', fieldRoles: { custom_domain: 'admin' } }))).toThrow(/company role/);
  });

  it('reads the keys of wrapped and union bodies', () => {
    expect(bodyKeys(body.optional())).toEqual(new Set(['name', 'custom_domain']));
    expect(bodyKeys(z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]))).toEqual(new Set(['a', 'b']));
    expect(bodyKeys(z.string())).toBeNull();
  });
});

describe('fieldRoles per request', () => {
  const endpoint = make({ fieldRoles: { custom_domain: 'admin' } });
  const refused = (fn: () => void): ApiError => {
    try {
      fn();
    } catch (error) {
      if (error instanceof ApiError) return error;
    }
    throw new Error('expected an ApiError');
  };

  it('an own key counts also with null; an absent key needs nothing', () => {
    expect(refused(() => enforceFieldRoles(endpoint, { name: 'a', custom_domain: null }, 'engineer'))).toMatchObject({ code: 'forbidden', field: 'body.custom_domain' });
    expect(() => enforceFieldRoles(endpoint, { name: 'a' }, 'engineer')).not.toThrow();
    expect(() => enforceFieldRoles(endpoint, { name: 'a', custom_domain: null }, 'admin')).not.toThrow();
    expect(() => enforceFieldRoles(endpoint, { name: 'a', custom_domain: 'x.example' }, 'owner')).not.toThrow();
  });

  it('a caller without a role (API token) never sets such a field; an inherited key does not count', () => {
    expect(refused(() => enforceFieldRoles(endpoint, { custom_domain: 'x' }, null)).code).toBe('forbidden');
    const inherited = Object.create({ custom_domain: 'x' }) as object;
    expect(() => enforceFieldRoles(endpoint, inherited, 'viewer')).not.toThrow();
  });
});

describe('member against action', () => {
  it('checks the role and refuses a company-wide action to a limited member', () => {
    expect(() => checkMember({ role: 'engineer', envScope: null }, 'services.manage')).not.toThrow();
    expect(() => checkMember({ role: 'viewer', envScope: null }, 'services.manage')).toThrow(ApiError);
    expect(() => checkMember({ role: 'engineer', envScope: ['e1'] }, 'services.manage')).not.toThrow();
    let code = '';
    try {
      checkMember({ role: 'admin', envScope: ['e1'] }, 'secrets.manage');
    } catch (error) {
      code = error instanceof ApiError ? error.code : '';
    }
    expect(code).toBe('env_scope_denied');
  });
});
