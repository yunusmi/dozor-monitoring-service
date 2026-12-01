import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ROLES, can, inviteExpiresAt, inviteStatus, tokenCan, validateInvite, validateTokenGrant, visibleEnvironmentIds,
} from './index.ts';
import type { Action, Role } from './index.ts';

const all = (role: string) => ({ role, envScope: null });

// BUSINESS_LOGIC 1, written out cell by cell (independent of the implementation table).
const EXPECTED: Record<Action, readonly Role[]> = {
  'org.delete': ['owner'],
  'org.transfer_ownership': ['owner'],
  'members.manage': ['owner', 'admin'],
  'roles.manage': ['owner', 'admin'],
  'secrets.manage': ['owner', 'admin'],
  'integrations.manage': ['owner', 'admin'],
  'tokens.manage': ['owner', 'admin'],
  'services.manage': ['owner', 'admin', 'engineer'],
  'checks.manage': ['owner', 'admin', 'engineer'],
  'rules.manage': ['owner', 'admin', 'engineer'],
  'schedules.manage': ['owner', 'admin', 'engineer'],
  'policies.manage': ['owner', 'admin', 'engineer'],
  'incidents.ack': ['owner', 'admin', 'engineer'],
  'incidents.escalate': ['owner', 'admin', 'engineer'],
  'incidents.resolve': ['owner', 'admin', 'engineer'],
  'incidents.note': ['owner', 'admin', 'engineer'],
  'status_page.manage': ['owner', 'admin', 'engineer'],
  view: ['owner', 'admin', 'engineer', 'viewer'],
};

test('role x action matrix matches BUSINESS_LOGIC 1', () => {
  assert.deepEqual([...ACTIONS].sort(), Object.keys(EXPECTED).sort());
  for (const action of ACTIONS) {
    for (const role of ROLES) {
      assert.equal(can(all(role), action), EXPECTED[action].includes(role), `${role} ${action}`);
    }
  }
});

test('deny by default: unknown role, action, prototype keys', () => {
  assert.equal(can(all('superuser'), 'view'), false);
  assert.equal(can(all(''), 'view'), false);
  assert.equal(can(all('owner'), 'billing.manage'), false);
  assert.equal(can(all('owner'), 'environments.manage'), false);
  assert.equal(can(all('owner'), ''), false);
  assert.equal(can(all('owner'), 'constructor'), false);
  assert.equal(can(all('owner'), 'toString'), false);
});

test('env_scope limits environment actions', () => {
  const intern = { role: 'engineer', envScope: ['dev'] };
  assert.equal(can(intern, 'incidents.ack', { envId: 'dev' }), true);
  assert.equal(can(intern, 'services.manage', { envId: 'prod' }), false);
  assert.equal(can(intern, 'services.manage'), false);
  assert.equal(can(intern, 'view', { envId: 'prod' }), false);
  assert.equal(can(intern, 'view'), true);
  assert.equal(can({ role: 'engineer', envScope: [] }, 'incidents.ack', { envId: 'dev' }), false);
});

test('a limited member never gets org-level actions', () => {
  for (const action of ['members.manage', 'tokens.manage', 'secrets.manage', 'org.delete'] as const) {
    assert.equal(can({ role: 'admin', envScope: ['dev'] }, action, { envId: 'dev' }), false, action);
  }
  assert.equal(can({ role: 'owner', envScope: ['dev'] }, 'org.delete'), false);
});

test('role still caps a scoped member', () => {
  assert.equal(can({ role: 'viewer', envScope: ['dev'] }, 'incidents.ack', { envId: 'dev' }), false);
});

test('visible environments', () => {
  const envs = ['dev', 'stage', 'prod'];
  assert.deepEqual(visibleEnvironmentIds(all('viewer'), envs), envs);
  assert.deepEqual(visibleEnvironmentIds({ role: 'engineer', envScope: ['dev', 'zzz'] }, envs), ['dev']);
  assert.deepEqual(visibleEnvironmentIds({ role: 'engineer', envScope: [] }, envs), []);
  assert.deepEqual(visibleEnvironmentIds(all('nobody'), envs), []);
});

test('token scopes are checked exactly, with expiry and env_scope', () => {
  const t = { scopes: ['deploys:write', 'incidents:read'], envScope: null, expiresAt: 1000 };
  assert.equal(tokenCan(t, 'deploys:write', 999), true);
  assert.equal(tokenCan(t, 'deploys:write', 1000), false);
  assert.equal(tokenCan(t, 'incidents:write', 0), false); // read does not give write
  assert.equal(tokenCan(t, 'metrics:read', 0), false);
  assert.equal(tokenCan(t, 'made:up', 0), false);
  assert.equal(tokenCan({ ...t, scopes: ['made:up'] }, 'made:up', 0), false);
  assert.equal(tokenCan({ ...t, expiresAt: null }, 'deploys:write', 9e15), true);
  const scoped = { scopes: ['heartbeat:write'], envScope: ['prod'], expiresAt: null };
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, { envId: 'prod' }), true);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, { envId: 'dev' }), false);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0), false);
});

test('token grant: only admins and owners, scopes not above the role', () => {
  assert.deepEqual(validateTokenGrant(all('admin'), ['deploys:write', 'metrics:read']), []);
  assert.deepEqual(validateTokenGrant(all('engineer'), ['metrics:read']), [{ code: 'not_allowed' }]);
  assert.deepEqual(validateTokenGrant(all('admin'), []), [{ code: 'no_scopes' }]);
  assert.deepEqual(validateTokenGrant(all('admin'), ['root:all']), [{ code: 'unknown_scope', scope: 'root:all' }]);
});

test('invites: 7 days, one use, roles without owner', () => {
  const day = 24 * 3600 * 1000;
  assert.equal(inviteExpiresAt(0), 7 * day);
  const inv = { expiresAt: 7 * day, acceptedAt: null };
  assert.equal(inviteStatus(inv, 7 * day - 1), 'valid');
  assert.equal(inviteStatus(inv, 7 * day), 'expired');
  assert.equal(inviteStatus({ ...inv, acceptedAt: 5 }, 6), 'accepted');
  assert.deepEqual(validateInvite(all('admin'), 'viewer', null), []);
  assert.deepEqual(validateInvite(all('admin'), 'owner', null), ['invite_role_invalid']);
  assert.deepEqual(validateInvite(all('admin'), 'x', []), ['invite_role_invalid', 'invite_env_scope_empty']);
  assert.deepEqual(validateInvite(all('engineer'), 'viewer', null), ['invite_not_allowed']);
  assert.deepEqual(validateInvite({ role: 'admin', envScope: ['dev'] }, 'viewer', null), ['invite_not_allowed']);
});
