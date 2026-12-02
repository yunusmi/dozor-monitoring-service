import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_OFFLINE_AFTER_MS, decideAgentOffline } from './agent.ts';
import type { AgentDecision, AgentOfflineParams, AgentRef } from './agent.ts';
import { incident, window } from './fixtures.ts';
import type { MaintenanceWindow } from './maintenance.ts';

const none: unknown = undefined;
const agent: AgentRef = {
  id: 'ag-1',
  lastSeenAt: 1_000_000,
  environments: [{ envId: 'prod', serviceIds: ['svc-1', 'svc-2'] }],
  checkIds: ['c1', 'c2'],
};
const AT = 1_000_000 + AGENT_OFFLINE_AFTER_MS + 1;
const ap: AgentOfflineParams = { severity: 'critical', suppressWhen: 'all_services' };
const gap1000 = { escalation: { kind: 'gap', ms: 1000 } } as const;
const ids = new Map([
  ['prod', 'inc-ag-prod'],
  ['stage', 'inc-ag-stage'],
]);
const off = (over: Partial<Parameters<typeof decideAgentOffline>[0]> = {}) =>
  decideAgentOffline({
    at: AT,
    agent,
    openIncidents: [],
    maintenanceWindows: [],
    newIncidentIds: ids,
    escalation: { kind: 'none' },
    params: ap,
    ...over,
  });

const agentInc = (over: Parameters<typeof incident>[0] = {}) =>
  incident({
    id: 'x',
    kind: 'agent_offline',
    rootCheckId: null,
    rootServiceId: null,
    agentId: 'ag-1',
    openedRoundAt: null,
    ...over,
  });
const actions = (r: AgentDecision) => (r.status === 'offline' ? r.envs.map((e) => `${e.envId}:${e.action}`).join(',') : r.status);
const firstOpen = (r: AgentDecision) => {
  const e = r.status === 'offline' ? r.envs[0] : undefined;
  if (e?.action !== 'open') throw new Error('expected an open incident');
  return e;
};

test('offline after more than 60 s: a separate incident per environment, the whole decision', () => {
  assert.deepEqual(off({ ...gap1000, params: { ...ap, severity: 'warning' } }), {
    status: 'offline',
    noDataCheckIds: ['c1', 'c2'],
    affectedIncidentIds: [],
    envs: [
      {
        envId: 'prod',
        action: 'open',
        incident: agentInc({
          id: 'inc-ag-prod',
          severity: 'warning',
          startedAt: AT,
          lastNotifiedAt: AT,
          lastStepAt: AT,
          lastAlertAt: AT,
          escalateAt: AT + 1000,
        }),
        events: [
          { type: 'opened', at: AT, actorId: null, data: { agentId: 'ag-1', maintenance: false } },
          { type: 'notified', at: AT, actorId: null, data: { reason: 'opened' } },
        ],
        timers: [{ kind: 'schedule', incidentId: 'inc-ag-prod', name: 'escalate', at: AT + 1000, index: 1 }],
        notify: true,
      },
    ],
    warnings: [],
  });
});

test('exactly 60 s is still online', () => {
  assert.equal(AGENT_OFFLINE_AFTER_MS, 60_000);
  assert.deepEqual(off({ at: AT - 1 }), { status: 'online' });
  assert.deepEqual(off({ at: 1_000_000 - 10 * 60_000 }), { status: 'online' }); // a heartbeat a little ahead: clocks differ
});

test('the no_data checks are returned on every tick, an open incident is not duplicated', () => {
  assert.deepEqual(off({ openIncidents: [agentInc()] }), {
    status: 'offline',
    noDataCheckIds: ['c1', 'c2'],
    affectedIncidentIds: [],
    envs: [{ envId: 'prod', action: 'none', reason: 'already_open' }],
    warnings: [],
  });
  assert.equal(actions(off({ openIncidents: [agentInc({ status: 'acknowledged' })] })), 'prod:none');
});

test('duplicates are judged per agent, environment and kind; a resolved incident does not count', () => {
  const two: AgentRef = {
    ...agent,
    environments: [
      { envId: 'prod', serviceIds: ['svc-1'] },
      { envId: 'stage', serviceIds: ['svc-3'] },
    ],
  };
  assert.equal(actions(off({ agent: two, openIncidents: [agentInc({ envId: 'prod' })] })), 'prod:none,stage:open');
  assert.equal(actions(off({ agent: two, openIncidents: [agentInc({ envId: 'stage' })] })), 'prod:open,stage:none');
  for (const over of [{ agentId: 'ag-2' }, { status: 'resolved' }, { kind: 'check' }, { envId: 'dev' }] as const) {
    assert.equal(actions(off({ openIncidents: [agentInc(over)] })), 'prod:open', JSON.stringify(over));
  }
});

