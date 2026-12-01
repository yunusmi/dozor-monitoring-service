import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ROLES, can, inviteExpiresAt, inviteStatus, tokenCan, validateInvite, validateMemberRemoval,
  validateMemberUpdate, validateOwnershipTransfer, validateTokenGrant, visibleEnvironmentIds,
} from './index.ts';
import type { Action, Role, TokenSubject } from './index.ts';

const all = (role: string) => ({ role, envScope: null });
const limited = (role: string, ids: string[]) => ({ role, envScope: ids });
const envs = (...ids: string[]) => ({ envIds: ids });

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
      assert.equal(can(all(role), action, { envIds: 'all' }), EXPECTED[action].includes(role), `${role} ${action}`);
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

test('C1: a limited subject needs EVERY affected environment in scope', () => {
  const intern = limited('engineer', ['dev', 'stage']);
  assert.equal(can(intern, 'incidents.ack', envs('dev')), true);
  assert.equal(can(intern, 'incidents.ack', envs('dev', 'stage')), true);
  assert.equal(can(intern, 'incidents.ack', envs('dev', 'prod')), false);
  assert.equal(can(intern, 'services.manage', envs('prod')), false);
});

test('C1: all, empty and missing environments are denied to a limited subject', () => {
  const intern = limited('engineer', ['dev']);
  for (const ctx of [{ envIds: 'all' as const }, { envIds: [] }, {}]) {
    assert.equal(can(intern, 'checks.manage', ctx), false);
    assert.equal(can(intern, 'policies.manage', ctx), false);
    assert.equal(can(intern, 'status_page.manage', ctx), false);
  }
  assert.equal(can(limited('engineer', []), 'incidents.ack', envs('dev')), false);
  // Garbage in the context is not a list.
  assert.equal(can(intern, 'incidents.ack', { envIds: 'dev' as unknown as 'all' }), false);
  assert.equal(can(intern, 'incidents.ack', { envIds: [1 as unknown as string] }), false);
});

test('unlimited subjects do not need an environment', () => {
  assert.equal(can(all('engineer'), 'policies.manage', { envIds: 'all' }), true);
  assert.equal(can(all('engineer'), 'policies.manage'), true);
});

test('I3: view needs the environments for a limited subject; listing is a separate function', () => {
  const intern = limited('viewer', ['dev']);
  assert.equal(can(intern, 'view'), false);
  assert.equal(can(intern, 'view', { envIds: 'all' }), false);
  assert.equal(can(intern, 'view', envs('dev')), true);
  assert.equal(can(intern, 'view', envs('dev', 'prod')), false);
});

test('a limited member never gets org-level actions', () => {
  for (const action of ['members.manage', 'tokens.manage', 'secrets.manage', 'org.delete'] as const) {
    assert.equal(can(limited('admin', ['dev']), action, envs('dev')), false, action);
  }
});

test('an owner with a limited scope is corrupt data and gets nothing', () => {
  assert.equal(can(limited('owner', ['dev']), 'view', envs('dev')), false);
  assert.deepEqual(visibleEnvironmentIds(limited('owner', ['dev']), ['dev']), []);
});

test('I1: malformed scope values are denied (duck typing is not enough)', () => {
  const duck = { length: 1, 0: 'dev', includes: () => true, every: () => true } as unknown as string[];
  assert.equal(can({ role: 'engineer', envScope: duck }, 'incidents.ack', envs('dev')), false);
  assert.equal(can({ role: 'engineer', envScope: undefined as unknown as null }, 'incidents.ack', envs('dev')), false);
  assert.equal(can({ role: 'engineer', envScope: 'dev' as unknown as string[] }, 'incidents.ack', envs('dev')), false);
  assert.equal(can({ role: 'engineer', envScope: [1 as unknown as string] }, 'incidents.ack', envs('dev')), false);
});

test('role still caps a scoped member', () => {
  assert.equal(can(limited('viewer', ['dev']), 'incidents.ack', envs('dev')), false);
});

test('visible environments', () => {
  const list = ['dev', 'stage', 'prod'];
  assert.deepEqual(visibleEnvironmentIds(all('viewer'), list), list);
  assert.deepEqual(visibleEnvironmentIds(limited('engineer', ['dev', 'zzz']), list), ['dev']);
  assert.deepEqual(visibleEnvironmentIds(limited('engineer', []), list), []);
  assert.deepEqual(visibleEnvironmentIds(all('nobody'), list), []);
});

const creatorOk = { outlivesCreatorRights: false, creatorRole: 'admin' };

