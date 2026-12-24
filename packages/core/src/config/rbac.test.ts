import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, INVITE_ROLES, ROLES, TOKEN_SCOPES, actionReach, can, canChange as canChangeIn, inviteExpiresAt, inviteStatus, objectView, tokenCan,
  tokenCanChange as tokenCanChangeIn, tokenObjectView, tokenRights, validateInvite as validateInviteIn, validateInviteAcceptance,
  validateMemberLeave, validateMemberRemoval, validateMemberUpdate as validateMemberUpdateIn, validateOwnershipTransfer,
  validateTokenGrant as validateTokenGrantIn, visibleEnvironmentIds,
} from './index.ts';
import type {
  Action, ActionReach, ChangedObject, EnvScope, MemberRecord, ObjectChange, ObjectEnvs, ObjectKind, Role, StoredInvite, Subject, TokenScope,
  TokenSubject, ViewedObject,
} from './index.ts';

// The company of these tests, for the calls that are not about its environments.
const COMPANY = ['dev', 'stage', 'prod'];
const canChange = (s: Subject, action: string, change: ObjectChange) => canChangeIn(s, action, change, COMPANY);
const tokenCanChange = (t: TokenSubject, scope: string, action: string, now: number, change: ObjectChange, creator: MemberRecord | null) =>
  tokenCanChangeIn(t, scope, action, now, change, COMPANY, creator);
const validateInvite = (inviter: Subject, role: string, scope: EnvScope, member: string | null) => validateInviteIn(inviter, role, scope, member, COMPANY);
const validateMemberUpdate = (actor: Subject, target: MemberRecord, role: string, scope: EnvScope, owners: number) =>
  validateMemberUpdateIn(actor, target, role, scope, owners, COMPANY);
const validateTokenGrant = (creator: Subject, scopes: readonly string[], scope: EnvScope, exp: number | null, now: number) =>
  validateTokenGrantIn(creator, scopes, scope, exp, now, COMPANY);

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
  'policies.view': ['owner', 'admin', 'engineer', 'viewer'],
  'schedules.view': ['owner', 'admin', 'engineer', 'viewer'],
  'status_page.view': ['owner', 'admin', 'engineer', 'viewer'],
  'slo.view': ['owner', 'admin', 'engineer', 'viewer'],
  'maintenance.view': ['owner', 'admin', 'engineer', 'viewer'],
  'rules.view': ['owner', 'admin', 'engineer', 'viewer'],
  'analytics.view': ['owner', 'admin', 'engineer', 'viewer'],
  'services.view': ['owner', 'admin', 'engineer', 'viewer'],
  'checks.view': ['owner', 'admin', 'engineer', 'viewer'],
  'incidents.view': ['owner', 'admin', 'engineer', 'viewer'],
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
  // Q-39 16: every member may leave.
  'org.leave': ['owner', 'admin', 'engineer', 'viewer'],
  // T-332: every member keeps their own personal settings (personal notification rules).
  'me.settings': ['owner', 'admin', 'engineer', 'viewer'],
  // Q-58, T-469: the person asked answers a swap of shifts; a viewer not (Q-109 is open).
  'swaps.accept': ['owner', 'admin', 'engineer'],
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

// Every action of the matrix belongs to exactly one of the four lists: an action that is in none fails the first assertion.
const IN_ENVIRONMENTS: readonly Action[] = [
  'services.manage', 'checks.manage', 'rules.manage', 'incidents.ack', 'incidents.escalate', 'incidents.resolve', 'incidents.note',
  'deploys.mark', 'postmortems.manage', 'incidents.create', 'checks.test',
];
const COMPANY_WIDE: readonly Action[] = [
  'org.delete', 'org.transfer_ownership', 'members.manage', 'roles.manage', 'secrets.manage', 'integrations.manage', 'tokens.manage',
  'policies.manage', 'schedules.manage', 'status_page.manage',
  'org.export', 'org.mfa_policy', 'environments.create', 'environments.copy', 'environments.edit', 'environments.delete', 'audit.view',
  'org.settings', 'org.ai', 'agents.manage', 'status_page.domain', 'imports.manage', 'slo.manage', 'maintenance.manage', 'view',
];
const SHOWN: readonly Action[] = ['policies.view', 'schedules.view', 'status_page.view', 'slo.view', 'maintenance.view', 'analytics.view', 'rules.view'];
const OBJECTS: readonly Action[] = ['services.view', 'checks.view', 'incidents.view'];
const SELF: readonly Action[] = ['org.leave', 'me.settings', 'swaps.accept'];

