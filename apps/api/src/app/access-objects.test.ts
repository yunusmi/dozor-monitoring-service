// T-147: object-scoped routes for members limited to some environments.
import { ACTIONS, actionReach, type Action } from '@dozor/core/config';
import { defineEndpoint, NONE, USER } from '@dozor/contracts/common';
import { checksList, checksResults } from '@dozor/contracts/checks';
import { incidentsGet, incidentsList } from '@dozor/contracts/incidents';
import { policiesList, policiesSimulate } from '@dozor/contracts/policies';
import { servicesCreate, servicesGet, servicesList } from '@dozor/contracts/services';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkMember, checkRouteAccess, isObjectScoped, viewScope } from './access.ts';
import { ApiError, FoundationError } from './errors.ts';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof ApiError ? error.code : error instanceof FoundationError ? 'foundation' : 'other';
  }
  return 'none';
};

const OBJECT_ACTIONS: readonly Action[] = ['services.view', 'checks.view', 'incidents.view'];

describe('object-scoped routes (T-147)', () => {
  it('the object-scoped actions of core are exactly the viewer-level object reads', () => {
    expect(ACTIONS.filter((action) => isObjectScoped(action))).toEqual(OBJECT_ACTIONS);
    for (const action of ACTIONS) expect(isObjectScoped(action), action).toBe(actionReach(action) === 'objects');
    expect(isObjectScoped(null)).toBe(false);
    expect(isObjectScoped('view')).toBe(false);
  });

  it('the list and get routes of services, checks and incidents start with their object-scoped action', () => {
    const routes: [Parameters<typeof checkRouteAccess>[0], Action][] = [
      [servicesList, 'services.view'], [servicesGet, 'services.view'], [checksList, 'checks.view'], [checksResults, 'checks.view'],
      [incidentsList, 'incidents.view'], [incidentsGet, 'incidents.view'],
    ];
    for (const [endpoint, action] of routes) expect(() => checkRouteAccess(endpoint, action), endpoint.id).not.toThrow();
  });

  it('a write route with an object-scoped action fails the start', () => {
    // The role derived from the action differs from the one of a write descriptor.
    expect(() => checkRouteAccess(servicesCreate, 'services.view')).toThrow(/gives role viewer, the descriptor says engineer/);
    // A viewer-level route that is not a plain read: a POST, an audited GET, a GET that takes an Idempotency-Key.
    expect(() => checkRouteAccess(policiesSimulate, 'services.view')).toThrow(/reading routes only/);
    const read = { ...NONE, id: 'x.get', method: 'GET' as const, path: '/api/v1/x', auth: USER, response: z.object({}), summary: 'x' };
    expect(() => checkRouteAccess(defineEndpoint(read), 'services.view')).not.toThrow();
    expect(() => checkRouteAccess(defineEndpoint({ ...read, audited: true }), 'services.view')).toThrow(/reading routes only/);
    expect(() => checkRouteAccess(defineEndpoint({ ...read, idempotent: true }), 'services.view')).toThrow(/reading routes only/);
    // Fail closed: a hand-built descriptor that leaves audited or idempotent undefined is not a reading route.
    const built = defineEndpoint(read);
    for (const field of ['audited', 'idempotent'] as const) {
      const loose = { ...built, [field]: undefined } as unknown as Parameters<typeof checkRouteAccess>[0];
      expect(() => checkRouteAccess(loose, 'services.view'), field).toThrow(/reading routes only/);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const write = defineEndpoint({ ...read, method, audited: false, idempotent: false, status: 200 });
      expect(() => checkRouteAccess(write, 'incidents.view'), method).toThrow(/reading routes only/);
    }
    // The same viewer-level POST with a viewing action of a company-wide object is untouched.
    expect(() => checkRouteAccess(policiesSimulate, 'policies.view')).not.toThrow();
    expect(() => checkRouteAccess(policiesList, 'policies.view')).not.toThrow();
  });

  it('a limited member passes the central check only on object-scoped (and shown) routes', () => {
    for (const role of ['viewer', 'engineer', 'admin'] as const) {
      for (const action of OBJECT_ACTIONS) {
        expect(codeOf(() => checkMember({ role, envScope: ['e1'] }, action)), `${role} ${action}`).toBe('none');
        expect(codeOf(() => checkMember({ role, envScope: null }, action)), `${role} ${action}`).toBe('none');
        // No environment at all: nothing to see.
        expect(codeOf(() => checkMember({ role, envScope: [] }, action)), `${role} ${action}`).toBe('env_scope_denied');
      }
      // The general view and company-wide actions stay refused.
      expect(codeOf(() => checkMember({ role, envScope: ['e1'] }, 'view'))).toBe('env_scope_denied');
      expect(codeOf(() => checkMember({ role, envScope: ['e1'] }, 'audit.view'))).toBe(role === 'admin' ? 'env_scope_denied' : 'forbidden');
    }
    // A limited owner is a corrupt record and gets nothing; a viewer still does not manage.
    for (const action of OBJECT_ACTIONS) expect(codeOf(() => checkMember({ role: 'owner', envScope: ['e1'] }, action))).toBe('env_scope_denied');
    expect(codeOf(() => checkMember({ role: 'viewer', envScope: ['e1'] }, 'services.manage'))).toBe('forbidden');
  });

  it('viewScope gives the handler the environments to filter by, with the real environments of the company', () => {
    const company = ['e1', 'e2', 'e3'];
    expect(viewScope({ role: 'viewer', envScope: null }, 'services.view', company)).toBeNull();
    expect(viewScope({ role: 'viewer', envScope: ['e1', 'gone'] }, 'services.view', company)).toEqual(['e1']);
    expect(viewScope({ role: 'engineer', envScope: ['e3', 'e1'] }, 'incidents.view', company)).toEqual(['e1', 'e3']);
    // m5: none of the member's environments exists any more, for object-scoped and shown routes alike.
    expect(codeOf(() => viewScope({ role: 'viewer', envScope: ['gone'] }, 'checks.view', company))).toBe('env_scope_denied');
    expect(codeOf(() => viewScope({ role: 'viewer', envScope: ['gone'] }, 'policies.view', company))).toBe('env_scope_denied');
    expect(viewScope({ role: 'viewer', envScope: ['e2'] }, 'policies.view', company)).toEqual(['e2']);
    expect(codeOf(() => viewScope({ role: 'viewer', envScope: [] }, 'services.view', company))).toBe('env_scope_denied');
    expect(codeOf(() => viewScope({ role: 'owner', envScope: ['e1'] }, 'services.view', company))).toBe('env_scope_denied');
    // Not a viewing route: a defect of the handler, not an answer for the client.
    expect(codeOf(() => viewScope({ role: 'engineer', envScope: ['e1'] }, 'services.manage', company))).toBe('foundation');
    expect(codeOf(() => viewScope({ role: 'admin', envScope: null }, 'view', company))).toBe('foundation');
  });
});