test('token scopes are checked exactly, with expiry', () => {
  const t: TokenSubject = { scopes: ['deploys:write', 'incidents:read'], envScope: null, expiresAt: 1000 };
  assert.equal(tokenCan(t, 'deploys:write', 999, {}, creatorOk), true);
  assert.equal(tokenCan(t, 'deploys:write', 1000, {}, creatorOk), false);
  assert.equal(tokenCan(t, 'incidents:write', 0, {}, creatorOk), false); // read does not give write
  assert.equal(tokenCan(t, 'metrics:read', 0, {}, creatorOk), false);
  assert.equal(tokenCan(t, 'made:up', 0, {}, creatorOk), false);
  assert.equal(tokenCan({ ...t, scopes: ['made:up'] }, 'made:up', 0, {}, creatorOk), false);
  assert.equal(tokenCan({ ...t, expiresAt: null }, 'deploys:write', 9e15, {}, creatorOk), true);
});

test('I1: expiry must be null or a finite number, now must be finite', () => {
  const t: TokenSubject = { scopes: ['deploys:write'], envScope: null, expiresAt: 1000 };
  for (const bad of [NaN, Infinity, '1000', undefined, {}]) {
    assert.equal(tokenCan({ ...t, expiresAt: bad as unknown as number }, 'deploys:write', 0, {}, creatorOk), false);
  }
  assert.equal(tokenCan({ ...t, expiresAt: -Infinity }, 'deploys:write', 0, {}, creatorOk), false);
  assert.equal(tokenCan(t, 'deploys:write', NaN, {}, creatorOk), false);
  assert.equal(tokenCan(t, 'deploys:write', -Infinity, {}, creatorOk), false);
  assert.equal(tokenCan({ ...t, scopes: 'deploys:write' as unknown as string[] }, 'deploys:write', 0, {}, creatorOk), false);
});

test('token env_scope follows the same all-environments rule', () => {
  const scoped: TokenSubject = { scopes: ['heartbeat:write'], envScope: ['prod'], expiresAt: null };
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, envs('prod'), creatorOk), true);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, envs('prod', 'dev'), creatorOk), false);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, envs('dev'), creatorOk), false);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, { envIds: 'all' }, creatorOk), false);
  assert.equal(tokenCan(scoped, 'heartbeat:write', 0, {}, creatorOk), false);
  assert.equal(tokenCan({ ...scoped, envScope: [] }, 'heartbeat:write', 0, envs('prod'), creatorOk), false);
});

test('I4/Q-39: token versus the current rights of its creator is a parameter', () => {
  const t: TokenSubject = { scopes: ['deploys:write', 'metrics:read'], envScope: null, expiresAt: null };
  const demoted = { outlivesCreatorRights: false, creatorRole: 'viewer' };
  assert.equal(tokenCan(t, 'deploys:write', 0, {}, demoted), false);
  assert.equal(tokenCan(t, 'metrics:read', 0, {}, demoted), true);
  assert.equal(tokenCan(t, 'deploys:write', 0, {}, { outlivesCreatorRights: false, creatorRole: null }), false);
  assert.equal(tokenCan(t, 'deploys:write', 0, {}, { outlivesCreatorRights: true, creatorRole: null }), true);
});

test('I4: token grant validates scopes, env_scope and expiry', () => {
  const ok = (s: string[], env: string[] | null = null, exp: number | null = 5000) => validateTokenGrant(all('admin'), s, env, exp, 1000);
  assert.deepEqual(ok(['deploys:write', 'metrics:read']), []);
  assert.deepEqual(validateTokenGrant(all('engineer'), ['metrics:read'], null, null, 0), [{ code: 'not_allowed' }]);
  assert.deepEqual(validateTokenGrant(limited('admin', ['dev']), ['metrics:read'], null, null, 0), [{ code: 'not_allowed' }]);
  assert.deepEqual(ok([]), [{ code: 'no_scopes' }]);
  assert.deepEqual(ok(['root:all']), [{ code: 'unknown_scope', scope: 'root:all' }]);
  assert.deepEqual(ok(['metrics:read'], []), [{ code: 'env_scope_empty' }]);
  assert.deepEqual(ok(['metrics:read'], [1 as unknown as string]), [{ code: 'env_scope_invalid' }]);
  assert.deepEqual(ok(['metrics:read'], ['dev']), []);
  assert.deepEqual(ok(['metrics:read'], null, 1000), [{ code: 'expiry_in_past' }]);
  assert.deepEqual(ok(['metrics:read'], null, NaN), [{ code: 'expiry_invalid' }]);
  assert.deepEqual(ok(['metrics:read'], null, null), []);
  assert.deepEqual(ok(['metrics:read'], null, '5000' as unknown as number), [{ code: 'expiry_invalid' }]);
});