test('C1: company-wide actions are denied to every limited subject, whatever the context says', () => {
  assert.deepEqual([...IN_ENVIRONMENTS, ...COMPANY_WIDE, ...SHOWN, ...OBJECTS, ...SELF].sort(), [...ACTIONS].sort());
  const groups: [ActionReach, readonly Action[]][] = [
    ['environments', IN_ENVIRONMENTS], ['company', COMPANY_WIDE], ['shown', SHOWN], ['objects', OBJECTS], ['self', SELF],
  ];
  for (const [reach, actions] of groups) for (const action of actions) assert.equal(actionReach(action), reach, action);
  for (const unknown of ['', 'views', 'constructor', 'audit', 'secrets.view', 'members.view']) assert.equal(actionReach(unknown), null, unknown);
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

test('Q-51: a limited member sees company-wide objects and changes none of them', () => {
  // Analytics has nothing to change: its "manage" is the company-wide `view`, which a limited member does not get either.
  const manage: Record<string, Action> = {
    'policies.view': 'policies.manage', 'schedules.view': 'schedules.manage', 'status_page.view': 'status_page.manage',
    'slo.view': 'slo.manage', 'maintenance.view': 'maintenance.manage', 'analytics.view': 'view', 'rules.view': 'rules.manage',
  };
  assert.deepEqual(Object.keys(manage).sort(), [...SHOWN].sort());
  for (const action of SHOWN) {
    for (const role of ['admin', 'engineer', 'viewer']) {
      for (const ctx of [{}, envs(), envs('dev'), envs('prod'), { envIds: 'all' as const }]) {
        assert.equal(can(limited(role, ['dev']), action, { ...ctx, companyEnvIds: COMPANY }), true, `${role} ${action}`);
        assert.equal(can(limited(role, ['dev', 'deleted']), action, { ...ctx, companyEnvIds: COMPANY }), true, `${role} ${action}`);
        // T3: nothing of the scope exists any more, or nobody said what exists.
        for (const companyEnvIds of [['prod'], [], ['dev', 1], ['dev', ''], undefined, 'dev', [1], new Array<string>(1)] as unknown as string[][]) {
          assert.equal(can(limited(role, ['dev']), action, { ...ctx, companyEnvIds }), false, `${role} ${action} ${JSON.stringify(companyEnvIds)}`);
        }
        // A limited engineer can edit a rule of dev, never the company-wide defaults.
        const change = action === 'rules.view' ? { envIds: 'all' as const } : ctx;
        assert.equal(can(limited(role, ['dev']), manage[action] ?? '', change), false, `${role} ${action}`);
      }
      // No environments at all, a corrupt scope: nothing.
      assert.equal(can(limited(role, []), action, { companyEnvIds: COMPANY }), false, `${role} ${action}`);
      for (const bad of [undefined, 'dev', [1], new Array<string>(1)] as unknown as EnvScope[]) {
        assert.equal(can({ role, envScope: bad }, action, { companyEnvIds: COMPANY }), false, `${role} ${action} ${JSON.stringify(bad)}`);
      }
    }
    for (const role of ['owner', 'ghost']) assert.equal(can(limited(role, ['dev']), action, { companyEnvIds: COMPANY }), false, action);
    for (const role of ROLES) assert.equal(can(all(role), action), true, `${role} ${action}`);
  }
});

test('Q-51: viewing opens no company-level data to a limited member, and the general view is never theirs', () => {
  const closed: Action[] = ['audit.view', 'secrets.manage', 'members.manage', 'roles.manage', 'tokens.manage', 'integrations.manage', 'agents.manage', 'org.settings', 'org.export', 'view'];
  for (const role of ROLES) {
    for (const action of closed) {
      for (const ctx of [{}, envs('dev'), { envIds: 'all' as const }]) assert.equal(can(limited(role, ['dev']), action, { ...ctx, companyEnvIds: COMPANY }), false, `${role} ${action}`);
    }
  }
  // An unlimited viewer sees what has no entry of its own, and still not what has one.
  assert.equal(can(all('viewer'), 'view'), true);
  for (const action of closed.filter((a) => a !== 'view')) assert.equal(can(all('viewer'), action), false, action);
});

test('T-147: a limited member opens lists and pages of services, checks and incidents, and only while one of its environments exists', () => {
  for (const action of OBJECTS) {
    for (const role of ['admin', 'engineer', 'viewer']) {
      for (const ctx of [{}, envs(), envs('dev'), envs('prod'), { envIds: 'all' as const }]) {
        assert.equal(can(limited(role, ['dev']), action, { ...ctx, companyEnvIds: COMPANY }), true, `${role} ${action}`);
        assert.equal(can(limited(role, ['dev', 'deleted']), action, { ...ctx, companyEnvIds: COMPANY }), true, `${role} ${action}`);
        // Nothing of the scope exists any more, or nobody said what exists (the API asks with the real environments).
        for (const companyEnvIds of [['prod'], [], ['dev', 1], ['dev', ''], undefined, 'dev', [1], new Array<string>(1)] as unknown as string[][]) {
          assert.equal(can(limited(role, ['dev']), action, { ...ctx, companyEnvIds }), false, `${role} ${action} ${JSON.stringify(companyEnvIds)}`);
        }
      }
      assert.equal(can(limited(role, []), action, { companyEnvIds: COMPANY }), false, `${role} ${action}`);
      for (const bad of [undefined, 'dev', [1], new Array<string>(1)] as unknown as EnvScope[]) {
        assert.equal(can({ role, envScope: bad }, action, { companyEnvIds: COMPANY }), false, `${role} ${action} ${JSON.stringify(bad)}`);
      }
    }
    // A limited owner is a corrupt record; an unknown role is nobody.
    for (const role of ['owner', 'ghost']) assert.equal(can(limited(role, ['dev']), action, { companyEnvIds: COMPANY }), false, action);
    for (const role of ROLES) assert.equal(can(all(role), action), true, `${role} ${action}`);
  }
});

test('T-147: the object routes are viewer-level reading only and give no right to change', () => {
  for (const action of OBJECTS) assert.deepEqual(EXPECTED[action], ROLES, action);
  // Opening the route says nothing about a given object: what is seen of it is objectView, what may be changed canChange.
  const dev = limited('viewer', ['dev']);
  assert.equal(can(dev, 'services.view', { companyEnvIds: COMPANY }), true);
  assert.equal(objectView(dev, { kind: 'service', envIds: ['prod'] }, COMPANY).visible, false);
  assert.deepEqual(objectView(dev, { kind: 'service', envIds: ['dev', 'prod'] }, COMPANY), { visible: true, envIds: ['dev'] });
  assert.deepEqual(visibleEnvironmentIds(dev, COMPANY), ['dev']);
  const object = { kind: 'service' as const, envIds: ['dev'], checkEnvIds: [] };
  for (const action of OBJECTS) {
    assert.equal(canChange(limited('engineer', ['dev']), action, { before: object, after: object }), false, action);
    assert.equal(canChange(all('owner'), action, { before: object, after: object }), false, action);
  }
});

// ---- objects in environments ----

const service = (envIds: readonly string[], checkEnvIds: readonly string[] = []) => ({ kind: 'service' as const, envIds, checkEnvIds });
const check = (envIds: ObjectEnvs, serviceEnvIds: readonly string[]) => ({ kind: 'check' as const, envIds, serviceEnvIds });
const incidentOf = (envIds: readonly string[], serviceEnvIds: readonly string[]) => ({ kind: 'incident' as const, envIds, serviceEnvIds });
const deploy = (envIds: readonly string[], serviceEnvIds: readonly string[]) => ({ kind: 'deploy' as const, envIds, serviceEnvIds });
// An incident without a service.
const incident = (envIds: readonly string[]) => ({ kind: 'incident' as const, envIds, service: 'none' as const });
const rule = (envIds: ObjectEnvs): ChangedObject => ({ kind: 'rule', envIds });
const HIDDEN = { visible: false, envIds: [] };
const shown = (...ids: string[]) => ({ visible: true, envIds: ids });

test('Q-51: an object is seen with at least one environment in scope, and only those environments come back', () => {
  for (const role of ['admin', 'engineer', 'viewer']) {
    const dev = limited(role, ['dev']);
    const two = limited(role, ['prod', 'dev']);
    for (const make of [service, incident]) {
      assert.deepEqual(objectView(dev, make(['dev', 'prod']), COMPANY), shown('dev'));
      assert.deepEqual(objectView(dev, make(['dev']), COMPANY), shown('dev'));
      assert.deepEqual(objectView(dev, make(['prod']), COMPANY), HIDDEN);
      assert.deepEqual(objectView(dev, make(['stage', 'prod']), COMPANY), HIDDEN);
      assert.deepEqual(objectView(dev, make([]), COMPANY), HIDDEN);
      assert.deepEqual(objectView(dev, make(COMPANY), COMPANY), shown('dev'));
      assert.deepEqual(objectView(two, make(['prod', 'stage', 'dev']), COMPANY), shown('dev', 'prod'));
      assert.deepEqual(objectView(two, make(COMPANY), COMPANY), shown('dev', 'prod'));
      assert.deepEqual(objectView(limited(role, []), make(COMPANY), COMPANY), HIDDEN);
      assert.deepEqual(objectView(limited(role, ['gone']), make(COMPANY), COMPANY), HIDDEN);
      assert.deepEqual(objectView(all(role), make(['prod', 'dev']), COMPANY), shown('dev', 'prod'));
      assert.deepEqual(objectView(all(role), make(COMPANY), COMPANY), shown('dev', 'stage', 'prod'));
    }
  }
});

test('Q-51: the same answer by brute force over every scope and every object', () => {
  const subsets = [...Array(8).keys()].map((bits) => COMPANY.filter((_, i) => (bits >> i) % 2 === 1));
  for (const scope of subsets) {
    for (const object of subsets) {
      const both = COMPANY.filter((id) => scope.includes(id) && object.includes(id));
      assert.deepEqual(objectView(limited('viewer', scope), service(object), COMPANY), { visible: both.length > 0, envIds: both }, `${scope.join()} ${object.join()}`);
      // Changing: every environment, at least one, on both sides.
      for (const after of subsets) {
        const inside = (side: string[]) => side.length > 0 && side.every((id) => scope.includes(id));
        const change = { before: service(object), after: service(after) };
        assert.equal(canChange(limited('engineer', scope), 'services.manage', change), inside(object) && inside(after), `${scope.join()} ${object.join()} ${after.join()}`);
      }
    }
  }
});

test('a check without its own environments has those of its service, for seeing and for changing', () => {
  const dev = limited('engineer', ['dev']);
  assert.deepEqual(objectView(dev, check(null, ['dev', 'prod']), COMPANY), shown('dev'));
  // Not the environments of the company: the service is in prod only, so there is nothing to see in dev.
  assert.deepEqual(objectView(dev, check(null, ['prod']), COMPANY), HIDDEN);
  assert.deepEqual(objectView(dev, check(null, []), COMPANY), HIDDEN);
  assert.deepEqual(objectView(dev, check(['prod'], ['dev', 'prod']), COMPANY), HIDDEN);
  assert.deepEqual(objectView(dev, check(['dev'], ['dev', 'prod']), COMPANY), shown('dev'));
  const same = (c: ChangedObject): ObjectChange => ({ before: c, after: c });
  assert.equal(canChange(dev, 'checks.manage', same(check(null, ['dev']))), true);
  assert.equal(canChange(dev, 'checks.manage', same(check(null, ['dev', 'prod']))), false);
  assert.equal(canChange(dev, 'checks.manage', same(check(null, []))), false);
  assert.equal(canChange(dev, 'checks.manage', same(check(['dev'], ['dev', 'prod']))), true);
  // Dropping the list makes the check inherit prod.
  assert.equal(canChange(dev, 'checks.manage', { before: check(['dev'], ['dev', 'prod']), after: check(null, ['dev', 'prod']) }), false);
});

test('no environment of another company comes back, and an unlimited subject sees an object without environments', () => {
  assert.deepEqual(objectView(limited('viewer', ['dev', 'foreign']), service(['dev', 'foreign']), COMPANY), shown('dev'));
  assert.deepEqual(objectView(limited('viewer', ['foreign']), service(['foreign']), COMPANY), HIDDEN);
  assert.deepEqual(objectView(all('viewer'), service(['foreign', 'prod']), COMPANY), shown('prod'));
  assert.deepEqual(objectView(all('viewer'), service([]), COMPANY), { visible: true, envIds: [] });
  assert.deepEqual(objectView(limited('viewer', ['dev']), service(['dev']), []), HIDDEN);
});

test('objectView: an unlimited owner sees everything; a malformed scope does not match ids by its letters', () => {
  assert.deepEqual(objectView(all('owner'), service(['dev', 'prod']), COMPANY), shown('dev', 'prod'));
  assert.deepEqual(objectView(all('owner'), check(null, COMPANY), COMPANY), shown('dev', 'stage', 'prod'));
  for (const envScope of ['invalid', 'i', undefined] as unknown as EnvScope[]) {
    assert.deepEqual(objectView({ role: 'admin', envScope }, service(['i', 'n', 'invalid']), ['i', 'n', 'invalid']), HIDDEN);
  }
});

test('objectView: unknown roles, corrupt owners, malformed scopes, objects and lists are not visible', () => {
  for (const subject of [limited('ghost', ['dev']), all('ghost'), all(''), limited('owner', ['dev']), limited('owner', [])]) {
    assert.deepEqual(objectView(subject, service(['dev']), COMPANY), HIDDEN, JSON.stringify(subject));
  }
  for (const envScope of [undefined, 'dev', {}, [1], [''], new Array<string>(1)] as unknown as EnvScope[]) {
    assert.deepEqual(objectView({ role: 'admin', envScope }, service(COMPANY), COMPANY), HIDDEN, JSON.stringify(envScope));
  }
  const lists = [undefined, 'dev', {}, 0, [1], ['dev', ''], new Array<string>(1)] as unknown as string[][];
  for (const subject of [all('owner'), limited('viewer', ['dev'])]) {
    for (const list of lists) {
      for (const object of [service(list), incident(list), check(list, ['dev']), check(null, list), check(['dev'], list), incidentOf(['dev'], list)]) assert.deepEqual(objectView(subject, object, COMPANY), HIDDEN, JSON.stringify(object));
      assert.deepEqual(objectView(subject, service(['dev']), list), HIDDEN, JSON.stringify(list));
      assert.deepEqual(objectView(subject, incident(['dev']), list), HIDDEN, JSON.stringify(list));
    }
    // An agent and a secret have environments too, but they are company-level.
    for (const kind of ['agent', 'secret', 'status_page', 'rule', 'deploy', undefined]) {
      for (const serviceEnvIds of [undefined, null, ['dev']]) {
        assert.deepEqual(objectView(subject, { kind, envIds: ['dev'], serviceEnvIds, checkEnvIds: [] } as unknown as ViewedObject, COMPANY), HIDDEN, String(kind));
      }
    }
  }
});

test('Q-51: seeing a part gives no right to change, and a change needs the environments before and after', () => {
  const dev = limited('engineer', ['dev']);
  const both = service(['dev', 'prod']);
  assert.equal(objectView(dev, both, COMPANY).visible, true);
  const cases: [ObjectChange, boolean][] = [
    [{ before: both, after: both }, false],
    [{ before: both, after: service(['dev']) }, false], // taking prod away
    [{ before: service(['dev']), after: both }, false], // widening into prod
    [{ before: service(['dev']), after: service(COMPANY) }, false],
    [{ before: service(COMPANY), after: service(['dev']) }, false],
    [{ before: service(['dev']), after: service(['dev']) }, true],
    [{ before: 'new', after: service(['dev']) }, true],
    [{ before: 'new', after: both }, false],
    [{ before: 'new', after: service(COMPANY) }, false],
    [{ before: service(['dev']), after: 'deleted' }, true],
    [{ before: both, after: 'deleted' }, false],
    [{ before: service(['dev']), after: service([]) }, false],
    [{ before: service([]), after: service(['dev']) }, false],
  ];
  for (const [change, expected] of cases) {
    assert.equal(canChange(dev, 'services.manage', change), expected, JSON.stringify(change));
    assert.equal(canChange(all('engineer'), 'services.manage', change), true, JSON.stringify(change));
    assert.equal(canChange(all('viewer'), 'services.manage', change), false, JSON.stringify(change));
    assert.equal(canChange(limited('viewer', ['dev']), 'services.manage', change), false, JSON.stringify(change));
  }
});

// What an action does with the transitions of an object (T-108): `create` and `mark` need a new object, the others one on both
// sides. A test runs an unsaved draft (T-129 review I1): it is shaped as a creation, never with a stored object before it.
const FLOW: Record<string, 'any' | 'create' | 'update'> = {
  'services.manage': 'any', 'checks.manage': 'any', 'checks.test': 'create', 'rules.manage': 'any', 'incidents.create': 'create',
  'incidents.ack': 'update', 'incidents.escalate': 'update', 'incidents.resolve': 'update', 'incidents.note': 'update',
  'postmortems.manage': 'update', 'deploys.mark': 'create',
};
const flowOk = (action: string, change: ObjectChange): boolean =>
  FLOW[action] === 'any' || (change.after !== 'deleted' && (change.before === 'new') === (FLOW[action] === 'create'));
// The environments decide `expected`, the transition may only take it away: a test of an environment rule does not need one case per action.
function assertChange(subject: Subject, action: string, change: ObjectChange, expected: boolean, label?: string): void {
  assert.equal(canChange(subject, action, change), expected && flowOk(action, change), label);
}

const KIND_OF: Record<string, ObjectKind> = {
  'services.manage': 'service', 'checks.manage': 'check', 'checks.test': 'check', 'rules.manage': 'rule', 'incidents.create': 'incident',
  'incidents.ack': 'incident', 'incidents.escalate': 'incident', 'incidents.resolve': 'incident', 'incidents.note': 'incident',
  'postmortems.manage': 'incident', 'deploys.mark': 'deploy',
};
const IN_DEV: Record<ObjectKind, ChangedObject> = {
  service: service(['dev'], ['dev']), check: check(['dev'], ['dev', 'prod']), incident: incidentOf(['dev'], ['dev', 'prod']),
  deploy: deploy(['dev'], ['dev']), rule: rule(['dev']),
};
const KINDS = Object.keys(IN_DEV) as ObjectKind[];

test('T4: every action is about one kind of object, on both sides', () => {
  assert.deepEqual(Object.keys(KIND_OF).sort(), [...IN_ENVIRONMENTS].sort());
  for (const subject of [all('owner'), all('engineer'), limited('engineer', ['dev'])]) {
    for (const action of IN_ENVIRONMENTS) {
      for (const kind of KINDS) {
        const own = kind === KIND_OF[action];
        const object = IN_DEV[kind];
        assertChange(subject, action, { before: object, after: object }, own, `${action} ${kind}`);
        assertChange(subject, action, { before: 'new', after: object }, own, `${action} ${kind}`);
        assertChange(subject, action, { before: object, after: 'deleted' }, own, `${action} ${kind}`);
        for (const other of KINDS.filter((k) => k !== kind)) {
          assertChange(subject, action, { before: object, after: IN_DEV[other] }, false, `${action} ${kind} ${other}`);
        }
      }
    }
  }
});

test('canChange: no sides, malformed sides and actions of the other groups are denied, also without a limit', () => {
  const good = service(['dev']);
  const badLists = [undefined, 'dev', 0, {}, [1], [''], new Array<string>(1)] as unknown as string[][];
  for (const subject of [all('owner'), limited('engineer', ['dev'])]) {
    assert.equal(canChange(subject, 'services.manage', { before: 'new', after: 'deleted' }), false);
    const cases: [string, ChangedObject, unknown[]][] = [
      ['services.manage', good, [undefined, { kind: 'agent', envIds: ['dev'] }, { kind: 'service', envIds: ['dev'] }, { kind: 'service', envIds: ['dev'], checkEnvIds: null }, ...badLists.flatMap((l) => [service(l), { ...good, checkEnvIds: l }])]],
      ['checks.manage', IN_DEV.check, [undefined, { kind: 'check', envIds: ['dev'] }, ...badLists.flatMap((l) => [check(l, ['dev']), check(['dev'], l), check(null, l)])]],
      ['incidents.ack', IN_DEV.incident, [{ kind: 'incident', envIds: ['dev'] }, ...badLists.flatMap((l) => [incidentOf(l, ['dev']), incidentOf(['dev'], l)])]],
      ['deploys.mark', IN_DEV.deploy, [{ kind: 'deploy', envIds: ['dev'] }, ...badLists.flatMap((l) => [deploy(l, ['dev']), deploy(['dev'], l)])]],
      ['rules.manage', IN_DEV.rule, badLists.map((l) => rule(l))],
    ];
    for (const [action, fine, bad] of cases) {
      assertChange(subject, action, { before: fine, after: fine }, true, action);
      for (const object of bad as ChangedObject[]) {
        for (const change of [{ before: object, after: fine }, { before: fine, after: object }, { before: 'new' as const, after: object }, { before: object, after: 'deleted' as const }, { before: object, after: object }]) {
          assertChange(subject, action, change, false, `${action} ${JSON.stringify(change)}`);
        }
      }
    }
    for (const action of [...COMPANY_WIDE, ...SHOWN, 'made.up', 'constructor', '']) {
      for (const kind of KINDS) assertChange(subject, action, { before: IN_DEV[kind], after: IN_DEV[kind] }, false, action);
    }
  }
});

test('canChange: unknown roles, corrupt owners, malformed scopes and the role itself', () => {
  const change = { before: service(['dev']), after: service(['dev']) };
  for (const subject of [all('ghost'), all(''), limited('ghost', ['dev']), limited('owner', ['dev']), all('viewer'), limited('viewer', ['dev']), limited('engineer', [])]) {
    assert.equal(canChange(subject, 'services.manage', change), false, JSON.stringify(subject));
  }
  for (const envScope of [undefined, 'dev', {}, [1], new Array<string>(1)] as unknown as EnvScope[]) {
    assert.equal(canChange({ role: 'admin', envScope }, 'services.manage', change), false, JSON.stringify(envScope));
  }
  for (const role of ['owner', 'admin', 'engineer']) assert.equal(canChange(all(role), 'services.manage', change), true, role);
  for (const role of ['admin', 'engineer']) assert.equal(canChange(limited(role, ['dev']), 'services.manage', change), true, role);
});

// ---- T1: an object never gets around the environments of its service ----

const IN_SERVICE: [string, (envIds: ObjectEnvs, serviceEnvIds: readonly string[]) => ChangedObject][] = [
  ['checks.manage', check], ['checks.test', check], ['incidents.create', (envIds, serviceEnvIds) => incidentOf(envIds as readonly string[], serviceEnvIds)],
  ['incidents.ack', (envIds, serviceEnvIds) => incidentOf(envIds as readonly string[], serviceEnvIds)],
  ['deploys.mark', (envIds, serviceEnvIds) => deploy(envIds as readonly string[], serviceEnvIds)],
];

test('T1: nobody puts a check, an incident or a deploy into an environment its service is not in', () => {
  const dev = limited('engineer', ['dev']);
  assert.deepEqual(objectView(dev, service(['prod']), COMPANY), HIDDEN);
  for (const [action, make] of IN_SERVICE) {
    for (const subject of [dev, limited('admin', ['dev', 'prod']), all('engineer'), all('owner')]) {
      const label = `${action} ${JSON.stringify(subject)}`;
      const ok = make(['dev'], ['dev']);
      // create, move, narrow the service under it, no environment at all
      assertChange(subject, action, { before: 'new', after: make(['dev'], ['prod']) }, false, label);
      assertChange(subject, action, { before: 'new', after: make(['dev'], []) }, false, label);
      assertChange(subject, action, { before: 'new', after: make([], ['dev']) }, false, label);
      assertChange(subject, action, { before: 'new', after: make(['dev', 'prod'], ['dev']) }, false, label);
      assertChange(subject, action, { before: ok, after: make(['dev'], ['prod']) }, false, label);
      assertChange(subject, action, { before: ok, after: make([], ['dev']) }, false, label);
      assertChange(subject, action, { before: ok, after: make(['dev'], ['dev']) }, true, label);
      assertChange(subject, action, { before: 'new', after: ok }, true, label);
    }
    assertChange(dev, action, { before: 'new', after: make(['dev'], COMPANY) }, true, action);
    // A deploy has an environment of its own, it takes over none.
    assertChange(dev, action, { before: 'new', after: make(null, ['dev']) }, action.startsWith('checks.'), action);
    assertChange(dev, action, { before: 'new', after: make(null, ['prod']) }, false, action);
    assertChange(dev, action, { before: 'new', after: make(null, []) }, false, action);
    // Moving into a service the subject does not cover, by inheritance.
    assertChange(dev, action, { before: make(null, ['dev']), after: make(null, ['dev', 'prod']) }, false, action);
  }
});

test('T1: what is already out of step is closed to limited subjects, kept and repaired by unlimited ones', () => {
  for (const [action, make] of IN_SERVICE) {
    const stray = make(['dev'], ['prod']);
    const stray2 = make(['stage', 'dev'], ['prod', 'dev']);
    for (const subject of [limited('engineer', ['dev']), limited('engineer', ['dev', 'stage', 'prod'])]) {
      for (const after of [stray, make(['prod'], ['prod']), 'deleted' as const]) assertChange(subject, action, { before: stray, after }, false, action);
    }
    const admin = all('admin');
    assertChange(admin, action, { before: stray, after: stray }, true, `${action}: an incident can be closed`);
    assertChange(admin, action, { before: stray, after: 'deleted' }, true, action);
    assertChange(admin, action, { before: stray, after: make(['prod'], ['prod']) }, true, action);
    assertChange(admin, action, { before: stray2, after: make(['dev', 'stage'], ['dev', 'prod']) }, true, 'the same place in another order');
    // Not a way to another wrong place, nor from a good place to a list of nothing.
    assertChange(admin, action, { before: make(null, []), after: make([], []) }, false, action);
    assertChange(admin, action, { before: make(null, []), after: make(null, []) }, action.startsWith('checks.'), action);
    assertChange(admin, action, { before: stray, after: make(['dev'], ['prod', 'stage']) }, false, action);
    assertChange(admin, action, { before: stray, after: make(['dev', 'stage'], ['prod']) }, false, action);
    assertChange(admin, action, { before: stray, after: make(['dev'], ['stage']) }, false, action);
    assertChange(admin, action, { before: make(['dev', 'stage'], ['prod']), after: make(['dev'], ['prod']) }, false, action);
  }
});

test('T1: a service reaches its checks: deleting or changing it needs their environments too', () => {
  const dev = limited('engineer', ['dev']);
  const withProd = service(['dev'], ['prod']);
  const wide = service(['dev', 'prod'], ['prod']);
  for (const after of ['deleted' as const, withProd, service(['dev']), service(['dev'], ['dev'])]) {
    assert.equal(canChange(dev, 'services.manage', { before: withProd, after }), false, JSON.stringify(after));
    assert.equal(canChange(limited('engineer', ['dev', 'prod']), 'services.manage', { before: withProd, after }), false, JSON.stringify(after));
    assert.equal(canChange(all('admin'), 'services.manage', { before: withProd, after }), true, JSON.stringify(after));
  }
  assert.equal(canChange(dev, 'services.manage', { before: service(['dev'], ['dev']), after: 'deleted' }), true);
  assert.equal(canChange(limited('engineer', ['dev', 'prod']), 'services.manage', { before: wide, after: 'deleted' }), true);
  // An environment is not taken from a service while a check names it, not even by an administrator.
  for (const subject of [dev, limited('engineer', ['dev', 'prod']), all('admin')]) {
    assert.equal(canChange(subject, 'services.manage', { before: wide, after: service(['dev'], ['prod']) }), false);
    assert.equal(canChange(subject, 'services.manage', { before: 'new', after: withProd }), false);
    assert.equal(canChange(subject, 'services.manage', { before: service(['dev']), after: withProd }), false);
  }
  assert.equal(canChange(all('admin'), 'services.manage', { before: wide, after: service(['dev']) }), true);
  assert.equal(canChange(all('admin'), 'services.manage', { before: 'new', after: service(COMPANY, ['prod']) }), true);
  assert.equal(canChange(all('admin'), 'services.manage', { before: withProd, after: service(['dev'], ['stage']) }), false);
});

test('T1: the view is the intersection with the service', () => {
  for (const make of [check, incidentOf]) {
    const dev = limited('viewer', ['dev']);
    assert.deepEqual(objectView(dev, make(['dev'], ['prod']), COMPANY), HIDDEN);
    assert.deepEqual(objectView(dev, make(['dev', 'prod'], ['prod']), COMPANY), HIDDEN);
    assert.deepEqual(objectView(dev, make(['dev', 'prod'], ['dev']), COMPANY), shown('dev'));
    assert.deepEqual(objectView(dev, make(['dev'], COMPANY), COMPANY), shown('dev'));
    // T-108: only a check takes the list of its service over; an incident without a list of its own is hidden
    const inherits = make === check;
    assert.deepEqual(objectView(dev, make(null as never, ['dev', 'prod']), COMPANY), inherits ? shown('dev') : HIDDEN);
    assert.deepEqual(objectView(dev, make(null as never, ['prod']), COMPANY), HIDDEN);
    assert.deepEqual(objectView(dev, make(['dev'], []), COMPANY), HIDDEN);
    assert.deepEqual(objectView(all('viewer'), make(['dev', 'stage'], ['stage', 'prod']), COMPANY), shown('stage'));
    // Without a limit it is still found and can be repaired, with nothing to show.
    assert.deepEqual(objectView(all('viewer'), make(['dev'], ['prod']), COMPANY), { visible: true, envIds: [] });
  }
});

// ---- B1: null, undefined and a missing property never widen access ----

// What a query, a join without rows, a forgotten column or a wrong mapping hands over instead of a list.
const NOT_LISTS: [string, unknown][] = [
  ['null', null], ['undefined', undefined], ['all', 'all'], ['new', 'new'], ['empty text', ''], ['a text', 'dev'], ['an object', {}], ['zero', 0], ['false', false],
  ['a set', new Set(['dev'])], ['a hole', new Array<string>(1)], ['null inside', [null]], ['null after an id', ['dev', null]], ['undefined inside', ['dev', undefined]],
];
const missing = (object: object, property: string): unknown => Object.fromEntries(Object.entries(object).filter(([key]) => key !== property));
const broken = (object: object, property: string): [string, unknown][] => [
  ...NOT_LISTS.map(([name, value]): [string, unknown] => [`${property} ${name}`, { ...object, [property]: value }]),
  [`${property} missing`, missing(object, property)],
];
const EVERYBODY = [limited('engineer', ['dev']), limited('admin', COMPANY), all('engineer'), all('owner')];
const SOUND: [string, string, ChangedObject][] = [
  ['services.manage', 'services:write', service(['dev'], ['dev'])],
  ['checks.manage', 'checks:write', check(['dev'], ['dev'])],
  ['checks.test', 'checks:write', check(null, ['dev'])],
  ['incidents.create', 'incidents:write', incidentOf(['dev'], ['dev'])],
  ['incidents.ack', 'incidents:write', incidentOf(['dev'], ['dev'])],
  ['incidents.resolve', 'incidents:write', incident(['dev'])],
  ['deploys.mark', 'deploys:write', deploy(['dev'], ['dev'])],
  ['rules.manage', 'rules:write', rule(['dev'])],
];
// The only places where null means something: the own list of a check and of a rule (an incident has its own list, T-108).
const NULL_IS_FINE = new Set(['check envIds null', 'rule envIds null']);

test('B1: a list that is not one is refused for create, move, delete and view, for every kind and everybody', () => {
  const token: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  let refused = 0;
  for (const [action, scope, sound] of SOUND) {
    for (const property of ['envIds', 'serviceEnvIds', 'checkEnvIds', 'service'].filter((p) => p in sound)) {
      for (const [name, object] of broken(sound, property)) {
        const bad = object as ChangedObject;
        const noService = 'service' in sound;
        if (NULL_IS_FINE.has(`${sound.kind} ${name}`) && !noService) continue;
        for (const who of EVERYBODY) {
          const label = `${action} ${name} ${JSON.stringify(who)}`;
          const changes: ObjectChange[] = [
            { before: 'new', after: bad }, { before: bad, after: 'deleted' }, { before: sound, after: bad }, { before: bad, after: sound }, { before: bad, after: bad },
          ];
          for (const change of changes) {
            assertChange(who, action, change, false, label);
            assert.equal(tokenCanChange(token, scope, action, 0, change, who), false, label);
            refused++;
          }
          if (property === 'checkEnvIds') continue; // Not asked for by the view.
          assert.deepEqual(objectView(who, bad as ViewedObject, COMPANY), HIDDEN, label);
          for (const reads of ['metrics:read', 'incidents:read']) assert.deepEqual(tokenObjectView(token, reads, 0, bad as ViewedObject, COMPANY, who), HIDDEN, label);
        }
      }
    }
    for (const who of EVERYBODY) {
      assertChange(who, action, { before: sound, after: sound }, true, `${action} ${JSON.stringify(who)}`);
      assertChange(who, action, { before: 'new', after: sound }, true, `${action} ${JSON.stringify(who)}`);
    }
  }
  assert.ok(refused > 2000, String(refused));
});

test('B1: a service without rows is in no environment: closed to limited subjects, sound for the others', () => {
  const dev = limited('engineer', ['dev']);
  assert.deepEqual(objectView(dev, service([]), COMPANY), HIDDEN);
  assert.equal(canChange(dev, 'services.manage', { before: service([]), after: service(['dev']) }), false);
  assert.equal(canChange(all('admin'), 'services.manage', { before: service([]), after: service(['dev']) }), true);
  for (const object of [check(null, []), check(['dev'], [])]) {
    assert.deepEqual(objectView(dev, object, COMPANY), HIDDEN);
    assert.equal(canChange(dev, 'checks.manage', { before: 'new', after: object }), false);
    assert.equal(canChange(dev, 'checks.manage', { before: check(['dev'], ['dev']), after: object }), false);
  }
  for (const object of [incidentOf(['dev'], [])]) assert.equal(canChange(dev, 'incidents.create', { before: 'new', after: object }), false);
  assert.equal(canChange(dev, 'deploys.mark', { before: 'new', after: deploy(['dev'], []) }), false);
});

test('B1: an incident without a service says so, and nothing else may', () => {
  const dev = limited('engineer', ['dev']);
  assert.equal(canChange(dev, 'incidents.create', { before: 'new', after: incident(['dev']) }), true);
  assert.equal(canChange(dev, 'incidents.create', { before: 'new', after: incident(['dev', 'prod']) }), false);
  assert.deepEqual(objectView(dev, incident(['dev', 'prod']), COMPANY), shown('dev'));
  for (const who of EVERYBODY) {
    // There is no service to take the environments from.
    const nowhere = { kind: 'incident', envIds: null, service: 'none' } as unknown as ChangedObject;
    assert.equal(canChange(who, 'incidents.create', { before: 'new', after: nowhere }), false);
    assert.deepEqual(objectView(who, nowhere as ViewedObject, COMPANY), HIDDEN);
    for (const [action, kind] of [['checks.manage', 'check'], ['deploys.mark', 'deploy']] as const) {
      for (const rest of [{ service: 'none' }, { service: 'none', serviceEnvIds: ['dev'] }, { serviceEnvIds: 'none' }]) {
        const object = { kind, envIds: ['dev'], ...rest } as unknown as ChangedObject;
        assert.equal(canChange(who, action, { before: 'new', after: object }), false, kind);
        assert.deepEqual(objectView(who, object as ViewedObject, COMPANY), HIDDEN, kind);
      }
    }
    // Both a service and none, or a service that is not known.
    for (const rest of [{ service: 'none', serviceEnvIds: ['dev'] }, { service: 'none', serviceEnvIds: ['prod'] }, { service: 'none', serviceEnvIds: null }, { service: 'none', serviceEnvIds: undefined }, { service: null }, { service: undefined }, { service: 'x', serviceEnvIds: ['dev'] }, { service: undefined, serviceEnvIds: ['dev'] }, {}]) {
      const object = { kind: 'incident', envIds: ['dev'], ...rest } as unknown as ChangedObject;
      assert.equal(canChange(who, 'incidents.create', { before: 'new', after: object }), false, JSON.stringify(rest));
      assert.deepEqual(objectView(who, object as ViewedObject, COMPANY), HIDDEN, JSON.stringify(rest));
    }
    // An empty list of its own is a list of nothing, for everybody.
    assert.equal(canChange(who, 'incidents.create', { before: 'new', after: incident([]) }), false);
  }
});

// The four transitions of an object of one kind, in the order of the rows of `TRANSITIONS`.
const transitions = (kind: ObjectKind): [string, ObjectChange][] => [
  ['new -> object', { before: 'new', after: IN_DEV[kind] }],
  ['object -> object', { before: IN_DEV[kind], after: IN_DEV[kind] }],
  ['object -> deleted', { before: IN_DEV[kind], after: 'deleted' }],
  ['new -> deleted', { before: 'new', after: 'deleted' }],
];
// Written out row by row (independent of `FLOW` above and of the table of the implementation).
const TRANSITIONS: Record<string, readonly boolean[]> = {
  'incidents.create': [true, false, false, false], 'deploys.mark': [true, false, false, false],
  'incidents.ack': [false, true, false, false], 'incidents.escalate': [false, true, false, false], 'incidents.resolve': [false, true, false, false],
  'incidents.note': [false, true, false, false], 'postmortems.manage': [false, true, false, false],
  'services.manage': [true, true, true, false], 'checks.manage': [true, true, true, false], 'checks.test': [true, false, false, false], 'rules.manage': [true, true, true, false],
};

test('T-108: a transition table per action, exactly', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...IN_ENVIRONMENTS].sort());
  for (const subject of [all('owner'), all('engineer'), limited('engineer', ['dev'])]) {
    for (const [action, row] of Object.entries(TRANSITIONS)) {
      transitions(KIND_OF[action] as ObjectKind).forEach(([name, change], i) => assert.equal(canChange(subject, action, change), row[i], `${action} ${name}`));
    }
  }
});

