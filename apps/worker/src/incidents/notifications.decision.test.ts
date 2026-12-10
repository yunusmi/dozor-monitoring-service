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
      expect(out[1]).toMatchObject({ at: AT, planBase: 3 });
      expect(reported).toEqual([droppedStamp('at', bad)]);
    }
  });

  it('both dropped: both reported, next to an unknown reason', () => {
    const { reported } = run(change([told('surprise', 5)], { planBase: -2, at: true }));
    expect(reported).toEqual(['surprise', droppedStamp('planBase', -2), droppedStamp('at', 5)]);
  });

  it('nothing is reported where nothing is dropped: no stamp, no `at` asked for, or no message at all', () => {
    expect(run(change([told('opened', 5)])).reported).toEqual([]);
    expect(run(change([told('opened', 5)], { planBase: 1 })).reported).toEqual([]);
    expect(run(change([{ ...told('opened'), type: 'note' }], { planBase: -1, at: true })).reported).toEqual([]);
  });

  it('the report names the field and the number only', () => {
    expect(droppedStamp('planBase', -1)).toBe('dropped planBase=-1');
    expect(droppedStamp('at', Number.NaN)).toBe('dropped at=NaN');
  });
});
