// T-240: the messages of a decision, one rule for every writer (DECISIONS 2026-12-10, T-299: the plan base only where the fan-out takes
// the step index from the payload), and the outbox statement every writer uses.
import { DECISION_AT_MAX, IncidentNotifySchema, PLAN_BASE_MAX } from '@dozor/contracts/incidents';
import type { EventData, IncidentEventDraft } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { AUDIENCE, droppedStamp, type Notified, notificationsOf, NOTIFY_OUTBOX_SQL, notifyOutboxStatement, type NotifyPayload } from './notify.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ID = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const AT = Date.UTC(2026, 11, 5, 10);

const told = (reason: string | number | null, at = AT, data: EventData = {}): IncidentEventDraft => ({ type: 'notified', at, actorId: null, data: { reason, ...data } });
const change = (events: readonly IncidentEventDraft[], stamp?: Notified['stamp']): Notified => ({
  incidentId: ID,
  envId: ENV,
  severity: 'warning',
  events,
  ...(stamp === undefined ? {} : { stamp }),
});

function run(input: Notified): { out: NotifyPayload[]; reported: string[] } {
  const reported: string[] = [];
  const out = notificationsOf(input, (reason) => reported.push(reason));
  for (const payload of out) expect(IncidentNotifySchema.safeParse(payload).success, JSON.stringify(payload)).toBe(true);
  return { out, reported };
}

describe('notificationsOf', () => {
  it('one message per notified event, by its reason; other events send nothing', () => {
    const events: IncidentEventDraft[] = [
      { type: 'opened', at: AT, actorId: null, data: {} },
      ...Object.keys(AUDIENCE).map((reason) => told(reason)),
      { type: 'note', at: AT, actorId: 'u-1', data: { reason: 'opened' } },
    ];
    const { out, reported } = run(change(events));
    expect(out.map((p) => [p.reason, p.audience])).toEqual(Object.entries(AUDIENCE));
    expect(out.every((p) => p.v === 1 && p.source === 'incident' && p.incidentId === ID && p.envId === ENV && p.severity === 'warning')).toBe(true);
    expect(reported).toEqual([]);
  });

  it('an unknown or missing reason goes to the current audience and is reported', () => {
    const { out, reported } = run(change([told('surprise'), told(null), told(42)]));
    expect(out.map((p) => [p.reason, p.audience])).toEqual([
      ['surprise', 'incident'],
      ['unknown', 'incident'],
      ['unknown', 'incident'],
    ]);
    expect(reported).toEqual(['surprise', 'unknown', 'unknown']);
  });

  it('only an escalation carries its index, and only a number', () => {
    const { out } = run(change([told('escalation', AT, { index: 3 }), told('escalation', AT, { index: '3' }), told('repeat', AT, { index: 1 })]));
    expect(out.map((p) => p.index)).toEqual([3, undefined, undefined]);
  });

  it('without a stamp nothing is stamped', () => {
    const { out } = run(change([told('opened'), told('escalation', AT, { index: 1 })]));
    for (const p of out) {
      expect(p).not.toHaveProperty('at');
      expect(p).not.toHaveProperty('planBase');
    }
  });

  it('a stamp: `at` on every message when asked, the plan base only on step0 and an indexed escalation', () => {
    const events = [told('opened'), told('first_notice'), told('escalation', AT, { index: 2 }), told('escalation'), told('repeat'), told('severity_raised')];
    const { out, reported } = run(change(events, { planBase: 2, at: true }));
    expect(out.map((p) => [p.audience, p.index, p.planBase, p.at])).toEqual([
      ['step0', undefined, 2, AT],
      ['step0', undefined, 2, AT],
      ['escalation', 2, 2, AT],
      ['escalation', undefined, undefined, AT],
      ['repeat', undefined, undefined, AT],
      ['incident', undefined, undefined, AT],
    ]);
    expect(reported).toEqual([]);
    const baseOnly = run(change(events, { planBase: PLAN_BASE_MAX })).out;
    expect(baseOnly.map((p) => [p.planBase, p.at])).toEqual([[PLAN_BASE_MAX, undefined], [PLAN_BASE_MAX, undefined], [PLAN_BASE_MAX, undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  });

  it('a stamp value out of bounds is left out and reported: the plan base once and only where it would go, `at` per message', () => {
    for (const planBase of [-1, PLAN_BASE_MAX + 1, 0.5, Number.NaN]) {
      const { out, reported } = run(change([told('repeat'), told('opened'), told('escalation', AT, { index: 1 })], { planBase }));
      expect(out.some((p) => 'planBase' in p)).toBe(false);
      expect(reported).toEqual([droppedStamp('planBase', planBase)]);
      expect(run(change([told('repeat'), told('severity_raised')], { planBase })).reported).toEqual([]);
    }
    const { out, reported } = run(change([told('opened', DECISION_AT_MAX + 1), told('repeat', Number.NaN), told('repeat')], { planBase: 0, at: true }));
    expect(out.map((p) => p.at)).toEqual([undefined, undefined, AT]);
    expect(reported).toEqual([droppedStamp('at', DECISION_AT_MAX + 1), droppedStamp('at', Number.NaN)]);
    expect(droppedStamp('planBase', -1)).toBe('dropped planBase=-1');
  });
});

describe('notifyOutboxStatement', () => {
  it('is the one INSERT of an incident message; the payload is written as JSON, not checked here', () => {
    expect(NOTIFY_OUTBOX_SQL).toBe("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)");
    const payload: NotifyPayload = { v: 1, source: 'incident', incidentId: ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' };
    expect(notifyOutboxStatement(ORG, payload)).toEqual({ sql: NOTIFY_OUTBOX_SQL, values: [ORG, JSON.stringify(payload)] });
    const unchecked = { ...payload, incidentId: 'inc-1' };
    expect(notifyOutboxStatement(ORG, unchecked).values[1]).toBe(JSON.stringify(unchecked));
  });
});