test('T-129 I1: checks.test runs an unsaved draft: new -> draft only, every environment in the company and the service', () => {
  const token: TokenSubject = { scopes: ['checks:write'], envScope: null, expiresAt: null };
  // A person and a token of an unlimited admin are asked the same.
  const asks = (who: Subject, change: ObjectChange): boolean[] => [canChange(who, 'checks.test', change), tokenCanChange(token, 'checks:write', 'checks.test', 0, change, who)];
  const admin = all('admin');
  // Inside the company: a draft of a stored service, a wizard draft without a service yet (serviceEnvIds = [env_id]),
  // and a stored check tested the same way.
  for (const draft of [check(['dev'], ['dev', 'prod']), check(['dev'], ['dev']), check(['prod'], ['prod'])]) {
    assert.deepEqual(asks(admin, { before: 'new', after: draft }), [true, true], JSON.stringify(draft));
  }
  // The env_id of another company: refused also without a limit (cross-tenant run through the agent of that company).
  for (const draft of [check(['foreign'], ['foreign']), check(['foreign'], ['dev', 'foreign']), check(['dev'], ['dev', 'foreign']), check(['dev', 'foreign'], ['dev', 'foreign']), check(null, ['foreign'])]) {
    assert.deepEqual(asks(admin, { before: 'new', after: draft }), [false, false], JSON.stringify(draft));
    // The draft passed on both sides would make its environments "known": a stored `before` is refused, whatever it is.
    assert.deepEqual(asks(admin, { before: draft, after: draft }), [false, false], JSON.stringify(draft));
  }
  // An environment the service is not in (T1).
  assert.deepEqual(asks(admin, { before: 'new', after: check(['prod'], ['dev']) }), [false, false]);
  const stored = check(['dev'], ['dev']);
  for (const who of [all('owner'), admin, all('engineer'), limited('engineer', ['dev'])]) {
    assert.deepEqual(asks(who, { before: 'new', after: stored }), [true, true], JSON.stringify(who));
    for (const change of [{ before: stored, after: stored }, { before: stored, after: check(['dev'], ['dev', 'prod']) }, { before: stored, after: 'deleted' }, { before: 'new', after: 'deleted' }] as ObjectChange[]) {
      assert.deepEqual(asks(who, change), [false, false], `${JSON.stringify(who)} ${JSON.stringify(change)}`);
    }
  }
  // A limited subject tests only in its environments.
  const dev = limited('engineer', ['dev']);
  assert.deepEqual(asks(dev, { before: 'new', after: check(['prod'], ['prod']) }), [false, false]);
  assert.deepEqual(asks(dev, { before: 'new', after: check(['dev'], ['dev', 'prod']) }), [true, true]);
  assert.deepEqual(asks(all('viewer'), { before: 'new', after: stored }), [false, false]);
});

