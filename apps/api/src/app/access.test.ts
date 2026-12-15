import { ACTIONS, can } from '@dozor/core/config';
import { ACTION_TOKEN, AGENT, type AuthMethod, defineEndpoint, type Endpoint, NONE, PATH_TOKEN, PUBLIC, USER, userOrToken } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
// Test support of the contracts package: every REST endpoint in one list (production code has no shared registry).
import { endpoints as allEndpoints } from '../../../../packages/contracts/src/all-endpoints.ts';
import { bodyKeys, checkAuthRoles, checkFieldRoles, checkMember, checkRouteAccess, enforceFieldRoles, needsCompanyEnvs, roleOfAction, tokenViewScope, viewScope } from './access.ts';
import type { Principal } from './auth.ts';
import { ApiError } from './errors.ts';

const body = z.strictObject({ name: z.string(), custom_domain: z.string().nullable().optional() });
const make = (over: Partial<Parameters<typeof defineEndpoint>[0]> = {}): Endpoint =>
  defineEndpoint({ ...NONE, id: 'x.update', method: 'PATCH', path: '/api/v1/x', auth: USER, body, response: z.object({}), summary: 'x', minRole: 'engineer', ...over });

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

describe('ways of signing in agree with the role', () => {
  it('every descriptor of the contracts passes (test over all descriptors)', () => {
    for (const endpoint of allEndpoints) expect(() => checkAuthRoles(endpoint), endpoint.id).not.toThrow();
  });

  it('minRole user is reached by session and bearer only, in every descriptor and in every way of signing in (F2)', () => {
    const accountRoutes = allEndpoints.filter((endpoint) => endpoint.minRole === 'user');
    expect(accountRoutes.length).toBeGreaterThan(0);
    for (const endpoint of accountRoutes) {
      for (const method of endpoint.auth) expect(['session', 'bearer'], `${endpoint.id} ${method.kind}`).toContain(method.kind);
    }
    // Each way of signing in that is bound to a company (or to nobody), alone and beside a session: refused at start.
    const bound: readonly (readonly AuthMethod[])[] = [AGENT, PATH_TOKEN, ACTION_TOKEN, PUBLIC, userOrToken('incidents:read').filter((m) => m.kind === 'api_token')];
    for (const auth of bound) {
      const kind = auth[0]?.kind ?? '';
      expect(() => checkAuthRoles(make({ minRole: 'user', auth: [...auth] })), kind).toThrow(/minRole user/);
      expect(() => checkAuthRoles(make({ minRole: 'user', auth: [...USER, ...auth] })), `session and ${kind}`).toThrow(/minRole user/);
    }
    expect(() => checkAuthRoles(make({ minRole: 'user', auth: [...USER] }))).not.toThrow();
    expect(() => checkAuthRoles(make({ minRole: 'user', auth: [{ kind: 'bearer' }] }))).not.toThrow();
  });

  it('a session or bearer route without a role, and minRole user with an API token, fail at start', () => {
    const noRole: Endpoint = { ...make(), minRole: null };
    expect(() => checkAuthRoles(noRole)).toThrow(/needs a minRole/);
    expect(() => checkRouteAccess(noRole, null)).toThrow(/needs a minRole/);
    const accountByToken = make({ minRole: 'user', auth: userOrToken('incidents:read') });
    expect(() => checkAuthRoles(accountByToken)).toThrow(/not for API tokens/);
    expect(() => checkAuthRoles(make({ minRole: 'user' }))).not.toThrow();
    expect(() => checkAuthRoles(make({ auth: userOrToken('incidents:read') }))).not.toThrow();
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

  it('decides with core `can` on the real environment scope of the member', () => {
    const codeOf = (fn: () => void): string => {
      try {
        fn();
      } catch (error) {
        return error instanceof ApiError ? error.code : 'other';
      }
      return 'none';
    };
    // An owner is never limited in core: such a record is corrupt and gets nothing, not even an action of its environments.
    expect(codeOf(() => checkMember({ role: 'owner', envScope: ['e1', 'e2'] }, 'services.manage'))).toBe('env_scope_denied');
    expect(codeOf(() => checkMember({ role: 'owner', envScope: ['e1'] }, 'org.delete'))).toBe('env_scope_denied');
    expect(codeOf(() => checkMember({ role: 'engineer', envScope: ['e1'] }, 'services.manage'))).toBe('none');
    // An empty scope (no environment) is still limited: nothing company-wide.
    expect(codeOf(() => checkMember({ role: 'admin', envScope: [] }, 'secrets.manage'))).toBe('env_scope_denied');
    // The role comes first: a viewer limited to environments is `forbidden`, not `env_scope_denied`.
    expect(codeOf(() => checkMember({ role: 'viewer', envScope: ['e1'] }, 'services.manage'))).toBe('forbidden');
    // T-332: personal settings (reach self) pass for any valid limited scope, gone or empty too, never for a limited owner.
    for (const envScope of [['e1'], ['gone'], []]) {
      expect(codeOf(() => checkMember({ role: 'viewer', envScope }, 'me.settings')), JSON.stringify(envScope)).toBe('none');
      expect(codeOf(() => checkMember({ role: 'viewer', envScope }, 'me.settings', []))).toBe('none');
    }
    expect(codeOf(() => checkMember({ role: 'owner', envScope: ['e1'] }, 'me.settings'))).toBe('env_scope_denied');
  });

  describe('archived environments grant nothing (Q-65, T-238): companyEnvIds are the live environments of the company', () => {
    const codeOf = (fn: () => void): string => {
      try {
        fn();
      } catch (error) {
        return error instanceof ApiError ? error.code : 'other';
      }
      return 'none';
    };
    // e1 archived: the pipeline (companyEnvIdsOf) reads e2 and e3 only.
    const live = ['e2', 'e3'];

    it('the pipeline reads the live environments for a limited member on a viewing route only', () => {
      for (const action of ['services.view', 'checks.view', 'incidents.view', 'slo.view', 'maintenance.view'] as const) {
        expect(needsCompanyEnvs({ role: 'viewer', envScope: ['e1'] }, action)).toBe(true);
      }
      // An environment action is decided by its handler on the object with the live environments (canChange, objectView).
      expect(needsCompanyEnvs({ role: 'engineer', envScope: ['e1'] }, 'deploys.mark')).toBe(false);
      // Nothing to read: a member of every environment, a company-wide or self action, a route without an action.
      expect(needsCompanyEnvs({ role: 'viewer', envScope: null }, 'services.view')).toBe(false);
      expect(needsCompanyEnvs({ role: 'admin', envScope: ['e1'] }, 'secrets.manage')).toBe(false);
      expect(needsCompanyEnvs({ role: 'viewer', envScope: ['e1'] }, 'org.leave')).toBe(false);
      expect(needsCompanyEnvs({ role: 'viewer', envScope: ['e1'] }, 'me.settings')).toBe(false);
      expect(needsCompanyEnvs({ role: 'viewer', envScope: ['e1'] }, null)).toBe(false);
    });

    it('a member limited to archived environments only is refused every viewing route, never widened', () => {
      for (const action of ['services.view', 'checks.view', 'incidents.view', 'slo.view'] as const) {
        expect(codeOf(() => checkMember({ role: 'viewer', envScope: ['e1'] }, action, live))).toBe('env_scope_denied');
        expect(() => viewScope({ role: 'viewer', envScope: ['e1'] }, action, live)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }) as Error);
      }
      // An archived environment next to a live one: only the live one is seen.
      expect(codeOf(() => checkMember({ role: 'viewer', envScope: ['e1', 'e2'] }, 'services.view', live))).toBe('none');
      expect(viewScope({ role: 'viewer', envScope: ['e1', 'e2'] }, 'services.view', live)).toEqual(['e2']);
      // A company with no live environment at all: nobody limited passes.
      expect(codeOf(() => checkMember({ role: 'viewer', envScope: ['e1', 'e2'] }, 'services.view', []))).toBe('env_scope_denied');
      // A member of every environment sees every live environment, none of the archived ones.
      expect(viewScope({ role: 'viewer', envScope: null }, 'services.view', live)).toBeNull();
    });

    it('a token limited to archived environments only sees nothing (tokenViewScope with the live environments)', () => {
      const tokenOf = (envScope: readonly string[] | null): Principal => ({ kind: 'token', tokenId: 't1', orgId: 'o1', scopes: ['metrics:read'], envScope });
      expect(() => tokenViewScope(tokenOf(['e1']), 'services.view', live)).toThrow(expect.objectContaining({ code: 'env_scope_denied' }) as Error);
      expect(tokenViewScope(tokenOf(['e1', 'e3']), 'services.view', live)).toEqual(['e3']);
    });
  });
});
