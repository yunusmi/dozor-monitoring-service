// Every descriptor names the action of the rights matrix of @dozor/core/config it performs (T-144); the API derives the role from it.
import { ACTIONS, actionReach, can, ROLES, type Role } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { endpoints as ALL } from './all-endpoints.ts';
import { defineEndpoint, type Endpoint, NONE, PUBLIC, USER } from './common/index.ts';

const DOMAINS = [
  'auth', 'me', 'orgs', 'environments', 'services', 'checks', 'secrets', 'agents', 'heartbeat', 'incidents', 'analytics',
  'maintenance', 'oncall', 'policies', 'alerting', 'channels', 'routes', 'templates', 'digest', 'slo', 'deploys', 'status-pages',
  'public', 'imports', 'ws', 'agent-protocol', 'push',
] as const;

const RANK: Readonly<Record<Role, number>> = { viewer: 0, engineer: 1, admin: 2, owner: 3 };

/** The lowest role core allows the action to (an unlimited member), as the API derives it. */
function roleOf(action: string): Role | null {
  return [...ROLES].sort((a, b) => RANK[a] - RANK[b]).find((role) => can({ role, envScope: null }, action)) ?? null;
}

function isEndpoint(value: unknown): value is Endpoint {
  return typeof value === 'object' && value !== null && 'id' in value && 'method' in value && 'path' in value && 'responses' in value;
}

/** Every descriptor a domain exports by name, also one that is not in its `endpoints` list. */
async function exportedEndpoints(): Promise<readonly Endpoint[]> {
  const out: Endpoint[] = [];
  for (const domain of DOMAINS) {
    const mod = (await import(`./${domain}/index.ts`)) as Record<string, unknown>;
    for (const value of Object.values(mod)) if (isEndpoint(value)) out.push(value);
  }
  return out;
}

describe('the action of every descriptor (T-144)', () => {
  it('every descriptor has one: null without a company role, else an action of core whose role is minRole', async () => {
    const all = [...ALL, ...(await exportedEndpoints())];
    expect(all.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const endpoint of all) {
      const { id, minRole, action } = endpoint;
      if (!Object.hasOwn(endpoint, 'action') || action === undefined) offenders.push(`${id}: no action`);
      else if (minRole === null || minRole === 'user') {
        if (action !== null) offenders.push(`${id}: minRole ${String(minRole)} takes no action`);
      } else if (action === null || !ACTIONS.includes(action)) offenders.push(`${id}: needs an action of core`);
      else if (roleOf(action) !== minRole) offenders.push(`${id}: ${action} gives ${String(roleOf(action))}, minRole is ${minRole}`);
    }
    expect(offenders).toEqual([]);
  });

  it('an object-scoped action (a limited member gets the route, filtered per object) is only on viewer-level reading routes', () => {
    const objectRoutes = ALL.filter((e) => e.action !== undefined && e.action !== null && actionReach(e.action) === 'objects');
    expect(objectRoutes.map((e) => e.id).sort()).toEqual(
      ['checks.get', 'checks.list', 'checks.notRunning', 'checks.results', 'deploys.list', 'incidents.get', 'incidents.list', 'incidents.postmortem.get', 'overview.get', 'search.get', 'services.get', 'services.graph', 'services.history', 'services.list', 'services.metrics'],
    );
    for (const e of objectRoutes) expect([e.method, e.audited, e.idempotent], e.id).toEqual(['GET', false, false]);
  });

  it('a self action (any valid scope, limited too, passes centrally) is only on routes about the caller (T-332) and the answer of the person asked to a swap (T-469)', () => {
    const selfRoutes = ALL.filter((e) => e.action !== undefined && e.action !== null && actionReach(e.action) === 'self');
    expect(selfRoutes.map((e) => `${e.id} ${String(e.action)}`).sort()).toEqual(
      ['me.notificationRules.get me.settings', 'me.notificationRules.put me.settings', 'orgs.leave org.leave', 'swapRequests.accept swaps.accept', 'swapRequests.decline swaps.accept'],
    );
  });

  it('a few actions spelled out (the matrix of BUSINESS_LOGIC 1 and the routes that run on main)', () => {
    const find = (id: string): Endpoint | undefined => ALL.find((e) => e.id === id);
    const expected: Readonly<Record<string, string | null>> = {
      'orgs.get': 'view',
      'orgs.update': 'org.settings',
      'orgs.members.list': 'view',
      'orgs.members.update': 'roles.manage',
      'orgs.members.remove': 'members.manage',
      'orgs.invites.create': 'members.manage',
      'orgs.leave': 'org.leave',
      // T-332: personal settings have an action of their own, not the one of leaving the company.
      'me.notificationRules.get': 'me.settings',
      'me.notificationRules.put': 'me.settings',
      'orgs.apiTokens.create': 'tokens.manage',
      'orgs.audit': 'audit.view',
      'orgs.export': 'org.export',
      'secrets.list': 'secrets.manage',
      'services.create': 'services.manage',
      'incidents.ack': 'incidents.ack',
      'deploys.create': 'deploys.mark',
      'policies.simulate': 'policies.view',
      // Q-58, T-469: the person asked answers a swap, also a limited one; asking and cancelling change the schedule.
      'swapRequests.accept': 'swaps.accept',
      'swapRequests.decline': 'swaps.accept',
      'schedules.swapRequests.create': 'schedules.manage',
      'swapRequests.cancel': 'schedules.manage',
      'statusPages.verifyDomain': 'status_page.domain',
      'orgs.create': null,
      'me.get': null,
      'auth.login': null,
      'heartbeat.ping': null,
      'public.status': null,
    };
    for (const [id, action] of Object.entries(expected)) expect(find(id)?.action, id).toBe(action);
  });
});

describe('defineEndpoint and the action', () => {
  const base = { ...NONE, id: 'x.get', method: 'GET', path: '/api/v1/x', response: z.object({}), summary: 'x' } as const;

  it('keeps a named action, also null', () => {
    expect(defineEndpoint({ ...base, auth: USER, action: 'services.view' }).action).toBe('services.view');
    expect(defineEndpoint({ ...base, auth: PUBLIC, action: null }).action).toBeNull();
  });

  it('defaults to null without a company role and leaves it missing with one (the API refuses such a route)', () => {
    expect(defineEndpoint({ ...base, auth: PUBLIC }).action).toBeNull();
    expect(defineEndpoint({ ...base, auth: USER, minRole: 'user' }).action).toBeNull();
    const withRole = defineEndpoint({ ...base, auth: USER });
    expect(withRole.minRole).toBe('viewer');
    expect(Object.hasOwn(withRole, 'action')).toBe(false);
  });
});