test('invites: 7 days, one use, malformed time is expired', () => {
  const day = 24 * 3600 * 1000;
  assert.equal(inviteExpiresAt(0), 7 * day);
  assert.throws(() => inviteExpiresAt(NaN), RangeError);
  const inv = { expiresAt: 7 * day, acceptedAt: null };
  assert.equal(inviteStatus(inv, 7 * day - 1), 'valid');
  assert.equal(inviteStatus(inv, 7 * day), 'expired');
  assert.equal(inviteStatus(inv, NaN), 'expired');
  assert.equal(inviteStatus({ ...inv, expiresAt: NaN }, 0), 'expired');
  assert.equal(inviteStatus({ ...inv, acceptedAt: 5 }, 6), 'accepted');
});

test('I2: invite checks the role, the scope and an existing member', () => {
  assert.deepEqual(validateInvite(all('admin'), 'viewer', null, null), []);
  assert.deepEqual(validateInvite(all('admin'), 'owner', null, null), ['role_invalid']);
  assert.deepEqual(validateInvite(all('admin'), 'x', [], null), ['role_invalid', 'env_scope_empty']);
  assert.deepEqual(validateInvite(all('admin'), 'viewer', null, 'engineer'), ['already_member']);
  assert.deepEqual(validateInvite(all('engineer'), 'viewer', null, null), ['not_allowed']);
  assert.deepEqual(validateInvite(limited('admin', ['dev']), 'viewer', null, null), ['not_allowed']);
  assert.deepEqual(validateInvite(all('admin'), 'viewer', ['dev'], null), []);
});

test('I2: role change depends on the target', () => {
  const admin = all('admin');
  const owner = all('owner');
  const member = { role: 'engineer', envScope: null };
  const ownerRec = { role: 'owner', envScope: null };
  assert.deepEqual(validateMemberUpdate(admin, member, 'viewer', ['dev'], 1), []);
  assert.deepEqual(validateMemberUpdate(all('engineer'), member, 'viewer', null, 1), ['not_allowed']);
  assert.deepEqual(validateMemberUpdate(admin, ownerRec, 'admin', null, 2), ['target_is_owner']);
  assert.deepEqual(validateMemberUpdate(admin, member, 'owner', null, 1), ['owner_via_transfer_only']);
  assert.deepEqual(validateMemberUpdate(owner, member, 'owner', null, 1), ['owner_via_transfer_only']);
  assert.deepEqual(validateMemberUpdate(owner, ownerRec, 'admin', null, 1), ['last_owner']);
  assert.deepEqual(validateMemberUpdate(owner, ownerRec, 'admin', null, 2), []);
  assert.deepEqual(validateMemberUpdate(owner, ownerRec, 'owner', ['dev'], 2), ['owner_cannot_be_limited']);
  assert.deepEqual(validateMemberUpdate(admin, member, 'nope', null, 1), ['role_invalid']);
  assert.deepEqual(validateMemberUpdate(admin, member, 'viewer', 'dev' as unknown as string[], 1), ['env_scope_invalid']);
});

test('I2: removing a member and the last owner', () => {
  const ownerRec = { role: 'owner', envScope: null };
  const member = { role: 'viewer', envScope: null };
  assert.deepEqual(validateMemberRemoval(all('admin'), member, 1), []);
  assert.deepEqual(validateMemberRemoval(all('engineer'), member, 1), ['not_allowed']);
  assert.deepEqual(validateMemberRemoval(all('admin'), ownerRec, 2), ['target_is_owner']);
  assert.deepEqual(validateMemberRemoval(all('owner'), ownerRec, 1), ['last_owner']);
  assert.deepEqual(validateMemberRemoval(all('owner'), ownerRec, 2), []);
});

test('I2: ownership transfer', () => {
  const owner = all('owner');
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'admin', envScope: null }, false), []);
  assert.deepEqual(validateOwnershipTransfer(all('admin'), { role: 'admin', envScope: null }, false), ['not_allowed']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'owner', envScope: null }, true), ['transfer_to_self']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'admin', envScope: ['dev'] }, false), ['transfer_target_limited']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'ghost', envScope: null }, false), ['role_invalid']);
});
