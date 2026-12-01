import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ROLES, TOKEN_SCOPES, can, inviteExpiresAt, inviteStatus, tokenCan, tokenRights, validateInvite, validateInviteAcceptance,
  validateMemberLeave, validateMemberRemoval, validateMemberUpdate, validateOwnershipTransfer, validateTokenGrant,
  visibleEnvironmentIds,
} from './index.ts';
import type { Action, EnvScope, InviterPolicy, Role, StoredInvite, TokenSubject } from './index.ts';

const all = (role: string) => ({ role, envScope: null });
const limited = (role: string, ids: string[]) => ({ role, envScope: ids });
const envs = (...ids: string[]) => ({ envIds: ids });

// BUSINESS_LOGIC 1 and the answer to Q-34, written out cell by cell (independent of the implementation table).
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
  'org.export': ['owner'],
  'org.mfa_policy': ['owner'],
  'environments.create': ['owner', 'admin'],
  'environments.copy': ['owner', 'admin'],
  'environments.edit': ['owner', 'admin'],
  'environments.delete': ['owner', 'admin'],
  'audit.view': ['owner', 'admin'],
  'org.settings': ['owner', 'admin'],
  'org.ai': ['owner', 'admin'],
  'agents.manage': ['owner', 'admin'],
  'status_page.domain': ['owner', 'admin'],
  'imports.manage': ['owner', 'admin'],
  'slo.manage': ['owner', 'admin', 'engineer'],
  'deploys.mark': ['owner', 'admin', 'engineer'],
  'postmortems.manage': ['owner', 'admin', 'engineer'],
  'incidents.create': ['owner', 'admin', 'engineer'],
  'maintenance.manage': ['owner', 'admin', 'engineer'],
  'checks.test': ['owner', 'admin', 'engineer'],
};

