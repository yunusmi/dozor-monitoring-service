// T-306: a stamp value outside the schema's bounds is left out of the payload (the row stays readable) and reported through the callback
// every writer logs as a warning, so a writer's defect never passes silently as a message on the fallback clock.
import type { EventData, IncidentEventDraft } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { DECISION_AT_MAX, DECISION_AT_MIN, IncidentNotifySchema, PLAN_BASE_MAX } from '../notifier/core/payload.ts';
import { droppedStamp, type Notified, notificationsOf } from './notifications.ts';

const ID = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const AT = Date.UTC(2026, 0, 5, 12);
const told = (reason: string, at = AT, data: EventData = {}): IncidentEventDraft => ({
  type: 'notified',
  at,
  actorId: null,
  data: { reason, ...data },
});
const change = (events: readonly IncidentEventDraft[], stamp?: Notified['stamp']): Notified => ({
  incidentId: ID,
  envId: ID,
  severity: 'critical',
  events,
  ...(stamp === undefined ? {} : { stamp }),
});

function run(input: Notified): { out: ReturnType<typeof notificationsOf>; reported: string[] } {
  const reported: string[] = [];
  const out = notificationsOf(input, (reason) => reported.push(reason));
  for (const payload of out) expect(IncidentNotifySchema.safeParse(payload).success).toBe(true);
  return { out, reported };
}

describe('notificationsOf: a dropped stamp value is reported (T-306)', () => {
  it('values inside the bounds, at both ends: stamped, nothing reported', () => {
    for (const [planBase, at] of [
      [0, DECISION_AT_MIN],
      [PLAN_BASE_MAX, DECISION_AT_MAX],
    ] as const) {
      const { out, reported } = run(change([told('opened', at)], { planBase, at: true }));
      expect(out[0]).toMatchObject({ planBase, at });
      expect(reported).toEqual([]);
    }
  });

  it('a plan base out of range (each kind) is left out and reported once per change, whatever the number of messages', () => {
    for (const planBase of [-1, PLAN_BASE_MAX + 1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { out, reported } = run(change([told('opened'), told('escalation', AT, { index: 1 })], { planBase }));
      expect(out).toHaveLength(2);
      for (const payload of out) expect(payload).not.toHaveProperty('planBase');
      expect(reported).toEqual([droppedStamp('planBase', planBase)]);
    }
  });

  it('a decision instant out of range is left out of its message and reported for that message only; the plan base stays', () => {
    for (const bad of [0, DECISION_AT_MIN - 1, DECISION_AT_MAX + 1, AT + 0.5, Number.NaN]) {
      const { out, reported } = run(change([told('opened', bad), told('repeat', AT)], { planBase: 3, at: true }));
      expect(out[0]).not.toHaveProperty('at');
      expect(out[0]).toMatchObject({ planBase: 3 });
      // T-240 (DECISIONS T-299): a repeat follows the stored level and base, so it carries `at` but no plan base.
      expect(out[1]).toMatchObject({ at: AT });
      expect(out[1]).not.toHaveProperty('planBase');
      expect(reported).toEqual([droppedStamp('at', bad)]);
    }
  });

  it('both dropped: both reported, next to an unknown reason', () => {
    const { reported } = run(change([told('surprise', 5), told('opened', 5)], { planBase: -2, at: true }));
    expect(reported).toEqual(['surprise', droppedStamp('at', 5), droppedStamp('planBase', -2), droppedStamp('at', 5)]);
  });

  it('nothing is reported where nothing is dropped: no stamp, no `at` asked for, or no message at all', () => {
    expect(run(change([told('opened', 5)])).reported).toEqual([]);
    expect(run(change([told('opened', 5)], { planBase: 1 })).reported).toEqual([]);
    expect(run(change([{ ...told('opened'), type: 'note' }], { planBase: -1, at: true })).reported).toEqual([]);
  });

  // T-240: one rule for every writer (DECISIONS 2026-12-10, T-299): the plan base goes only where the fan-out takes the step index from
  // the payload (step0, an escalation with its index; notifier/core/fanout.ts, pinned by fanout.decision.test.ts "T-212 plan base").
  // Every other audience follows the stored level and base, so the fan-out pages the same people with or without it there.
  it('a stamp puts the plan base only on step0 and an escalation with its index (T-240)', () => {
    const events = [
      told('opened'),
      told('maintenance_ended'),
      told('first_notice'),
      told('escalation', AT, { index: 2 }),
      told('escalation'),
      told('repeat'),
      told('severity_raised'),
      told('critical_in_quiet_root'),
      told('surprise'),
    ];
    const { out, reported } = run(change(events, { planBase: 4, at: true }));
    expect(out.map((p) => [p.reason, p.audience, p.index, p.planBase, p.at])).toEqual([
      ['opened', 'step0', undefined, 4, AT],
      ['maintenance_ended', 'step0', undefined, 4, AT],
      ['first_notice', 'step0', undefined, 4, AT],
      ['escalation', 'escalation', 2, 4, AT],
      ['escalation', 'escalation', undefined, undefined, AT],
      ['repeat', 'repeat', undefined, undefined, AT],
      ['severity_raised', 'incident', undefined, undefined, AT],
      ['critical_in_quiet_root', 'incident', undefined, undefined, AT],
      ['surprise', 'incident', undefined, undefined, AT],
    ]);
    for (const p of out) expect('planBase' in p, p.reason).toBe(p.audience === 'step0' || (p.audience === 'escalation' && p.index !== undefined));
    expect(reported).toEqual(['surprise']);
  });

  it('a plan base out of range is reported only where it would have been written (T-240)', () => {
    const unindexed = [told('repeat'), told('escalation'), told('severity_raised')];
    expect(run(change(unindexed, { planBase: -1, at: true })).reported).toEqual([]);
    const { out, reported } = run(change([...unindexed, told('escalation', AT, { index: 1 }), told('opened')], { planBase: -1 }));
    expect(out.every((p) => !('planBase' in p))).toBe(true);
    expect(reported).toEqual([droppedStamp('planBase', -1)]);
  });

  it('the report names the field and the number only', () => {
    expect(droppedStamp('planBase', -1)).toBe('dropped planBase=-1');
    expect(droppedStamp('at', Number.NaN)).toBe('dropped at=NaN');
  });
});