test('T-108: an incident has an environment list of its own, it does not take that of the service', () => {
  const dev = limited('engineer', ['dev']);
  for (const who of [dev, all('admin'), all('owner')]) {
    const inherits = { kind: 'incident', envIds: null, serviceEnvIds: ['dev'] } as unknown as ChangedObject;
    assert.equal(canChange(who, 'incidents.create', { before: 'new', after: inherits }), false);
    assert.equal(canChange(who, 'incidents.ack', { before: incidentOf(['dev'], ['dev']), after: inherits }), false);
    assert.equal(canChange(who, 'incidents.ack', { before: inherits, after: incidentOf(['dev'], ['dev']) }), false);
    assert.deepEqual(objectView(who, inherits as ViewedObject, COMPANY), HIDDEN);
    // a check still may
    assert.equal(canChange(who, 'checks.manage', { before: 'new', after: check(null, ['dev']) }), true);
  }
});

test('T-108: an incident keeps its service: it is not moved between "of a service" and "without a service"', () => {
  for (const who of [limited('engineer', ['dev']), all('admin'), all('owner')]) {
    for (const action of ['incidents.ack', 'incidents.escalate', 'incidents.resolve', 'incidents.note', 'postmortems.manage']) {
      const withService = incidentOf(['dev'], ['dev']);
      const without = incident(['dev']);
      assert.equal(canChange(who, action, { before: withService, after: without }), false, `${action} loses it`);
      assert.equal(canChange(who, action, { before: without, after: withService }), false, `${action} gains one`);
      assert.equal(canChange(who, action, { before: withService, after: withService }), true, action);
      assert.equal(canChange(who, action, { before: without, after: without }), true, action);
    }
  }
});