test("open incidents of the agent's checks are listed while its results are no_data", () => {
  const list = [
    incident({ id: 'mine', rootCheckId: 'c2' }),
    incident({ id: 'acked', rootCheckId: 'c1', status: 'acknowledged' }),
    incident({ id: 'foreign', rootCheckId: 'c9' }),
    incident({ id: 'done', rootCheckId: 'c1', status: 'resolved' }),
    incident({ id: 'rootless', rootCheckId: null }),
    agentInc({ id: 'agent', rootCheckId: 'c1' }),
  ];
  const r = off({ openIncidents: list });
  assert.deepEqual(r.status === 'offline' && r.affectedIncidentIds, ['mine', 'acked']);
});

test('suppressed only if all services are in a window, or any - by parameter', () => {
  const open = (suppressWhen: AgentOfflineParams['suppressWhen'], maintenanceWindows: MaintenanceWindow[]) => {
    const e = firstOpen(off({ maintenanceWindows, ...gap1000, params: { ...ap, suppressWhen } }));
    const { maintenance, lastNotifiedAt, lastStepAt, escalateAt } = e.incident;
    return [maintenance, lastNotifiedAt, lastStepAt, escalateAt, e.notify, e.events.map((x) => x.type), e.timers.length];
  };
  const loud = [false, AT, AT, AT + 1000, true, ['opened', 'notified'], 1];
  const muted = [true, null, null, null, false, ['opened'], 0];
  const partial = [window(0, 2_000_000, 'svc-1')];
  assert.deepEqual(open('all_services', partial), loud);
  assert.deepEqual(open('any_service', partial), muted);
  assert.deepEqual(open('all_services', [window(0, 2_000_000, 'svc-1', 'svc-2')]), muted);
  assert.deepEqual(open('any_service', [window(0, AT, 'svc-1')]), loud);
});

test('F1: a wait of 0 after step 0 is legal, a policy that cannot be loaded or a broken wait still opens, armed for now', () => {
  const armed = (escalation: Parameters<typeof decideAgentOffline>[0]['escalation']) => {
    const e = firstOpen(off({ escalation }));
    return [e.incident.escalateAt, e.notify];
  };
  assert.deepEqual(armed({ kind: 'gap', ms: 0 }), [AT, true]);
  assert.deepEqual(armed({ kind: 'unknown' }), [AT, true]);
  assert.deepEqual(armed({ kind: 'gap', ms: NaN }), [AT, true]);
  // B1: a broken gap is reported, once for all environments; an unknown one is not a fault of the input.
  const two: AgentRef = {
    ...agent,
    environments: [agent.environments[0] ?? { envId: 'prod', serviceIds: [] }, { envId: 'stage', serviceIds: [] }],
  };
  const broken = off({ agent: two, escalation: { kind: 'gap', ms: NaN } });
  assert.deepEqual(broken.status === 'offline' && broken.warnings, ['escalation gap']);
  const unknown = off({ escalation: { kind: 'unknown' } });
  assert.deepEqual(unknown.status === 'offline' && unknown.warnings, []);
  assert.deepEqual(armed(none as { kind: 'none' }), [AT, true]);
  assert.deepEqual(armed({ kind: 'none' }), [null, true]);
});

test('F5: an incident of the agent with a broken kind still counts as the open one', () => {
  assert.equal(actions(off({ openIncidents: [agentInc({ kind: none as 'agent_offline' })] })), 'prod:none');
});

test('without a policy nothing is scheduled', () => {
  assert.deepEqual(firstOpen(off()).timers, []);
});

test('N11: invalid input is a typed result that names the field', () => {
  const env = { envId: 'prod', serviceIds: [] };
  const bad: [Partial<Parameters<typeof decideAgentOffline>[0]>, string][] = [
    [{ at: NaN }, 'at'],
    [{ agent: { ...agent, id: '' } }, 'agent.id'],
    [{ agent: { ...agent, lastSeenAt: NaN } }, 'agent.lastSeenAt'],
    // F5: a heartbeat from the future would keep the agent online for ever.
    [{ agent: { ...agent, lastSeenAt: AT + 10 * 60_000 + 1 } }, 'agent.lastSeenAt'],
    [{ agent: { ...agent, lastSeenAt: none as number } }, 'agent.lastSeenAt'],
    [{ agent: { ...agent, environments: [env, env] } }, 'agent.environments'],
    [{ newIncidentIds: new Map() }, 'newIncidentIds'],
    [{ newIncidentIds: new Map([['prod', '']]) }, 'newIncidentIds'],
    [{ newIncidentIds: new Map([['prod', 'a'], ['stage', 'a']]) }, 'newIncidentIds'], // prettier-ignore
    [{ params: { ...ap, severity: none as 'critical' } }, 'params.severity'],
    [{ params: { ...ap, suppressWhen: none as 'any_service' } }, 'params.suppressWhen'],
  ];
  for (const [over, field] of bad) assert.deepEqual(off(over), { status: 'invalid', field }, field);
});
