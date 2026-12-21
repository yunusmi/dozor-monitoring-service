// T-353: the rounds of a check whose cloud runs are paused expect only its agents (store.ts runFromOf), so core judges them as an
// agent-only check: an agent failure opens, an agent success resolves, while the paused clouds are silent. After the resume the clouds
// count again.
import { decideRound, type ExpectedLocation, type Round } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { countedLocations } from './engine.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';
import { NO_GAP } from './policy.ts';
import { expectedLocations } from './rounds.ts';
import { runFromOf } from './store.ts';

const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const AGENT = 'agent:0190a1b2-c3d4-7e5f-8a9b-0000000000a9';
const RUN_FROM = ['fra', 'hel', AGENT];
const T = 1_000_000;
const STEP = 30_000;

/** A round created as the engine creates it (expectedLocations of the check's run_from), with what was reported; the rest is silent. */
function roundOf(at: number, expected: readonly ExpectedLocation[], reported: Record<string, 'ok' | 'fail'>, verdict: Round['verdict'] = null): Round {
  return { at, deadlineAt: at + STEP, expected: [...expected], results: Object.entries(reported).map(([location, outcome]) => ({ location, outcome })), verdict };
}

const base = {
  at: T + 10 * STEP,
  check: { id: CHECK, serviceId: SERVICE, envId: ENV, severity: 'critical' as const },
  quorum: { ...INTERIM_ENGINE_PARAMS.quorum, minLocations: 2 },
  flap: { n: 2, m: 3, window: INTERIM_ENGINE_PARAMS.flapWindow },
  openIncidents: [],
  alerts: [],
  dependency: { kind: 'graph' as const, dependsOn: new Map<string, string[]>() },
  maintenanceWindows: [],
  newIncidentId: 'inc-new',
  escalation: NO_GAP,
  params: INTERIM_ENGINE_PARAMS.round,
};

const open = {
  id: 'inc-new',
  kind: 'check' as const,
  envId: ENV,
  rootCheckId: CHECK,
  rootServiceId: SERVICE,
  agentId: null,
  severity: 'critical' as const,
  status: 'triggered' as const,
  startedAt: T + STEP,
  ackedAt: null,
  ackedBy: null,
  resolvedAt: null,
  escalated: false,
  escalationLevel: 0,
  planBase: 0,
  lastNotifiedAt: T + STEP,
  lastStepAt: T + STEP,
  lastAlertAt: T + STEP,
  escalateAt: null,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: T + STEP,
  closedRoundAt: null,
};

describe('a mixed check whose cloud runs are paused (T-353)', () => {
  const paused = expectedLocations(runFromOf(RUN_FROM, 'domain_revoked'), new Set());
  const running = expectedLocations(runFromOf(RUN_FROM, null), new Set());

  it('runs from its agents only while paused; any reason is a pause', () => {
    expect(runFromOf(RUN_FROM, 'domain_revoked')).toEqual([AGENT]);
    expect(runFromOf(RUN_FROM, 'a_later_reason')).toEqual([AGENT]);
    expect(runFromOf(RUN_FROM, null)).toEqual(RUN_FROM);
    expect(runFromOf(['fra'], 'domain_revoked')).toEqual([]);
    expect(paused).toEqual([{ location: AGENT, source: 'agent', offline: false }]);
    // no quorum over clouds, so min_locations is neither clamped nor reported as misconfigured: any one agent confirms
    expect(countedLocations({ kind: 'tcp', runFrom: runFromOf(RUN_FROM, 'domain_revoked') }, INTERIM_ENGINE_PARAMS)).toBeNull();
    expect(countedLocations({ kind: 'tcp', runFrom: RUN_FROM }, INTERIM_ENGINE_PARAMS)).toBe(2);
  });

  it('an agent failure opens, an agent success resolves, the clouds silent', () => {
    const opened = decideRound({
      ...base,
      rounds: [roundOf(T, paused, { [AGENT]: 'fail' }, 'fail'), roundOf(T + STEP, paused, { [AGENT]: 'fail' })],
      cursor: { lastRoundAt: T, closedRoundAt: null },
    });
    expect(opened).toMatchObject({ status: 'decided', judged: { verdict: 'fail', misconfigured: false }, outcome: { action: 'open' } });
    const closed = decideRound({
      ...base,
      rounds: [roundOf(T + STEP, paused, { [AGENT]: 'fail' }, 'fail'), roundOf(T + 2 * STEP, paused, { [AGENT]: 'ok' })],
      cursor: { lastRoundAt: T + STEP, closedRoundAt: null },
      openIncidents: [open],
    });
    expect(closed).toMatchObject({ status: 'decided', judged: { verdict: 'ok' }, outcome: { action: 'close' } });
  });

  it('the rounds as they were before the fix (clouds expected, silent): an agent success is blind and the incident never closes', () => {
    const stuck = decideRound({
      ...base,
      rounds: [roundOf(T + STEP, running, { [AGENT]: 'fail' }, 'fail'), roundOf(T + 2 * STEP, running, { [AGENT]: 'ok' })],
      cursor: { lastRoundAt: T + STEP, closedRoundAt: null },
      openIncidents: [open],
    });
    expect(stuck).toMatchObject({ status: 'decided', judged: { verdict: 'blind' } });
    expect(stuck).not.toMatchObject({ outcome: { action: 'close' } });
  });

  it('after the resume the clouds count again: they close it, and silent clouds are blind as before', () => {
    const closed = decideRound({
      ...base,
      rounds: [roundOf(T + STEP, running, { [AGENT]: 'fail' }, 'fail'), roundOf(T + 2 * STEP, running, { fra: 'ok', hel: 'ok', [AGENT]: 'ok' })],
      cursor: { lastRoundAt: T + STEP, closedRoundAt: null },
      openIncidents: [open],
    });
    expect(closed).toMatchObject({ status: 'decided', judged: { verdict: 'ok' }, outcome: { action: 'close' } });
    const failing = decideRound({
      ...base,
      rounds: [roundOf(T, running, { fra: 'fail', hel: 'fail' }, 'fail'), roundOf(T + STEP, running, { fra: 'fail', hel: 'fail' })],
      cursor: { lastRoundAt: T, closedRoundAt: null },
    });
    expect(failing).toMatchObject({ status: 'decided', outcome: { action: 'open' } });
  });
});