test('T-108: the list of an object is read once (a getter that answers differently the second time gains nothing)', () => {
  const dev = limited('engineer', ['dev']);
  for (const kind of ['check', 'rule'] as const) {
    const reads: string[] = [];
    let n = 0;
    const object = {
      kind,
      // first read: null (taken over from the service); every later read: a list outside the scope
      get envIds() { reads.push('envIds'); return n++ === 0 ? null : ['prod']; },
      serviceEnvIds: ['dev'],
    } as unknown as ChangedObject;
    const allowed = canChange(dev, kind === 'check' ? 'checks.manage' : 'rules.manage', { before: 'new', after: object });
    assert.equal(reads.length <= 1, true, `${kind}: ${reads.length} reads`);
    // the rule of every environment is closed to a limited subject; a check that takes over the list is a dev check
    assert.equal(allowed, kind === 'check', kind);
  }
});

test('B1: a rule of every environment (null) and of none belongs to unlimited subjects', () => {
  for (const who of [limited('engineer', ['dev']), limited('admin', COMPANY), all('engineer'), all('owner')]) {
    const unlimited = who.envScope === null;
    for (const odd of [rule(null), rule([])]) {
      for (const change of [{ before: 'new', after: odd }, { before: odd, after: 'deleted' }, { before: odd, after: odd }, { before: rule(['dev']), after: odd }, { before: odd, after: rule(['dev']) }] as ObjectChange[]) {
        assert.equal(canChange(who, 'rules.manage', change), unlimited, JSON.stringify([who, change]));
      }
    }
  }
});

test('B1: an object that was not loaded does not pass for a new or a deleted one', () => {
  const sound = check(['dev'], ['dev']);
  const token: TokenSubject = { scopes: ['checks:write'], envScope: null, expiresAt: null };
  const odd = [null, undefined, '', 'deleted', 'none', 0, false, {}, []];
  for (const who of EVERYBODY) {
    const ask = (change: unknown) => [canChange(who, 'checks.manage', change as ObjectChange), tokenCanChange(token, 'checks:write', 'checks.manage', 0, change as ObjectChange, who)];
    for (const value of odd) {
      assert.deepEqual(ask({ before: value, after: sound }), [false, false], JSON.stringify(value));
      assert.deepEqual(ask({ before: value, after: 'deleted' }), [false, false], JSON.stringify(value));
    }
    for (const value of [...odd.filter((x) => x !== 'deleted'), 'new']) {
      assert.deepEqual(ask({ before: sound, after: value }), [false, false], JSON.stringify(value));
      assert.deepEqual(ask({ before: 'new', after: value }), [false, false], JSON.stringify(value));
    }
    for (const change of [{}, { before: sound }, { after: sound }, { before: 'new', after: 'deleted' }]) assert.deepEqual(ask(change), [false, false], JSON.stringify(change));
    assert.deepEqual(ask({ before: 'new', after: sound }), [true, true]);
    assert.deepEqual(ask({ before: sound, after: 'deleted' }), [true, true]);
  }
});

test('B1: the other inputs where a missing value must not widen: scopes, memberships, contexts', () => {
  const nothing = [undefined, '', 0, false, {}, 'all', 'dev', new Set(['dev'])] as unknown as EnvScope[];
  const change: ObjectChange = { before: 'new', after: check(['dev'], ['dev']) };
  for (const envScope of nothing) {
    const subject = { role: 'admin', envScope };
    const token: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope, expiresAt: null };
    for (const action of ACTIONS) assert.equal(can(subject, action, { envIds: ['dev'], companyEnvIds: COMPANY }), false, action);
    assert.equal(canChange(subject, 'checks.manage', change), false);
    assert.deepEqual(objectView(subject, service(['dev']), COMPANY), HIDDEN);
    assert.deepEqual(visibleEnvironmentIds(subject, COMPANY), []);
    assert.equal(tokenCan(token, 'checks:write', 0, envs('dev'), all('admin')), false);
    assert.equal(tokenCanChange(token, 'checks:write', 'checks.manage', 0, change, all('admin')), false);
    assert.equal(tokenCanChange({ ...token, envScope: null }, 'checks:write', 'checks.manage', 0, change, subject), false);
    assert.deepEqual(validateInvite(all('admin'), 'viewer', envScope, null), ['env_scope_invalid']);
    assert.deepEqual(validateMemberUpdate(all('admin'), all('viewer'), 'viewer', envScope, 1), ['env_scope_invalid']);
    assert.deepEqual(validateTokenGrant(all('admin'), ['metrics:read'], envScope, null, 0), [{ code: 'env_scope_invalid' }]);
    assert.deepEqual(validateInviteAcceptance({ role: 'viewer', envScope, expiresAt: 10, acceptedAt: null }, null, 0, all('admin')), ['env_scope_invalid']);
    assert.ok(validateOwnershipTransfer(all('owner'), { role: 'admin', envScope }, false).includes('transfer_target_limited'));
  }
  // A left join that found no membership: the role is NULL together with the scope.
  for (const role of [null, undefined] as unknown as string[]) {
    const absent = { role, envScope: null };
    for (const action of ACTIONS) assert.equal(can(absent, action, { envIds: ['dev'], companyEnvIds: COMPANY }), false, action);
    assert.deepEqual(objectView(absent, service(['dev']), COMPANY), HIDDEN);
    assert.deepEqual(visibleEnvironmentIds(absent, COMPANY), []);
    assert.equal(canChange(absent, 'checks.manage', change), false);
    assert.deepEqual(tokenRights({ scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null }, absent), { scopes: [], envScope: [] });
    assert.deepEqual(validateMemberLeave(absent, 2), ['target_role_invalid']);
    assert.deepEqual(validateMemberRemoval(all('admin'), absent, false, 1), ['target_role_invalid']);
    assert.deepEqual(validateInviteAcceptance({ role: 'viewer', envScope: null, expiresAt: 10, acceptedAt: null }, null, 0, absent), ['inviter_lost_rights']);
  }
  // A context that was not filled in.
  for (const ctx of [undefined, {}, { envIds: undefined, companyEnvIds: undefined }, { envIds: null, companyEnvIds: null }] as unknown as { envIds?: string[] }[]) {
    for (const action of ACTIONS) assert.equal(can(limited('admin', ['dev']), action, ctx), SELF.includes(action), action);
  }
  // Times and flags of a token and an invite.
  for (const expiresAt of [undefined, '', 0, false, NaN] as unknown as number[]) {
    assert.equal(tokenCan({ scopes: ['metrics:read'], envScope: null, expiresAt }, 'metrics:read', 1, {}, all('admin')), false);
    assert.notEqual(inviteStatus({ expiresAt, acceptedAt: null }, 1), 'valid');
  }
  for (const expiresAt of [null] as unknown as number[]) assert.notEqual(inviteStatus({ expiresAt, acceptedAt: null }, 1), 'valid');
});

// The types refuse the same. Checked by the compiler: an assignment that starts to be accepted makes a line below an error.
type Accepts<T, V> = V extends T ? true : false;
type List = readonly string[];
const REFUSED: [
  Accepts<ViewedObject, { kind: 'service'; envIds: null }>,
  Accepts<ViewedObject, { kind: 'service'; envIds: undefined }>,
  Accepts<ViewedObject, { kind: 'service' }>,
  Accepts<ViewedObject, { kind: 'service'; envIds?: List }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: null; serviceEnvIds: null }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: List; serviceEnvIds: undefined }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: List }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: List; serviceEnvIds?: List }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: List; service: 'none' }>,
  Accepts<ViewedObject, { kind: 'check'; serviceEnvIds: List }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: null; service: 'none' }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: List; serviceEnvIds: null }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: List }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: null; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: null; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'service'; envIds: null; checkEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'service'; envIds: List; checkEnvIds: null }>,
  Accepts<ChangedObject, { kind: 'service'; envIds: List }>,
  Accepts<ChangedObject, { kind: 'service'; envIds: List; checkEnvIds?: List }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List; serviceEnvIds: null }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List; service: 'none' }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: List; serviceEnvIds: null }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: null; service: 'none' }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: List }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: null; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: List; serviceEnvIds: null }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: List; service: 'none' }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: List }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: List; serviceEnvIds?: List }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: List; service?: 'none' }>,
  Accepts<ViewedObject, { kind: 'check'; envIds?: List; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List; serviceEnvIds?: List }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List; serviceEnvIds: List | null }>,
  Accepts<ChangedObject, { kind: 'check'; envIds?: List; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: List; serviceEnvIds?: List }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: List; service?: 'none' }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: List; serviceEnvIds?: List }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds?: List; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'service'; envIds?: List; checkEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'rule'; envIds?: List }>,
  Accepts<ChangedObject, { kind: 'rule' }>,
  Accepts<ChangedObject, { kind: 'rule'; envIds: undefined }>,
  Accepts<ObjectChange['before'], null>,
  Accepts<ObjectChange['before'], undefined>,
  Accepts<ObjectChange['before'], 'deleted'>,
  Accepts<ObjectChange['after'], null>,
  Accepts<ObjectChange['after'], undefined>,
  Accepts<ObjectChange['after'], 'new'>,
  Accepts<ObjectChange, { after: 'deleted' }>,
  Accepts<ObjectChange, { before: 'new' }>,
  Accepts<EnvScope, undefined>,
  Accepts<Subject, { role: string }>,
  Accepts<Subject, { role: string; envScope?: List }>,
  Accepts<Subject, { role: null; envScope: null }>,
  Accepts<TokenSubject, { scopes: List; envScope: null }>,
  Accepts<TokenSubject, { scopes: List; expiresAt: null }>,
  Accepts<Parameters<typeof objectView>[2], undefined>,
  Accepts<Parameters<typeof objectView>[2], null>,
  Accepts<Parameters<typeof canChangeIn>[3], undefined>,
  Accepts<Parameters<typeof canChangeIn>[3], null>,
  Accepts<Parameters<typeof canChangeIn>['length'], 3>,
  Accepts<Parameters<typeof tokenCanChangeIn>['length'], 6>,
  Accepts<Parameters<typeof tokenObjectView>['length'], 5>,
  Accepts<Parameters<typeof validateInviteAcceptance>['length'], 3>,
] = [
  false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false,
  false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false,
  false, false, false, false, false, false, false, false, false, false, false,
  false, false, false, false, false, false, false, false, false, false, false, false, false, false,
];
// And they accept what they should: otherwise everything above would be refused for some other reason.
const ACCEPTED: [
  Accepts<ViewedObject, { kind: 'service'; envIds: List }>,
  Accepts<ViewedObject, { kind: 'check'; envIds: null; serviceEnvIds: List }>,
  Accepts<ViewedObject, { kind: 'incident'; envIds: List; service: 'none' }>,
  Accepts<ChangedObject, { kind: 'service'; envIds: List; checkEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: List; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'check'; envIds: null; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'incident'; envIds: List; service: 'none' }>,
  Accepts<ChangedObject, { kind: 'deploy'; envIds: List; serviceEnvIds: List }>,
  Accepts<ChangedObject, { kind: 'rule'; envIds: null }>,
  Accepts<ObjectChange['before'], 'new'>,
  Accepts<ObjectChange['after'], 'deleted'>,
] = [true, true, true, true, true, true, true, true, true, true, true];

