import { describe, expect, expectTypeOf, it } from 'vitest';
import type { NobodyReason } from '@dozor/core/oncall';
import { NOBODY_REASONS, TimelineSegment } from './index.ts';

describe('nobody reasons of a timeline segment', () => {
  it('are exactly the NobodyReason of @dozor/core/oncall', () => {
    expectTypeOf<(typeof NOBODY_REASONS)[number]>().toEqualTypeOf<NobodyReason>();
    expect(new Set(NOBODY_REASONS).size).toBe(NOBODY_REASONS.length);
  });

  it('a reserve that would be the primary person (Q-40) is a valid segment', () => {
    const segment = { user_id: null, nobody: 'same_as_primary', starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-02T00:00:00Z', source: 'layer' };
    expect(TimelineSegment.safeParse(segment).success).toBe(true);
    expect(TimelineSegment.safeParse({ ...segment, nobody: 'on_strike' }).success).toBe(false);
  });
});

describe('GET /me/shift (T-311)', () => {
  it('answers on_shift and a nullable until; a schedule-viewing route of the person', async () => {
    const { MeShift, meShift } = await import('./index.ts');
    expect(MeShift.safeParse({ on_shift: true, until: '2026-12-05T10:00:00Z' }).success).toBe(true);
    expect(MeShift.safeParse({ on_shift: false, until: null }).success).toBe(true);
    expect(MeShift.safeParse({ on_shift: 'yes', until: null }).success).toBe(false);
    expect(MeShift.safeParse({ on_shift: true, until: 'soon' }).success).toBe(false);
    expect([meShift.method, meShift.path, meShift.action, meShift.minRole, meShift.audited]).toEqual(['GET', '/api/v1/me/shift', 'schedules.view', 'viewer', false]);
  });
});

describe('integrations of G4 (T-311, no server yet)', () => {
  it('one item per known integration, a bounded history; unknown keys refused on the way in', async () => {
    const { IntegrationsRequest, IntegrationsResponse } = await import('../alerting/index.ts');
    const ok = { items: [{ id: 'prometheus', enabled: true }, { id: 'github', enabled: false }], alert_history_days: 30 };
    expect(IntegrationsRequest.safeParse(ok).success).toBe(true);
    expect(IntegrationsRequest.safeParse({ ...ok, items: [{ id: 'grafana', enabled: true }, { id: 'grafana', enabled: false }] }).success).toBe(false);
    expect(IntegrationsRequest.safeParse({ ...ok, items: [{ id: 'datadog', enabled: true }] }).success).toBe(false);
    expect(IntegrationsRequest.safeParse({ ...ok, alert_history_days: 0 }).success).toBe(false);
    expect(IntegrationsRequest.safeParse({ ...ok, alert_history_days: 3651 }).success).toBe(false);
    expect(IntegrationsRequest.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(IntegrationsResponse.safeParse({ ...ok, extra: 1 }).success).toBe(true);
  });
});
