// T-240: the one schema of an incident message (apps/api writers, apps/worker writers and the notifier read it from here).
import { describe, expect, it } from 'vitest';
import * as incidents from './index.ts';
import {
  DECISION_AT_MAX,
  DECISION_AT_MIN,
  IncidentNotifySchema,
  isDecisionAt,
  isPlanBase,
  NOTIFY_AUDIENCES,
  PLAN_BASE_MAX,
} from './notify.ts';

const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const base = { v: 1, source: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' } as const;
const ok = (over: Record<string, unknown>): boolean => IncidentNotifySchema.safeParse({ ...base, ...over }).success;

describe('incident notify payload (T-240)', () => {
  it('is exported by the incidents domain without being an endpoint', () => {
    expect(incidents.IncidentNotifySchema).toBe(IncidentNotifySchema);
    expect(incidents.endpoints).not.toContain(IncidentNotifySchema);
  });

  it('pins the bounds the writers and the reader share', () => {
    expect(DECISION_AT_MIN).toBe(Date.UTC(2020, 0, 1));
    expect(DECISION_AT_MAX).toBe(Date.UTC(2100, 0, 1));
    expect(PLAN_BASE_MAX).toBe(1_000_000);
    expect(NOTIFY_AUDIENCES).toEqual(['step0', 'repeat', 'escalation', 'incident', 'recovery', 'admins']);
  });

  it('accepts a minimal payload and every audience, keeping the optional stamps', () => {
    expect(IncidentNotifySchema.parse(base)).toEqual(base);
    for (const audience of NOTIFY_AUDIENCES) expect(ok({ audience }), audience).toBe(true);
    const full = { ...base, audience: 'escalation', index: 2, at: DECISION_AT_MIN, planBase: PLAN_BASE_MAX };
    expect(IncidentNotifySchema.parse(full)).toEqual(full);
  });

  it('accepts exactly at the bounds and refuses one past them', () => {
    expect([ok({ at: DECISION_AT_MIN }), ok({ at: DECISION_AT_MAX }), ok({ at: DECISION_AT_MIN - 1 }), ok({ at: DECISION_AT_MAX + 1 })]).toEqual([true, true, false, false]);
    expect([ok({ planBase: 0 }), ok({ planBase: PLAN_BASE_MAX }), ok({ planBase: -1 }), ok({ planBase: PLAN_BASE_MAX + 1 })]).toEqual([true, true, false, false]);
    expect([ok({ index: 0 }), ok({ index: 1_000_000 }), ok({ index: -1 }), ok({ index: 1_000_001 })]).toEqual([true, true, false, false]);
  });

  it('refuses malformed values, unknown keys and personal-looking extras', () => {
    for (const over of [
      { v: 2 },
      { source: 'delivery' },
      { incidentId: INCIDENT.toUpperCase() },
      { envId: 'not-a-uuid' },
      { severity: 'info' },
      { reason: '' },
      { reason: 'x'.repeat(65) },
      { audience: 'everyone' },
      { index: 1.5 },
      { at: Number.NaN },
      { at: 1.5 + DECISION_AT_MIN },
      { planBase: Number.POSITIVE_INFINITY },
      { email: 'a@b.c' },
    ]) {
      expect(ok(over), JSON.stringify(over)).toBe(false);
    }
    expect(ok({ reason: 'x'.repeat(64) })).toBe(true);
  });

  it('isDecisionAt and isPlanBase take the schema bounds, integers only', () => {
    expect([DECISION_AT_MIN, DECISION_AT_MAX].map(isDecisionAt)).toEqual([true, true]);
    expect([DECISION_AT_MIN - 1, DECISION_AT_MAX + 1, Number.NaN, 0.5 + DECISION_AT_MIN, '1700000000000', null].map(isDecisionAt)).toEqual([false, false, false, false, false, false]);
    expect([0, PLAN_BASE_MAX].map(isPlanBase)).toEqual([true, true]);
    expect([-1, PLAN_BASE_MAX + 1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined].map(isPlanBase)).toEqual([false, false, false, false, false, false, false]);
  });
});