test('B1: the types refuse a missing list, checked by the compiler (tsc on the tests of this package)', () => {
  assert.ok(REFUSED.every((accepted) => !accepted) && ACCEPTED.every((accepted) => accepted));
});

// ---- T2: environments of the company ----

test('T2: environments that are new in a change belong to the company, those that were there may be gone', () => {
  const inCompany = (s: Subject, action: string, before: ObjectChange['before'], after: ObjectChange['after'], company: readonly string[] = COMPANY) => canChangeIn(s, action, { before, after }, company);
  for (const subject of [all('owner'), all('engineer'), limited('engineer', ['foreign', 'dev'])]) {
    assert.equal(inCompany(subject, 'services.manage', 'new', service(['foreign'])), false);
    assert.equal(inCompany(subject, 'services.manage', 'new', service(['dev', 'foreign'])), false);
    assert.equal(inCompany(subject, 'services.manage', service(['dev']), service(['dev', 'foreign'])), false);
    assert.equal(inCompany(subject, 'services.manage', 'new', service(['dev'], ['foreign'])), false);
    for (const [action, make] of IN_SERVICE) {
      assert.equal(inCompany(subject, action, 'new', make(['foreign'], ['foreign'])), false, action);
      assert.equal(inCompany(subject, action, 'new', make(['foreign'], ['foreign', 'dev'])), false, action);
      assert.equal(inCompany(subject, action, 'new', make(null, ['foreign'])), false, action);
      // The service of another company, with an environment of one's own in the list.
      assert.equal(inCompany(subject, action, 'new', make(['dev'], ['dev', 'foreign'])), false, action);
    }
    assert.equal(inCompany(subject, 'rules.manage', 'new', rule(['foreign'])), false);
  }
  // Repair: an environment that was deleted is taken out, kept or deleted with the object by an unlimited subject.
  const gone = service(['dev', 'gone']);
  assert.equal(inCompany(all('admin'), 'incidents.create', 'new', incident(['foreign'])), false);
  for (const after of [service(['dev']), gone, service(['gone', 'dev', 'prod']), 'deleted' as const]) {
    assert.equal(inCompany(all('admin'), 'services.manage', gone, after), true, JSON.stringify(after));
    // Not by a limited one, even with the deleted environment in the scope.
    assert.equal(inCompany(limited('admin', ['dev', 'gone', 'prod']), 'services.manage', gone, after), false, JSON.stringify(after));
  }
  assert.equal(inCompany(all('admin'), 'services.manage', gone, service(['dev', 'gone', 'other'])), false);
  assert.equal(inCompany(all('admin'), 'checks.manage', check(['gone'], ['dev', 'gone']), check(['dev'], ['dev', 'gone'])), true);
  assert.equal(inCompany(all('admin'), 'incidents.resolve', incidentOf(['gone'], ['gone']), incidentOf(['gone'], ['gone'])), true);
  // A scope that no longer exists changes nothing.
  assert.equal(inCompany(limited('engineer', ['dev']), 'services.manage', service(['dev']), service(['dev']), ['prod']), false);
  // Nobody is let through when the environments of the company are not known.
  for (const company of [undefined, null, 'dev', {}, [1], new Array<string>(1)] as unknown as string[][]) {
    for (const subject of [all('owner'), limited('engineer', ['dev'])]) {
      assert.equal(canChangeIn(subject, 'services.manage', { before: service(['dev']), after: service(['dev']) }, company), false, JSON.stringify(company));
    }
    assert.equal(tokenCanChangeIn({ scopes: ['services:write'], envScope: null, expiresAt: null }, 'services:write', 'services.manage', 0, { before: service(['dev']), after: service(['dev']) }, company, all('admin')), false);
  }
  assert.equal(inCompany(all('owner'), 'services.manage', 'new', service([]), []), true);
  assert.equal(inCompany(limited('engineer', ['dev']), 'services.manage', 'new', service(['dev']), []), false);
});

test('T2: invites, members and tokens are limited to environments of the company', () => {
  const admin = all('admin');
  const lists = [undefined, null, 'dev', {}, [1], ['dev', 1], ['dev', ''], new Array<string>(1), []] as unknown as string[][];
  const unknown = ['env_scope_unknown'];
  for (const scope of [['foreign'], ['dev', 'foreign']]) {
    assert.deepEqual(validateInvite(admin, 'viewer', scope, null), unknown);
    assert.deepEqual(validateMemberUpdate(admin, all('viewer'), 'viewer', scope, 1), unknown);
    assert.deepEqual(validateMemberUpdate(admin, limited('viewer', ['dev']), 'viewer', scope, 1), unknown);
    assert.deepEqual(validateTokenGrant(admin, ['metrics:read'], scope, null, 0), [{ code: 'env_scope_unknown' }]);
  }
  for (const company of lists) {
    assert.deepEqual(validateInviteIn(admin, 'viewer', ['dev'], null, company), unknown);
    assert.deepEqual(validateMemberUpdateIn(admin, all('viewer'), 'viewer', ['dev'], 1, company), unknown);
    assert.deepEqual(validateTokenGrantIn(admin, ['metrics:read'], ['dev'], null, 0, company), [{ code: 'env_scope_unknown' }]);
    // Without a limit there is nothing to look up.
    assert.deepEqual(validateInviteIn(admin, 'viewer', null, null, company), []);
    assert.deepEqual(validateMemberUpdateIn(admin, all('viewer'), 'engineer', null, 1, company), []);
    assert.deepEqual(validateTokenGrantIn(admin, ['metrics:read'], null, null, 0, company), []);
  }
  for (const scope of [['dev'], ['prod', 'dev', 'stage'], ['dev', 'dev']]) {
    assert.deepEqual(validateInvite(admin, 'viewer', scope, null), []);
    assert.deepEqual(validateMemberUpdate(admin, all('viewer'), 'viewer', scope, 1), []);
    assert.deepEqual(validateTokenGrant(admin, ['metrics:read'], scope, null, 0), []);
  }
  // A member whose environment was deleted can still be changed and repaired, not widened into another unknown one.
  const stale = limited('viewer', ['gone', 'dev']);
  for (const scope of [['gone', 'dev'], ['gone'], ['dev'], ['dev', 'gone', 'prod']]) assert.deepEqual(validateMemberUpdate(admin, stale, 'engineer', scope, 1), [], scope.join());
  assert.deepEqual(validateMemberUpdate(admin, stale, 'engineer', ['gone', 'foreign'], 1), unknown);
  for (const kept of [undefined, 'foreign', { includes: () => true }] as unknown as EnvScope[]) {
    assert.deepEqual(validateMemberUpdate(admin, { role: 'viewer', envScope: kept }, 'viewer', ['foreign'], 1), unknown);
  }
});

test('T5: shared answers and lists cannot be changed by whoever gets them', () => {
  const none = objectView(all('ghost'), service(['dev']), COMPANY);
  const rights = tokenRights({ scopes: ['metrics:read'], envScope: null, expiresAt: null }, null);
  for (const value of [none, none.envIds, rights, rights.scopes, rights.envScope, ROLES, ACTIONS, TOKEN_SCOPES, INVITE_ROLES]) assert.equal(Object.isFrozen(value), true);
  assert.throws(() => (none.envIds as string[]).push('prod'), TypeError);
  assert.throws(() => (rights.scopes as string[]).push('services:write'), TypeError);
  assert.deepEqual(objectView(all('ghost'), service(['dev']), COMPANY), HIDDEN);
});

test('Q-39 16: org.leave is the own membership: every valid scope may, limited, empty or gone; malformed scopes and limited owners may not', () => {
  for (const role of ['admin', 'engineer', 'viewer']) {
    for (const scope of [null, ['dev'], ['gone'], []]) {
      for (const ctx of [{}, envs('prod'), { envIds: 'all' as const }, { companyEnvIds: [] }]) assert.equal(can({ role, envScope: scope }, 'org.leave', ctx), true, `${role} ${JSON.stringify(scope)}`);
    }
  }
  assert.equal(can(all('owner'), 'org.leave'), true);
  assert.equal(can(limited('owner', ['dev']), 'org.leave'), false);
  for (const envScope of [undefined, '', 'all', {}, [''], [1]] as unknown as EnvScope[]) assert.equal(can({ role: 'viewer', envScope }, 'org.leave'), false);
  for (const role of ['', 'ghost', null] as unknown as string[]) assert.equal(can({ role, envScope: null }, 'org.leave'), false);
  assert.equal(actionReach('org.leave'), 'self');
});

test('T-332: me.settings is the own personal settings: every valid scope may, limited, empty or gone; malformed scopes and limited owners may not', () => {
  for (const role of ['admin', 'engineer', 'viewer']) {
    for (const scope of [null, ['dev'], ['gone'], []]) {
      for (const ctx of [{}, envs('prod'), { envIds: 'all' as const }, { companyEnvIds: [] }]) assert.equal(can({ role, envScope: scope }, 'me.settings', ctx), true, `${role} ${JSON.stringify(scope)}`);
    }
  }
  assert.equal(can(all('owner'), 'me.settings'), true);
  assert.equal(can(limited('owner', ['dev']), 'me.settings'), false);
  for (const envScope of [undefined, '', 'all', {}, [''], [1]] as unknown as EnvScope[]) assert.equal(can({ role: 'viewer', envScope }, 'me.settings'), false);
  for (const role of ['', 'ghost', null] as unknown as string[]) assert.equal(can({ role, envScope: null }, 'me.settings'), false);
  assert.equal(actionReach('me.settings'), 'self');
});