test('role x action matrix matches BUSINESS_LOGIC 1 and Q-34', () => {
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
  assert.equal(can(all('owner'), 'environments'), false);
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

// Every action of the matrix belongs to one of the two lists: an action that is in neither fails the first assertion.
const IN_ENVIRONMENTS: readonly Action[] = [
  'services.manage', 'checks.manage', 'rules.manage', 'incidents.ack', 'incidents.escalate', 'incidents.resolve', 'incidents.note', 'view',
  'deploys.mark', 'postmortems.manage', 'incidents.create', 'checks.test',
];
const COMPANY_WIDE: readonly Action[] = [
  'org.delete', 'org.transfer_ownership', 'members.manage', 'roles.manage', 'secrets.manage', 'integrations.manage', 'tokens.manage',
  'policies.manage', 'schedules.manage', 'status_page.manage',
  'org.export', 'org.mfa_policy', 'environments.create', 'environments.copy', 'environments.edit', 'environments.delete', 'audit.view',
  'org.settings', 'org.ai', 'agents.manage', 'status_page.domain', 'imports.manage', 'slo.manage', 'maintenance.manage',
];

test('C1: company-wide actions are denied to every limited subject, whatever the context says', () => {
  assert.deepEqual([...IN_ENVIRONMENTS, ...COMPANY_WIDE].sort(), [...ACTIONS].sort());
  // The handler that passes the environment of the request is the case that used to be granted.
  const contexts = [envs('dev'), envs('dev', 'stage'), envs('prod'), envs(), { envIds: 'all' as const }, {}];
  for (const role of ROLES) {
    for (const scope of [['dev'], ['dev', 'stage'], ['dev', 'stage', 'prod'], []]) {
      for (const ctx of contexts) {
        for (const action of COMPANY_WIDE) assert.equal(can(limited(role, scope), action, ctx), false, `${role} ${action} ${JSON.stringify(ctx)}`);
      }
    }
  }
  for (const role of ['admin', 'engineer']) {
    for (const action of IN_ENVIRONMENTS) {
      assert.equal(can(limited(role, ['dev']), action, envs('dev')), true, `${role} ${action}`);
      assert.equal(can(limited(role, ['dev']), action, envs('dev', 'prod')), false, `${role} ${action}`);
      assert.equal(can(limited(role, ['dev']), action, { envIds: 'all' }), false, `${role} ${action}`);
    }
  }
});

test('Q-39: widening an object needs the environments before AND after the change', () => {
  for (const action of ['services.manage', 'checks.manage'] as const) {
    const dev = limited('engineer', ['dev']);
    // stored [dev], requested [dev]: allowed; requested [dev, prod] or every environment: denied
    assert.equal(can(dev, action, envs('dev')), true, action);
    assert.equal(can(dev, action, envs('dev', 'prod')), false, action);
    assert.equal(can(dev, action, { envIds: 'all' }), false, action);
    // stored [dev, prod], requested [dev]: narrowing somebody else's environment away is a change of prod too
    assert.equal(can(dev, action, envs('prod', 'dev')), false, action);
    // a subject who covers both sides may
    assert.equal(can(limited('engineer', ['dev', 'prod']), action, envs('dev', 'prod')), true, action);
    assert.equal(can(all('engineer'), action, { envIds: 'all' }), true, action);
  }
});

test('Q-39: creating an object needs every requested environment, and at least one', () => {
  for (const action of ['services.manage', 'checks.manage'] as const) {
    const dev = limited('engineer', ['dev']);
    assert.equal(can(dev, action, envs('dev')), true, action);
    assert.equal(can(dev, action, envs('prod')), false, action);
    assert.equal(can(dev, action, envs()), false, action);
    assert.equal(can(dev, action, {}), false, action);
  }
});

test('Q-39: a service or a check needs ALL its environments, not the one of the request', () => {
  const dev = limited('engineer', ['dev', 'stage']);
  for (const action of ['services.manage', 'checks.manage'] as const) {
    assert.equal(can(dev, action, envs('dev', 'stage')), true);
    assert.equal(can(dev, action, envs('stage', 'dev', 'dev')), true);
    assert.equal(can(dev, action, envs('dev', 'stage', 'prod')), false);
    assert.equal(can(dev, action, envs('prod')), false);
  }
});

test('a sparse list is not a list of ids', () => {
  const holes = new Array<string>(1);
  assert.equal(can(limited('engineer', ['dev']), 'incidents.ack', { envIds: holes }), false);
  assert.equal(can({ role: 'engineer', envScope: holes }, 'incidents.ack', envs('dev')), false);
  const tail = ['dev'];
  tail.length = 2;
  assert.equal(can(limited('engineer', ['dev']), 'incidents.ack', { envIds: tail }), false);
  assert.equal(can({ role: 'engineer', envScope: tail }, 'incidents.ack', envs('dev')), false);
  assert.equal(can(limited('engineer', ['']), 'incidents.ack', envs('')), false);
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

type Creator = { role: string; envScope: EnvScope } | null;
const creatorOk: Creator = all('admin');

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

test('a malformed env_scope of a token is denied', () => {
  for (const envScope of [undefined, 'prod', [1], {}, new Array<string>(1)] as unknown as EnvScope[]) {
    const t: TokenSubject = { scopes: ['deploys:write'], envScope, expiresAt: null };
    for (const creator of [creatorOk, limited('admin', ['prod'])]) {
      assert.equal(tokenCan(t, 'deploys:write', 0, envs('prod'), creator), false, JSON.stringify(envScope));
    }
  }
});

test('Q-39: a token loses at once the rights its creator no longer has', () => {
  const t: TokenSubject = { scopes: ['deploys:write', 'metrics:read'], envScope: null, expiresAt: null };
  const demoted = all('viewer');
  assert.equal(tokenCan(t, 'deploys:write', 0, {}, demoted), false);
  assert.equal(tokenCan(t, 'metrics:read', 0, {}, demoted), true);
  assert.equal(tokenCan(t, 'deploys:write', 0, {}, null), false);
});

test('N1: a token bound to its creator respects the membership and the env_scope of the creator as they are now', () => {
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  for (const scope of TOKEN_SCOPES) {
    const ok = (creator: Creator, ctx: object = envs('dev')) => tokenCan(t, scope, 0, ctx, creator);
    assert.equal(ok(all('owner')), true, scope);
    assert.equal(ok(all('admin'), {}), true, scope);
    assert.equal(ok(null), false, scope);
    assert.equal(ok(undefined as unknown as null), false, scope);
    assert.equal(ok(all('ex-admin')), false, scope);
    // The creator was limited to dev after the token was issued.
    assert.equal(ok(limited('admin', ['dev'])), true, scope);
    assert.equal(ok(limited('admin', ['dev']), envs('dev', 'prod')), false, scope);
    assert.equal(ok(limited('admin', ['dev']), envs('prod')), false, scope);
    assert.equal(ok(limited('admin', ['dev']), { envIds: 'all' }), false, scope);
    assert.equal(ok(limited('admin', ['dev']), {}), false, scope);
    assert.equal(ok(limited('admin', [])), false, scope);
    // Corrupt or malformed memberships.
    assert.equal(ok(limited('owner', ['dev'])), false, scope);
    assert.equal(ok({ role: 'admin', envScope: undefined as unknown as null }), false, scope);
    assert.equal(ok({ role: 'admin', envScope: 'dev' as unknown as string[] }), false, scope);
    const reads = scope === 'incidents:read' || scope === 'metrics:read';
    assert.equal(ok(all('viewer')), reads, scope);
    assert.equal(ok(all('engineer')), true, scope);
    assert.equal(ok(limited('viewer', ['dev'])), reads, scope);
  }
});

test('N1: the limits of the token and of its creator both apply', () => {
  const t: TokenSubject = { scopes: ['deploys:write'], envScope: ['dev', 'stage'], expiresAt: null };
  const creator = limited('engineer', ['stage', 'prod']);
  assert.equal(tokenCan(t, 'deploys:write', 0, envs('stage'), creator), true);
  for (const ids of [['dev'], ['prod'], ['stage', 'dev'], ['stage', 'prod'], []]) {
    assert.equal(tokenCan(t, 'deploys:write', 0, envs(...ids), creator), false, ids.join());
  }
});

test('Q-39: tokenRights is the intersection, so the loss can be shown before a member is changed', () => {
  const t: TokenSubject = { scopes: ['metrics:read', 'deploys:write', 'made:up'], envScope: ['dev', 'stage'], expiresAt: null };
  const none = { scopes: [], envScope: [] };
  assert.deepEqual(tokenRights(t, all('admin')), { scopes: ['deploys:write', 'metrics:read'], envScope: ['dev', 'stage'] });
  assert.deepEqual(tokenRights(t, all('engineer')), { scopes: ['deploys:write', 'metrics:read'], envScope: ['dev', 'stage'] });
  assert.deepEqual(tokenRights(t, all('viewer')), { scopes: ['metrics:read'], envScope: ['dev', 'stage'] });
  assert.deepEqual(tokenRights(t, limited('admin', ['stage', 'prod'])).envScope, ['stage']);
  assert.deepEqual(tokenRights(t, limited('admin', ['prod'])).envScope, []);
  assert.deepEqual(tokenRights({ ...t, envScope: null }, limited('admin', ['prod'])).envScope, ['prod']);
  assert.equal(tokenRights({ ...t, envScope: null }, all('admin')).envScope, null);
  for (const creator of [null, undefined as unknown as null, all('ghost'), limited('owner', ['dev']), { role: 'admin', envScope: 'dev' as unknown as string[] }]) {
    assert.deepEqual(tokenRights(t, creator), none, JSON.stringify(creator));
  }
  assert.deepEqual(tokenRights({ ...t, scopes: 'metrics:read' as unknown as string[] }, all('admin')), none);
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
  assert.deepEqual(ok(['metrics:read'], null, 1001), []);
  assert.deepEqual(ok('metrics:read' as unknown as string[]), [{ code: 'no_scopes' }]);
});

test('every scope can be granted by an admin and by an owner (nothing is above the role of a creator)', () => {
  for (const role of ['admin', 'owner']) assert.deepEqual(validateTokenGrant(all(role), TOKEN_SCOPES, null, null, 0), []);
});

test('token grant: scopes that are not strings are reported, not thrown', () => {
  const odd = [Object.create(null), 1, new Array<string>(1)[0], Symbol('x')] as unknown as string[];
  assert.deepEqual(validateTokenGrant(all('admin'), odd, null, null, 0), [
    { code: 'unknown_scope', scope: 'object' },
    { code: 'unknown_scope', scope: 'number' },
    { code: 'unknown_scope', scope: 'undefined' },
    { code: 'unknown_scope', scope: 'symbol' },
  ]);
});

test('N9: a clock that is not a finite number issues nothing, also for a token without expiry', () => {
  for (const now of [NaN, Infinity, -Infinity, undefined, null, '0']) {
    for (const exp of [null, 5000]) {
      const errors = validateTokenGrant(all('admin'), ['metrics:read'], null, exp, now as unknown as number);
      assert.ok(errors.some((x) => x.code === 'now_invalid'), `${String(now)} ${String(exp)}`);
    }
  }
  assert.deepEqual(validateTokenGrant(all('admin'), ['metrics:read'], null, 5000, NaN), [{ code: 'now_invalid' }]);
  assert.deepEqual(validateTokenGrant(all('admin'), ['metrics:read'], null, NaN, NaN), [{ code: 'now_invalid' }, { code: 'expiry_invalid' }]);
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
  for (const acceptedAt of [5, 0, NaN, undefined as unknown as null]) assert.equal(inviteStatus({ ...inv, acceptedAt }, 6), 'accepted');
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
  assert.deepEqual(validateMemberRemoval(all('admin'), member, false, 1), []);
  assert.deepEqual(validateMemberRemoval(all('engineer'), member, false, 1), ['not_allowed']);
  assert.deepEqual(validateMemberRemoval(limited('admin', ['dev']), member, false, 1), ['not_allowed']);
  assert.deepEqual(validateMemberRemoval(all('admin'), ownerRec, false, 2), ['target_is_owner']);
  assert.deepEqual(validateMemberRemoval(all('owner'), ownerRec, false, 1), ['last_owner']);
  assert.deepEqual(validateMemberRemoval(all('owner'), ownerRec, false, 2), []);
  assert.deepEqual(validateMemberRemoval(all('owner'), member, false, 1), []);
});

// What a database driver, a missing column or a wrong query may hand over instead of a count.
const BAD_COUNTS = [NaN, undefined, null, 0, -1, 1.5, Infinity, -Infinity, 2 ** 53, '2', [2], true, 2n].map((x) => x as unknown as number);

test('N2: only a safe integer of at least 1 is a number of owners, everything else denies', () => {
  const owner = all('owner');
  for (const count of BAD_COUNTS) {
    for (const target of [all('owner'), all('engineer')]) {
      const label = `${typeof count} ${String(count)} ${target.role}`;
      assert.ok(validateMemberUpdate(owner, target, 'viewer', null, count).includes('owner_count_invalid'), label);
      assert.ok(validateMemberRemoval(owner, target, false, count).includes('owner_count_invalid'), label);
      assert.ok(validateMemberLeave(target, count).includes('owner_count_invalid'), label);
    }
  }
  for (const count of [2, 3, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(validateMemberUpdate(owner, owner, 'viewer', null, count), []);
    assert.deepEqual(validateMemberRemoval(owner, owner, false, count), []);
    assert.deepEqual(validateMemberLeave(owner, count), []);
  }
});

test('Q-39: a member may leave on their own without the right to manage members, the last owner may not', () => {
  for (const role of ['admin', 'engineer', 'viewer']) {
    for (const count of [1, 2]) {
      assert.deepEqual(validateMemberLeave(all(role), count), [], role);
      assert.deepEqual(validateMemberLeave(limited(role, ['dev']), count), [], role);
    }
  }
  assert.deepEqual(validateMemberLeave(all('owner'), 2), []);
  assert.deepEqual(validateMemberLeave(all('owner'), 1), ['last_owner']);
  for (const role of ['Owner', ' owner', '', 'ghost']) assert.deepEqual(validateMemberLeave(all(role), 2), ['target_role_invalid'], role);
});

test('N5: removal is for somebody else, so it cannot replace leaving', () => {
  for (const flag of [true, undefined, null, 0, ''] as unknown as boolean[]) {
    assert.deepEqual(validateMemberRemoval(all('admin'), all('admin'), flag, 1), ['self_removal_is_leaving'], String(flag));
  }
});

test('a target whose role is not known is not touched', () => {
  for (const role of ['Owner', 'OWNER', ' owner', '', 'ghost']) {
    assert.deepEqual(validateMemberRemoval(all('admin'), all(role), false, 1), ['target_role_invalid'], role);
    assert.deepEqual(validateMemberUpdate(all('admin'), all(role), 'viewer', null, 1), ['target_role_invalid'], role);
  }
});

test('I2: ownership transfer', () => {
  const owner = all('owner');
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'admin', envScope: null }, false), []);
  assert.deepEqual(validateOwnershipTransfer(all('admin'), { role: 'admin', envScope: null }, false), ['not_allowed']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'owner', envScope: null }, true), ['transfer_to_self']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'admin', envScope: ['dev'] }, false), ['transfer_target_limited']);
  assert.deepEqual(validateOwnershipTransfer(owner, { role: 'ghost', envScope: null }, false), ['role_invalid']);
  for (const flag of [undefined, null, 0, ''] as unknown as boolean[]) {
    assert.deepEqual(validateOwnershipTransfer(owner, { role: 'admin', envScope: null }, flag), ['transfer_to_self'], String(flag));
  }
});

