// T-212: the incident payload carries the decision instant and the plan base, both optional (rows written before T-212 have neither).
import { describe, expect, it } from 'vitest';
import { notificationsOf } from '../../incidents/notifications.ts';
import { IncidentNotifySchema, incidentNotifyPayload, readMessage } from './payload.ts';

const ID = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const AT = Date.UTC(2026, 0, 5, 12);
const base = { v: 1, source: 'incident', incidentId: ID, envId: ID, severity: 'critical', reason: 'opened', audience: 'step0' };

describe('T-212 payload', () => {
  it('accepts the old shape and the new shape, and rejects a bad at or planBase', () => {
    expect(IncidentNotifySchema.safeParse(base).success).toBe(true);
    expect(IncidentNotifySchema.safeParse({ ...base, at: 1_700_000_000_000, planBase: 2 }).success).toBe(true);
    expect(readMessage('notify', { ...base, at: AT })?.kind).toBe('incident');
    for (const bad of [{ at: -1 }, { at: 5 }, { at: Date.UTC(2101, 0, 1) }, { at: AT + 0.5 }, { at: '1' }, { planBase: -1 }, { planBase: 0.5 }]) {
      expect(IncidentNotifySchema.safeParse({ ...base, ...bad }).success).toBe(false);
    }
    expect(incidentNotifyPayload({ incidentId: ID, envId: ID, severity: 'warning', reason: 'x', audience: 'incident', at: AT, planBase: 1 })).toMatchObject({ at: AT, planBase: 1 });
  });

  it('notificationsOf writes the instant of the notified event and the plan base it is given', () => {
    const change = { incidentId: ID, envId: ID, severity: 'critical' as const, events: [{ type: 'notified' as const, at: AT, actorId: null, data: { reason: 'opened' } }] };
    const [withBase] = notificationsOf({ ...change, stamp: { planBase: 4, at: true } });
    expect(withBase).toMatchObject({ at: AT, planBase: 4, audience: 'step0' });
    const [engineLike] = notificationsOf(change); // the engine passes no stamp: the payload is as before T-212
    expect(engineLike).not.toHaveProperty('at');
    expect(engineLike).not.toHaveProperty('planBase');
    expect(IncidentNotifySchema.safeParse(withBase).success).toBe(true);
  });

  it('a planBase without `at` (the escalation timer) stamps only the plan base; an event time out of the bound is left out, never unreadable', () => {
    const change = { incidentId: ID, envId: ID, severity: 'critical' as const, events: [{ type: 'notified' as const, at: AT, actorId: null, data: { reason: 'opened' } }] };
    const [timer] = notificationsOf({ ...change, stamp: { planBase: 2 } });
    expect(timer).toMatchObject({ planBase: 2 });
    expect(timer).not.toHaveProperty('at');
    for (const at of [0, 5, Date.UTC(2101, 0, 1), Number.NaN]) {
      const [out] = notificationsOf({ ...change, events: [{ ...change.events[0]!, at }], stamp: { planBase: 2, at: true } });
      expect(out).not.toHaveProperty('at');
      expect(IncidentNotifySchema.safeParse(out).success).toBe(true);
    }
    const [bad] = notificationsOf({ ...change, stamp: { planBase: -1, at: true } });
    expect(bad).not.toHaveProperty('planBase');
    expect(IncidentNotifySchema.safeParse(bad).success).toBe(true);
  });
});