test('Q-58, T-469: swaps.accept is for an engineer or above, limited or not, also with an empty or gone scope; never a viewer, a limited owner or a malformed scope', () => {
  for (const role of ['admin', 'engineer']) {
    for (const scope of [null, ['dev'], ['gone'], []]) {
      for (const ctx of [{}, envs('prod'), { envIds: 'all' as const }, { companyEnvIds: [] }]) assert.equal(can({ role, envScope: scope }, 'swaps.accept', ctx), true, `${role} ${JSON.stringify(scope)}`);
    }
  }
  assert.equal(can(all('owner'), 'swaps.accept'), true);
  assert.equal(can(limited('owner', ['dev']), 'swaps.accept'), false);
  for (const scope of [null, ['dev']]) assert.equal(can({ role: 'viewer', envScope: scope }, 'swaps.accept', { envIds: 'all' }), false, JSON.stringify(scope));
  for (const envScope of [undefined, '', 'all', {}, [''], [1]] as unknown as EnvScope[]) assert.equal(can({ role: 'engineer', envScope }, 'swaps.accept'), false);
  for (const role of ['', 'ghost', null] as unknown as string[]) assert.equal(can({ role, envScope: null }, 'swaps.accept'), false);
  assert.equal(actionReach('swaps.accept'), 'self');
  // Asking for a swap stays company-wide: a limited member still may not.
  assert.equal(can(limited('engineer', ['dev']), 'schedules.manage', envs('dev')), false);
});

test('a limited member never gets org-level actions', () => {
  for (const action of ['members.manage', 'tokens.manage', 'secrets.manage', 'org.delete'] as const) {
    assert.equal(can(limited('admin', ['dev']), action, envs('dev')), false, action);
  }
});