const anyInviter: InviterPolicy = { outlivesInviterRights: true };
const stored = (over: Partial<StoredInvite> = {}): StoredInvite => ({ role: 'engineer', envScope: null, expiresAt: 1000, acceptedAt: null, ...over });

test('N10: accepting an invite checks again what may have changed since it was sent', () => {
  assert.deepEqual(validateInviteAcceptance(stored(), null, 999, anyInviter), []);
  assert.deepEqual(validateInviteAcceptance(stored({ envScope: ['dev'] }), null, 999, anyInviter), []);
  assert.deepEqual(validateInviteAcceptance(stored(), null, 1000, anyInviter), ['invite_expired']);
  assert.deepEqual(validateInviteAcceptance(stored(), null, NaN, anyInviter), ['invite_expired']);
  assert.deepEqual(validateInviteAcceptance(stored({ acceptedAt: 5 }), null, 999, anyInviter), ['invite_accepted']);
  // Became a member in the meantime (a second invite, or a double click).
  assert.deepEqual(validateInviteAcceptance(stored(), 'viewer', 999, anyInviter), ['already_member']);
  assert.deepEqual(validateInviteAcceptance(stored(), undefined as unknown as null, 999, anyInviter), ['already_member']);
  assert.deepEqual(validateInviteAcceptance(stored({ role: 'owner' }), null, 999, anyInviter), ['role_invalid']);
  assert.deepEqual(validateInviteAcceptance(stored({ role: 'ghost' }), null, 999, anyInviter), ['role_invalid']);
  assert.deepEqual(validateInviteAcceptance(stored({ envScope: [] }), null, 999, anyInviter), ['env_scope_empty']);
  assert.deepEqual(validateInviteAcceptance(stored({ envScope: undefined as unknown as null }), null, 999, anyInviter), ['env_scope_invalid']);
});

test('N10: an inviter who lost the right to invite is a parameter', () => {
  const check = (policy: InviterPolicy) => validateInviteAcceptance(stored(), null, 0, policy);
  const now = (inviter: { role: string; envScope: EnvScope } | null): InviterPolicy => ({ outlivesInviterRights: false, inviter });
  assert.deepEqual(check(now(all('admin'))), []);
  assert.deepEqual(check(now(all('owner'))), []);
  for (const inviter of [null, undefined as unknown as null, all('engineer'), all('viewer'), all('ghost'), limited('admin', ['dev']), limited('owner', ['dev'])]) {
    assert.deepEqual(check(now(inviter)), ['inviter_lost_rights'], JSON.stringify(inviter));
  }
  for (const flag of [undefined, null, 1, 'true']) {
    assert.deepEqual(check({ outlivesInviterRights: flag, inviter: null } as unknown as InviterPolicy), ['inviter_lost_rights'], String(flag));
  }
});