test('an owner with a limited scope is corrupt data and gets nothing', () => {
  for (const action of ACTIONS) assert.equal(can(limited('owner', ['dev']), action, envs('dev')), false, action);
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
    for (const creator of [creatorOk, limited('admin', ['prod'])] as Creator[]) {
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

const TOKEN_CHANGES: Record<TokenScope, ObjectKind | null> = {
  'deploys:write': 'deploy', 'incidents:read': null, 'incidents:write': 'incident', 'services:write': 'service', 'checks:write': 'check',
  'heartbeat:write': null, 'metrics:read': null,
};
const TOKEN_SHOWS: Record<TokenScope, readonly string[]> = {
  'deploys:write': [], 'incidents:read': ['incident'], 'incidents:write': [], 'services:write': ['service'], 'checks:write': ['check', 'service'], 'heartbeat:write': [],
  'metrics:read': ['service', 'check'],
};
// The scopes a viewer may hold in person: a token whose creator is a viewer keeps only these.
const VIEWER_SCOPES: readonly TokenScope[] = ['incidents:read', 'metrics:read'];
const make: Record<ObjectKind, (ids: readonly string[]) => ChangedObject> = {
  service, rule, incident, check: (ids) => check(ids, COMPANY), deploy: (ids) => deploy(ids, COMPANY),
};
const viewable: Record<string, (ids: readonly string[]) => ViewedObject> = { service, incident, check: (ids) => check(ids, COMPANY) };

test('T4: a token scope is about its own kind of object and about nothing else', () => {
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  for (const scope of TOKEN_SCOPES) {
    for (const creator of [all('admin'), limited('admin', ['dev'])]) {
      for (const kind of KINDS) {
        const object = IN_DEV[kind];
        for (const action of IN_ENVIRONMENTS) {
          // The scope and the action are both about this kind; each change is one the action makes.
          const own = TOKEN_CHANGES[scope] === kind && KIND_OF[action] === kind;
          const label = `${scope} ${action} ${kind}`;
          if (FLOW[action] === 'create') {
            assert.equal(tokenCanChange(t, scope, action, 0, { before: 'new', after: object }, creator), own, label);
            continue;
          }
          assert.equal(tokenCanChange(t, scope, action, 0, { before: object, after: object }, creator), own, label);
          for (const other of KINDS.filter((k) => k !== kind)) {
            assert.equal(tokenCanChange(t, scope, action, 0, { before: object, after: IN_DEV[other] }, creator), false, `${label} ${other}`);
          }
        }
        assert.equal(tokenObjectView(t, scope, 0, object as ViewedObject, COMPANY, creator).visible, TOKEN_SHOWS[scope].includes(kind), `${scope} ${kind}`);
      }
      assert.deepEqual(tokenObjectView(t, scope, 0, { kind: 'agent', envIds: ['dev'] } as unknown as ViewedObject, COMPANY, creator), HIDDEN, scope);
    }
  }
});

test('Q-51: a token sees and changes by the same rules, within the intersection with its creator', () => {
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: ['dev', 'stage'], expiresAt: 1000 };
  const creator = limited('engineer', ['dev', 'prod']); // together: dev only
  for (const scope of TOKEN_SCOPES) {
    const others = { ...t, scopes: TOKEN_SCOPES.filter((x) => x !== scope) };
    for (const kind of TOKEN_SHOWS[scope]) {
      const of = viewable[kind] ?? service;
      const see = (ids: readonly string[], who: Creator, token = t, now = 999) => tokenObjectView(token, scope, now, of(ids), COMPANY, who);
      assert.deepEqual(see(COMPANY, creator), shown('dev'), scope);
      assert.deepEqual(see(['dev', 'stage', 'prod'], creator), shown('dev'), scope);
      assert.deepEqual(see(['stage', 'prod'], creator), HIDDEN, scope);
      assert.deepEqual(see(COMPANY, all('owner'), { ...t, envScope: null }), shown('dev', 'stage', 'prod'), scope);
      assert.deepEqual(see(['dev'], all('viewer')), VIEWER_SCOPES.includes(scope) ? shown('dev') : HIDDEN, scope);
      assert.deepEqual(see(['dev'], all('engineer')), shown('dev'), scope);
      for (const who of [null, undefined as unknown as null, all('ghost'), limited('owner', ['dev']), limited('engineer', []), limited('engineer', ['prod'])]) assert.deepEqual(see(['dev'], who), HIDDEN, scope);
      for (const now of [1000, NaN, Infinity]) assert.deepEqual(see(['dev'], all('admin'), t, now), HIDDEN, scope);
      assert.deepEqual(see(['dev'], all('admin'), others), HIDDEN, scope);
    }
    const kind = TOKEN_CHANGES[scope];
    if (kind === null) continue;
    const of = make[kind];
    type End = readonly string[] | 'none';
    const sides = (before: End, after: End): ObjectChange => ({ before: before === 'none' ? 'new' : of(before), after: after === 'none' ? 'deleted' : of(after) });
    // The environments decide, the transition of the action may only take it away (as in `assertChange`).
    for (const action of IN_ENVIRONMENTS.filter((a) => KIND_OF[a] === kind)) {
      const label = `${scope} ${action}`;
      const change = (before: End, after: End, who: Creator, token = t, now = 999) => tokenCanChange(token, scope, action, now, sides(before, after), who);
      const allowed = (before: End, after: End) => flowOk(action, sides(before, after));
      assert.equal(change(['dev'], ['dev'], creator), allowed(['dev'], ['dev']), label);
      assert.equal(change('none', ['dev'], creator), allowed('none', ['dev']), label);
      assert.equal(change(['dev'], 'none', creator), allowed(['dev'], 'none'), label);
      for (const [before, after] of [[['dev'], ['dev', 'stage']], [['dev', 'stage'], ['dev']], [['dev'], COMPANY], [COMPANY, ['dev']], [['dev'], []], ['none', 'none'], ['none', ['prod']], ['none', ['stage']]] as const) {
        assert.equal(change(before, after, creator), false, `${label} ${JSON.stringify([before, after])}`);
      }
      assert.equal(change(['dev', 'stage'], ['dev', 'stage'], all('admin')), allowed(['dev'], ['dev']), label);
      assert.equal(change('none', ['dev', 'stage'], all('admin')), allowed('none', ['dev']), label);
      assert.equal(change(COMPANY, ['dev'], all('admin'), { ...t, envScope: null }), allowed(['dev'], ['dev']), label);
      assert.equal(change('none', ['foreign'], all('admin'), { ...t, envScope: null }), false, label);
      // A change the action does make, so that a refusal below comes from the creator, the time or the scopes.
      const [before, after]: [End, End] = FLOW[action] === 'create' ? ['none', ['dev']] : [['dev'], ['dev']];
      assert.equal(change(before, after, creator), true, label);
      for (const who of [null, undefined as unknown as null, all('ghost'), all('viewer'), limited('owner', ['dev']), limited('engineer', []), limited('engineer', ['prod'])]) assert.equal(change(before, after, who), false, label);
      for (const now of [1000, NaN, Infinity]) assert.equal(change(before, after, all('admin'), t, now), false, label);
      assert.equal(change(before, after, all('admin'), others), false, label);
    }
  }
  // T1 through a token.
  const checks = (before: ObjectChange['before'], after: ObjectChange['after']) => tokenCanChange(t, 'checks:write', 'checks.manage', 0, { before, after }, all('admin'));
  assert.equal(checks('new', check(['dev'], ['prod'])), false);
  assert.equal(checks(check(['dev'], ['dev']), check(['dev'], ['prod'])), false);
  assert.equal(checks('new', check(['dev'], ['dev'])), true);
  // tokenCan does not let a part through as if it were the whole.
  assert.equal(tokenCan(t, 'incidents:read', 0, envs('dev', 'prod'), all('admin')), false);
  for (const scope of ['made:up', '', 'constructor']) {
    assert.deepEqual(tokenObjectView({ ...t, scopes: [scope] }, scope, 0, service(['dev']), COMPANY, all('admin')), HIDDEN);
    assert.equal(tokenCanChange({ ...t, scopes: [scope] }, scope, 'services.manage', 0, { before: 'new', after: service(['dev']) }, all('admin')), false);
  }
});

test('Q-58, T-178: services:write reads the services it may write, within the environments of the token, and nothing else', () => {
  const t: TokenSubject = { scopes: ['services:write'], envScope: ['dev', 'stage'], expiresAt: 1000 };
  const see = (object: ViewedObject, who: Creator = all('admin'), token: TokenSubject = t, now = 999, scope = 'services:write') =>
    tokenObjectView(token, scope, now, object, COMPANY, who);
  // Within the env scope: only the environments of the token (and of its creator) come back.
  assert.deepEqual(see(service(COMPANY)), shown('dev', 'stage'));
  assert.deepEqual(see(service(['stage', 'prod'])), shown('stage'));
  assert.deepEqual(see(service(['prod'])), HIDDEN);
  assert.deepEqual(see(service([])), HIDDEN);
  assert.deepEqual(see(service(['dev', 'foreign'])), shown('dev'));
  assert.deepEqual(see(service(COMPANY), all('admin'), { ...t, envScope: null }), shown('dev', 'stage', 'prod'));
  // Without a limit a service in no environment yet is seen, as for a person.
  assert.deepEqual(see(service([]), all('admin'), { ...t, envScope: null }), { visible: true, envIds: [] });
  // Expiry: exactly at `expiresAt` it has expired; a malformed time or expiry gives nothing.
  assert.deepEqual(see(service(['dev']), all('admin'), t, 1000), HIDDEN);
  assert.deepEqual(see(service(['dev']), all('admin'), t, 1001), HIDDEN);
  for (const now of [NaN, Infinity, -Infinity]) assert.deepEqual(see(service(['dev']), all('admin'), t, now), HIDDEN, String(now));
  for (const expiresAt of [NaN, '2000' as unknown as number, undefined as unknown as null]) {
    assert.deepEqual(see(service(['dev']), all('admin'), { ...t, expiresAt }), HIDDEN, String(expiresAt));
  }
  // The creator lost the role, the environment or the membership.
  for (const who of [all('viewer'), limited('viewer', ['dev']), null, all('ghost'), limited('owner', ['dev'])]) {
    assert.deepEqual(see(service(['dev']), who), HIDDEN, String(JSON.stringify(who)));
  }
  // Not through `see`: an undefined argument would take its default.
  assert.deepEqual(tokenObjectView(t, 'services:write', 999, service(['dev']), COMPANY, undefined as unknown as null), HIDDEN);
  assert.deepEqual(see(service(['dev', 'stage']), limited('engineer', ['prod'])), HIDDEN);
  assert.deepEqual(see(service(['dev', 'stage']), limited('engineer', [])), HIDDEN);
  assert.deepEqual(see(service(['dev', 'stage']), limited('engineer', ['stage'])), shown('stage'));
  assert.deepEqual(see(service(['dev', 'stage']), all('engineer')), shown('dev', 'stage'));
  // A services:write token sees no check and no incident; a checks:write token sees nothing through services:write (T-481).
  assert.deepEqual(see(check(['dev'], ['dev'])), HIDDEN);
  assert.deepEqual(see(incidentOf(['dev'], ['dev'])), HIDDEN);
  const checksOnly: TokenSubject = { ...t, scopes: ['checks:write'] };
  assert.deepEqual(see(service(['dev']), all('admin'), checksOnly, 999, 'services:write'), HIDDEN);
  assert.deepEqual(see(check(['dev'], ['dev']), all('admin'), checksOnly, 999, 'services:write'), HIDDEN);
  // Reading does not widen writing: the same token changes only what lies wholly in its environments.
  const change = (before: ObjectChange['before'], after: ObjectChange['after']) => tokenCanChange(t, 'services:write', 'services.manage', 999, { before, after }, all('admin'));
  assert.equal(change(service(['stage', 'prod']), service(['stage', 'prod'])), false);
  assert.equal(change(service(['stage']), service(['stage'])), true);
});

test('T-481: checks:write reads the checks it may write and their services, within the environments of the token and its creator', () => {
  const t: TokenSubject = { scopes: ['checks:write'], envScope: ['dev', 'stage'], expiresAt: 1000 };
  const see = (object: ViewedObject, who: Creator = all('admin'), token: TokenSubject = t, now = 999, scope = 'checks:write') =>
    tokenObjectView(token, scope, now, object, COMPANY, who);
  // A check with its own environments and one that follows its service; the service of a check.
  assert.deepEqual(see(check(['dev', 'prod'], COMPANY)), shown('dev'));
  assert.deepEqual(see(check(null, COMPANY)), shown('dev', 'stage'));
  assert.deepEqual(see(check(['prod'], COMPANY)), HIDDEN);
  assert.deepEqual(see(service(['stage', 'prod'])), shown('stage'));
  assert.deepEqual(see(service(['prod'])), HIDDEN);
  assert.deepEqual(see(check(null, COMPANY), all('admin'), { ...t, envScope: null }), shown('dev', 'stage', 'prod'));
  // The creator limited to some environments narrows the token; lost role, environment or membership gives nothing.
  assert.deepEqual(see(check(null, COMPANY), limited('engineer', ['stage', 'prod'])), shown('stage'));
  assert.deepEqual(see(service(COMPANY), limited('engineer', ['stage', 'prod']), { ...t, envScope: null }), shown('stage', 'prod'));
  for (const who of [all('viewer'), limited('viewer', ['dev']), limited('engineer', ['prod']), limited('engineer', []), null, all('ghost'), limited('owner', ['dev'])]) {
    assert.deepEqual(see(check(null, ['dev']), who), HIDDEN, String(JSON.stringify(who)));
    assert.deepEqual(see(service(['dev']), who), HIDDEN, String(JSON.stringify(who)));
  }
  // Expiry: at `expiresAt` the token has expired.
  for (const now of [1000, 1001, NaN]) {
    assert.deepEqual(see(check(null, ['dev']), all('admin'), t, now), HIDDEN, String(now));
    assert.deepEqual(see(service(['dev']), all('admin'), t, now), HIDDEN, String(now));
  }
  // Nothing else: no incident, and a services:write-only token gains no check.
  assert.deepEqual(see(incidentOf(['dev'], ['dev'])), HIDDEN);
  assert.deepEqual(see(check(null, ['dev']), all('admin'), { ...t, scopes: ['services:write'] }, 999, 'services:write'), HIDDEN);
  assert.deepEqual(see(check(null, ['dev']), all('admin'), { ...t, scopes: ['services:write'] }), HIDDEN);
});

test('T-129: a token makes only the transitions of the action it is used for, as a person does', () => {
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  for (const creator of [all('owner'), all('admin'), limited('engineer', ['dev'])]) {
    for (const scope of TOKEN_SCOPES) {
      for (const [action, row] of Object.entries(TRANSITIONS)) {
        const own = TOKEN_CHANGES[scope] === KIND_OF[action];
        transitions(KIND_OF[action] as ObjectKind).forEach(([name, change], i) => {
          assert.equal(tokenCanChange(t, scope, action, 0, change, creator), own && row[i], `${scope} ${action} ${name}`);
        });
      }
    }
  }
});

test('T-129: an incident token deletes no incident, a deploy token rewrites no deploy', () => {
  const admin = all('admin');
  const incidents: TokenSubject = { scopes: ['incidents:write'], envScope: null, expiresAt: null };
  const stored = incidentOf(['dev'], ['dev']);
  for (const action of ['incidents.create', 'incidents.ack', 'incidents.escalate', 'incidents.resolve', 'incidents.note', 'postmortems.manage']) {
    assert.equal(tokenCanChange(incidents, 'incidents:write', action, 0, { before: stored, after: 'deleted' }, admin), false, action);
    assert.equal(tokenCanChange(incidents, 'incidents:write', action, 0, { before: incident(['dev']), after: 'deleted' }, admin), false, action);
  }
  assert.equal(tokenCanChange(incidents, 'incidents:write', 'incidents.create', 0, { before: 'new', after: stored }, admin), true);
  assert.equal(tokenCanChange(incidents, 'incidents:write', 'incidents.create', 0, { before: stored, after: stored }, admin), false);
  assert.equal(tokenCanChange(incidents, 'incidents:write', 'incidents.resolve', 0, { before: 'new', after: stored }, admin), false);
  assert.equal(tokenCanChange(incidents, 'incidents:write', 'incidents.resolve', 0, { before: stored, after: stored }, admin), true);
  const deploys: TokenSubject = { scopes: ['deploys:write'], envScope: null, expiresAt: null };
  const marked = deploy(['dev'], ['dev']);
  assert.equal(tokenCanChange(deploys, 'deploys:write', 'deploys.mark', 0, { before: 'new', after: marked }, admin), true);
  for (const change of [{ before: marked, after: marked }, { before: marked, after: deploy(['prod'], ['prod']) }, { before: marked, after: 'deleted' }, { before: 'new', after: 'deleted' }] as ObjectChange[]) {
    assert.equal(tokenCanChange(deploys, 'deploys:write', 'deploys.mark', 0, change, admin), false, JSON.stringify(change));
  }
  // A test through a token runs a draft, as checks.test of a person does: new -> draft, nothing stored before it, no deletion.
  const checks: TokenSubject = { scopes: ['checks:write'], envScope: null, expiresAt: null };
  const probe = check(['dev'], ['dev']);
  assert.equal(tokenCanChange(checks, 'checks:write', 'checks.test', 0, { before: 'new', after: probe }, admin), true);
  assert.equal(tokenCanChange(checks, 'checks:write', 'checks.test', 0, { before: probe, after: probe }, admin), false);
  assert.equal(tokenCanChange(checks, 'checks:write', 'checks.test', 0, { before: probe, after: 'deleted' }, admin), false);
});

test('T-129 M1: whoever keeps a write scope of a token may do every action of its kind in person', () => {
  // The minimum role of a scope is never below that of an action of its kind: otherwise a token would do what its creator
  // may not, and only the role check inside tokenCanChange would stop it.
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  let pairs = 0;
  for (const scope of TOKEN_SCOPES) {
    const kind = TOKEN_CHANGES[scope];
    if (kind === null) continue;
    const actions = IN_ENVIRONMENTS.filter((action) => KIND_OF[action] === kind);
    assert.ok(actions.length > 0, scope);
    for (const role of ROLES) {
      if (!tokenRights(t, all(role)).scopes.includes(scope)) continue;
      for (const action of actions) {
        assert.equal(can(all(role), action, { envIds: ['dev'] }), true, `${role} keeps ${scope} but may not ${action}`);
        pairs++;
      }
    }
  }
  assert.ok(pairs >= 30, String(pairs));
});

test('T-129: deny by default: an action without a row, of another group or not an action at all', () => {
  const t: TokenSubject = { scopes: [...TOKEN_SCOPES], envScope: null, expiresAt: null };
  const notActions = ['made.up', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'incidents', 'incidents.delete', 'deploys.edit', 'deploys:write', 'checks:write', 'any', 'update', 'create'];
  const odd = [undefined, null, 0, true, {}, [], ['incidents.ack']] as unknown as string[];
  let refused = 0;
  for (const action of [...COMPANY_WIDE, ...SHOWN, ...notActions, ...odd]) {
    for (const scope of TOKEN_SCOPES) {
      for (const kind of KINDS) {
        for (const [name, change] of transitions(kind)) {
          assert.equal(tokenCanChange(t, scope, action, 0, change, all('owner')), false, `${String(action)} ${scope} ${kind} ${name}`);
          refused++;
        }
      }
    }
  }
  assert.ok(refused > 1000, String(refused));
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

const anyInviter = all('admin');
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

test('Q-51: an invite is not usable after its sender lost the right to invite', () => {
  const check = (inviter: { role: string; envScope: EnvScope } | null) => validateInviteAcceptance(stored(), null, 0, inviter);
  assert.deepEqual(check(all('admin')), []);
  assert.deepEqual(check(all('owner')), []);
  for (const inviter of [null, undefined as unknown as null, all('engineer'), all('viewer'), all('ghost'), limited('admin', ['dev']), limited('owner', ['dev']), { role: 'admin', envScope: undefined as unknown as null }]) {
    assert.deepEqual(check(inviter), ['inviter_lost_rights'], JSON.stringify(inviter));
  }
  // Reported together with what else is wrong.
  assert.deepEqual(validateInviteAcceptance(stored({ role: 'owner' }), 'viewer', 1000, null), ['invite_expired', 'already_member', 'role_invalid', 'inviter_lost_rights']);
});
