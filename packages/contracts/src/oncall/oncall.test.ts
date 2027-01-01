import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import * as core from '@dozor/core/oncall';
import type { NobodyReason } from '@dozor/core/oncall';
import { toClient } from '../common/index.ts';
import {
  Layer,
  LayerInput,
  LayerMembersRequest,
  LayerSettingsRequest,
  LayerSettingsVersion,
  LayerView,
  MAX_CALENDAR_VACATIONS,
  MAX_LAYER_MEMBERS,
  MAX_LISTED_OVERRIDES,
  MAX_LISTED_VACATIONS,
  MAX_REPORTED_PATHS,
  MAX_RESTRICTIONS,
  MAX_TIMELINE_WARNINGS,
  NOBODY_REASONS,
  OverrideItem,
  SWAP_STATUSES,
  Schedule,
  ScheduleHandoffVersion,
  ScheduleUpdateRequest,
  ScheduleView,
  SwapRequest,
  Timeline,
  TimelineSegment,
  TimelineView,
  VacationRequest,
  vacationsList,
  vacationsCreate,
  vacationsUpdate,
  vacationsDelete,
  VacationItem,
  endpoints,
  meSwapRequests,
  schedulesLayersSettings,
  schedulesLayersUpdate,
  schedulesOverridesDelete,
  schedulesOverridesList,
  schedulesTimeline,
  schedulesUpdate,
  schedulesVacations,
  swapRequestsAccept,
  swapRequestsCancel,
  swapRequestsDecline,
} from './index.ts';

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

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const AT = '2030-01-07T00:00:00.000Z';
const LATER = '2030-01-08T00:00:00.000Z';
const night = { type: 'critical_only', from: '22:00', to: '08:00' };

describe('T-261: copies of the limits of @dozor/core/oncall', () => {
  it('restrictions per layer, reported paths, overrides of one question, swap statuses', () => {
    expect(MAX_RESTRICTIONS).toBe(core.MAX_RESTRICTIONS);
    expect(MAX_REPORTED_PATHS).toBe(core.MAX_REPORTED_PATHS);
    expect(MAX_LISTED_OVERRIDES).toBe(core.MAX_OVERRIDES);
    expectTypeOf<(typeof SWAP_STATUSES)[number]>().toEqualTypeOf<core.SwapStatus>();
  });

  it('T-263: the listed vacations are core’s MAX_VACATIONS and hold the calendar plus one departure per member of both layers', () => {
    expect(MAX_LISTED_VACATIONS).toBe(core.MAX_VACATIONS);
    expect(MAX_CALENDAR_VACATIONS + 2 * MAX_LAYER_MEMBERS).toBeLessThanOrEqual(MAX_LISTED_VACATIONS);
    expect(z.safeParse(vacationsList.response, Array.from({ length: MAX_CALENDAR_VACATIONS }, () => ({ id: ID, user_id: ID, starts_at: AT, ends_at: LATER }))).success).toBe(true);
  });
});

describe('T-261: layer restrictions as a list', () => {
  const layer = (restrictions: unknown): object => ({ kind: 'primary', rotation_days: 7, members: [ID], offset_days: 0, restrictions });
  const accepts = (restrictions: unknown): boolean => LayerInput.safeParse(layer(restrictions)).success;

  it('a request sends none, the one record of before, or a list of at most MAX_RESTRICTIONS', () => {
    expect(accepts(null)).toBe(true);
    expect(accepts(night)).toBe(true);
    expect(accepts([])).toBe(true);
    expect(accepts([night, { type: 'critical_only', from: '12:00:30', to: '24:00' }])).toBe(true);
    expect(accepts(Array.from({ length: MAX_RESTRICTIONS }, () => night))).toBe(true);
    expect(accepts(Array.from({ length: MAX_RESTRICTIONS + 1 }, () => night))).toBe(false);
    expect(accepts(undefined)).toBe(false);
  });

  it('a list element is exactly {type: critical_only, from, to} with a clock text; the meaning of the times is the engine’s', () => {
    for (const bad of [
      { ...night, extra: 1 },
      { type: 'quiet', from: '22:00', to: '08:00' },
      { type: 'critical_only', from: '22:00' },
      { ...night, from: '7:00' },
      { ...night, from: '22:00:00:00' },
      { ...night, to: 'ab:cd' },
      { ...night, to: 2200 },
      null,
      'critical_only',
    ]) {
      expect(accepts([bad]), JSON.stringify(bad)).toBe(false);
    }
    // 25:00 has the shape; core refuses it (bad_restriction), so does from equal to to
    expect(accepts([{ ...night, from: '25:00' }])).toBe(true);
  });

  it('the answer keeps the one record and adds restriction_list; a client of Layer reads the new answer unchanged', () => {
    const answer = { id: ID, kind: 'primary', rotation_days: 7, members: [ID], offset_days: 0, restrictions: night, restriction_list: [night, { ...night, from: '12:00' }] };
    expect(LayerView.safeParse(answer).success).toBe(true);
    expect(LayerView.safeParse({ ...answer, restriction_list: undefined }).success).toBe(false);
    expect(LayerView.safeParse({ ...answer, restriction_list: Array.from({ length: MAX_RESTRICTIONS + 1 }, () => night) }).success).toBe(false);
    expect(Layer.safeParse(answer).success).toBe(true);
    expect(toClient(Layer).safeParse(answer).success).toBe(true);
    // an answer of a server before T-261 still reads as Layer
    expect(Layer.safeParse({ ...answer, restriction_list: undefined }).success).toBe(true);
    const schedule = { id: ID, name: 'Backend', team: null, timezone: 'UTC', anchor_date: '2030-01-07', handoff_dow: 1, handoff_time: '00:00', layers: [answer] };
    expect(ScheduleView.safeParse(schedule).success).toBe(true);
    expect(ScheduleView.safeParse({ ...schedule, layers: [{ ...answer, restriction_list: undefined }] }).success).toBe(false);
    expect(toClient(Schedule).safeParse(schedule).success).toBe(true);
  });
});

describe('T-261: the timeline warnings, overrides, vacations, rotation order', () => {
  const timeline = { layers: [{ layer_id: ID, kind: 'primary', segments: [{ user_id: ID, starts_at: AT, ends_at: LATER, source: 'layer' }] }] };

  it('the timeline carries its warnings; an unknown code is not emitted, yet a client keeps it', () => {
    const ignored = { code: 'ignored_entries', schedule_id: ID, paths: ['layers[0].restrictions[1]'] };
    const cut = { code: 'overrides_truncated', schedule_id: ID, limit: 2000 };
    expect(TimelineView.safeParse({ ...timeline, warnings: [] }).success).toBe(true);
    expect(TimelineView.safeParse({ ...timeline, warnings: [ignored, cut] }).success).toBe(true);
    expect(TimelineView.safeParse(timeline).success).toBe(false);
    expect(TimelineView.safeParse({ ...timeline, warnings: [{ code: 'members_truncated', schedule_id: ID }] }).success).toBe(false);
    expect(TimelineView.safeParse({ ...timeline, warnings: [{ ...ignored, paths: Array.from({ length: MAX_REPORTED_PATHS + 1 }, () => 'x') }] }).success).toBe(false);
    expect(TimelineView.safeParse({ ...timeline, warnings: [{ ...cut, limit: 0 }] }).success).toBe(false);
    expect(TimelineView.safeParse({ ...timeline, warnings: Array.from({ length: MAX_TIMELINE_WARNINGS + 1 }, () => cut) }).success).toBe(false);
    expect(toClient(TimelineView).safeParse({ ...timeline, warnings: [{ code: 'something_new' }] }).success).toBe(true);
    expect(Timeline.safeParse({ ...timeline, warnings: [cut] }).success).toBe(true);
    expect(schedulesTimeline.response).toBe(TimelineView);
  });

  it('an override as listed: the kind, who made it (null when they left), when, the swap that made it', () => {
    const item = { id: ID, schedule_id: ID, user_id: ID, starts_at: AT, ends_at: LATER, kind: 'swap', created_by: null, created_at: AT, swap_request_id: ID };
    expect(OverrideItem.safeParse(item).success).toBe(true);
    expect(OverrideItem.safeParse({ ...item, kind: 'manual', swap_request_id: null, created_by: ID }).success).toBe(true);
    expect(OverrideItem.safeParse({ ...item, kind: 'vacation' }).success).toBe(false);
    expect(OverrideItem.safeParse({ ...item, created_at: undefined }).success).toBe(false);
    expect([schedulesOverridesList.method, schedulesOverridesList.path, schedulesOverridesList.action, schedulesOverridesList.minRole]).toEqual(['GET', '/api/v1/schedules/{id}/overrides', 'schedules.view', 'viewer']);
  });

  it('vacations: departures and stored absences have separate reasons and bounded responses', () => {
    const v = { user_id: ID, starts_at: AT, ends_at: LATER, reason: 'left_company' };
    expect(VacationItem.safeParse({ ...v, reason: 'vacation' }).success).toBe(true);
    expect([vacationsList.action, vacationsCreate.idempotent, vacationsUpdate.method, vacationsDelete.status]).toEqual(['schedules.view', true, 'PATCH', 204]);
    for (const endpoint of [vacationsCreate, vacationsUpdate, vacationsDelete]) {
      expect([endpoint.action, endpoint.audited, endpoint.minRole]).toEqual(['schedules.manage', true, 'engineer']);
    }
    const input = { user_id: ID, starts_at: AT, ends_at: LATER };
    expect(VacationRequest.safeParse(input).success).toBe(true);
    expect(VacationRequest.safeParse({ ...input, ends_at: AT }).success).toBe(false);
    expect(VacationRequest.safeParse({ ...input, ends_at: '2099-12-01T00:00:00Z' }).success).toBe(false);
    expect(VacationRequest.safeParse({ ...input, org_id: ID }).success).toBe(false);
    expect(VacationItem.safeParse(v).success).toBe(true);
    expect(VacationItem.safeParse({ ...v, reason: 'holiday' }).success).toBe(false);
    expect(z.safeParse(schedulesVacations.response, Array.from({ length: MAX_LISTED_VACATIONS }, () => v)).success).toBe(true);
    expect(z.safeParse(schedulesVacations.response, Array.from({ length: MAX_LISTED_VACATIONS + 1 }, () => v)).success).toBe(false);
  });

  it('a new rotation order: 1..MAX_LAYER_MEMBERS people, repeats allowed, nothing else; the layer kind is in the path', () => {
    expect(LayerMembersRequest.safeParse({ members: [ID, ID] }).success).toBe(true);
    expect(LayerMembersRequest.safeParse({ members: [] }).success).toBe(false);
    expect(LayerMembersRequest.safeParse({ members: Array.from({ length: MAX_LAYER_MEMBERS + 1 }, () => ID) }).success).toBe(false);
    expect(LayerMembersRequest.safeParse({ members: [ID], kind: 'primary' }).success).toBe(false);
    expect(schedulesLayersUpdate.params.safeParse({ id: ID, kind: 'secondary' }).success).toBe(true);
    expect(schedulesLayersUpdate.params.safeParse({ id: ID, kind: 'tertiary' }).success).toBe(false);
    expect([schedulesLayersUpdate.method, schedulesLayersUpdate.action, schedulesLayersUpdate.minRole, schedulesLayersUpdate.audited]).toEqual(['PATCH', 'schedules.manage', 'engineer', true]);
  });
});

describe('T-367: the version of a rotation order, deleting an override', () => {
  const OTHER = '0190a5b0-0000-7000-8000-000000000002';

  it('expected_members is optional (clients before T-367), bounded like members, uuids only', () => {
    expect(LayerMembersRequest.safeParse({ members: [ID] }).success).toBe(true);
    expect(LayerMembersRequest.safeParse({ members: [ID], expected_members: [OTHER, ID, ID] }).success).toBe(true);
    expect(LayerMembersRequest.safeParse({ members: [ID], expected_members: Array.from({ length: MAX_LAYER_MEMBERS }, () => ID) }).success).toBe(true);
    for (const bad of [[], Array.from({ length: MAX_LAYER_MEMBERS + 1 }, () => ID), ['x'], null, ID, [ID, null]]) {
      expect(LayerMembersRequest.safeParse({ members: [ID], expected_members: bad }).success, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
    expect(schedulesLayersUpdate.body).toBe(LayerMembersRequest);
  });

  it('DELETE /schedules/{id}/overrides/{override_id}: an engineer or above, schedules.manage, audited, 204 without a body', () => {
    expect(schedulesOverridesDelete).toMatchObject({ method: 'DELETE', path: '/api/v1/schedules/{id}/overrides/{override_id}', action: 'schedules.manage', minRole: 'engineer', status: 204, audited: true });
    expect(schedulesOverridesDelete.params.safeParse({ id: ID, override_id: OTHER }).success).toBe(true);
    expect(schedulesOverridesDelete.params.safeParse({ id: ID, override_id: 'x' }).success).toBe(false);
    expect(schedulesOverridesDelete.params.safeParse({ id: ID }).success).toBe(false);
    expect(endpoints).toContain(schedulesOverridesDelete);
  });
});

describe('T-387: the settings of a layer', () => {
  const version = { rotation_days: 7, offset_days: 0, restrictions: [night] };
  const body = { rotation_days: 14, offset_days: 7, restrictions: [night, { ...night, from: '12:00', to: '13:00' }], expected: version };
  const accepts = (value: unknown): boolean => LayerSettingsRequest.safeParse(value).success;

  it('PUT /schedules/{id}/layers/{kind}/settings: an engineer or above, schedules.manage, audited, answers the schedule', () => {
    expect(schedulesLayersSettings).toMatchObject({ method: 'PUT', path: '/api/v1/schedules/{id}/layers/{kind}/settings', action: 'schedules.manage', minRole: 'engineer', audited: true, idempotent: false });
    expect(schedulesLayersSettings.body).toBe(LayerSettingsRequest);
    expect(schedulesLayersSettings.response).toBe(ScheduleView);
    expect(schedulesLayersSettings.params.safeParse({ id: ID, kind: 'secondary' }).success).toBe(true);
    expect(schedulesLayersSettings.params.safeParse({ id: ID, kind: 'tertiary' }).success).toBe(false);
    expect(endpoints).toContain(schedulesLayersSettings);
  });

  it('all three settings and the version are required; restrictions may be null or an empty list', () => {
    expect(accepts(body)).toBe(true);
    expect(accepts({ ...body, restrictions: null })).toBe(true);
    expect(accepts({ ...body, restrictions: [] })).toBe(true);
    for (const key of ['rotation_days', 'offset_days', 'restrictions', 'expected'] as const) {
      const rest: Record<string, unknown> = { ...body };
      delete rest[key];
      expect(accepts(rest), key).toBe(false);
    }
    expect(accepts({ ...body, members: [ID] })).toBe(false);
  });

  it('the bounds of the columns: 1..365 days a shift, 0..365 days of lag, whole numbers only, at most MAX_RESTRICTIONS', () => {
    for (const [field, value, ok] of [
      ['rotation_days', 1, true], ['rotation_days', 365, true], ['rotation_days', 0, false], ['rotation_days', 366, false], ['rotation_days', 1.5, false], ['rotation_days', '7', false], ['rotation_days', Number.NaN, false],
      ['offset_days', 0, true], ['offset_days', 365, true], ['offset_days', -1, false], ['offset_days', 366, false], ['offset_days', null, false],
    ] as const) {
      expect(accepts({ ...body, [field]: value }), `${field} ${String(value)}`).toBe(ok);
      expect(accepts({ ...body, expected: { ...version, [field]: value } }), `expected ${field} ${String(value)}`).toBe(ok);
    }
    expect(accepts({ ...body, restrictions: Array.from({ length: MAX_RESTRICTIONS }, () => night) })).toBe(true);
    expect(accepts({ ...body, restrictions: Array.from({ length: MAX_RESTRICTIONS + 1 }, () => night) })).toBe(false);
    expect(accepts({ ...body, expected: { ...version, restrictions: Array.from({ length: MAX_RESTRICTIONS + 1 }, () => night) } })).toBe(false);
  });

  it('a new restriction is exactly {type, from, to}; the one record of before is not accepted here', () => {
    for (const bad of [{ ...night, extra: 1 }, { type: 'quiet', from: '22:00', to: '08:00' }, { ...night, from: '7:00' }, null]) {
      expect(accepts({ ...body, restrictions: [bad] }), JSON.stringify(bad)).toBe(false);
    }
    expect(accepts({ ...body, restrictions: night })).toBe(false);
  });

  it('the version is the restriction_list as read: an empty list for none, never null; nothing but the three keys', () => {
    expect(accepts({ ...body, expected: { ...version, restrictions: [] } })).toBe(true);
    expect(accepts({ ...body, expected: { ...version, restrictions: null } })).toBe(false);
    expect(accepts({ ...body, expected: { ...version, members: [ID] } })).toBe(false);
    expect(accepts({ ...body, expected: null })).toBe(false);
    expect(LayerSettingsVersion.safeParse({ ...version, restrictions: [{ ...night, to: 'ab:cd' }] }).success).toBe(false);
    expect(LayerSettingsVersion.safeParse({ ...version, restrictions: [{ ...night, note: 'x' }] }).success).toBe(false);
  });
});

describe('T-429: the handover of a schedule', () => {
  const version = { handoff_dow: 5, handoff_time: '10:00' };
  const body = { handoff_dow: 1, handoff_time: '18:30', expected: version };
  const accepts = (value: unknown): boolean => ScheduleUpdateRequest.safeParse(value).success;

  it('PATCH /schedules/{id}: an engineer or above, schedules.manage, audited, not idempotent, answers the schedule', () => {
    expect(schedulesUpdate).toMatchObject({ method: 'PATCH', path: '/api/v1/schedules/{id}', action: 'schedules.manage', minRole: 'engineer', audited: true, idempotent: false, status: 200 });
    expect(schedulesUpdate.body).toBe(ScheduleUpdateRequest);
    expect(schedulesUpdate.response).toBe(ScheduleView);
    expect(schedulesUpdate.params.safeParse({ id: ID }).success).toBe(true);
    expect(schedulesUpdate.params.safeParse({ id: 'x' }).success).toBe(false);
    expect(endpoints).toContain(schedulesUpdate);
  });

  it('the day, the time and the version are all required; nothing else (the anchor and the members are the server’s)', () => {
    expect(accepts(body)).toBe(true);
    for (const key of ['handoff_dow', 'handoff_time', 'expected'] as const) {
      const rest: Record<string, unknown> = { ...body };
      delete rest[key];
      expect(accepts(rest), key).toBe(false);
    }
    for (const extra of [{ anchor_date: '2030-01-07' }, { name: 'B' }, { layers: [] }]) expect(accepts({ ...body, ...extra }), JSON.stringify(extra)).toBe(false);
    expect(accepts({ ...body, expected: { ...version, anchor_date: '2030-01-07' } })).toBe(false);
    expect(accepts({ ...body, expected: null })).toBe(false);
  });

  it('an ISO weekday 1..7 and a whole minute HH:MM, in the request and in the version alike', () => {
    for (const [field, value, ok] of [
      ['handoff_dow', 1, true], ['handoff_dow', 7, true], ['handoff_dow', 0, false], ['handoff_dow', 8, false], ['handoff_dow', 1.5, false], ['handoff_dow', '1', false], ['handoff_dow', Number.NaN, false],
      ['handoff_time', '00:00', true], ['handoff_time', '23:59', true], ['handoff_time', '24:00', false], ['handoff_time', '9:00', false], ['handoff_time', '10:00:00', false], ['handoff_time', '10:60', false], ['handoff_time', null, false],
    ] as const) {
      expect(accepts({ ...body, [field]: value }), `${field} ${String(value)}`).toBe(ok);
      expect(accepts({ ...body, expected: { ...version, [field]: value } }), `expected ${field} ${String(value)}`).toBe(ok);
    }
    expect(ScheduleHandoffVersion.safeParse(version).success).toBe(true);
  });
});

describe('T-261: swap requests: every status, decline, cancel, my requests', () => {
  const swap = { id: ID, schedule_id: ID, from_user_id: ID, to_user_id: ID, starts_at: AT, ends_at: LATER, status: 'pending', created_at: AT, decided_at: null };

  it('a request carries its status, when it was made and when it was decided', () => {
    for (const status of SWAP_STATUSES) expect(SwapRequest.safeParse({ ...swap, status, decided_at: status === 'pending' ? null : LATER }).success, status).toBe(true);
    expect(SwapRequest.safeParse({ ...swap, status: 'rejected' }).success).toBe(false);
    expect(SwapRequest.safeParse({ ...swap, created_at: undefined }).success).toBe(false);
    expect(SwapRequest.safeParse({ ...swap, decided_at: undefined }).success).toBe(false);
  });

  it('accept, decline and cancel: bodiless POSTs of an engineer, idempotent and audited; the person asked answers with swaps.accept (T-469)', () => {
    // Accept and decline are the answer of the person asked (Q-58: also a limited one); cancelling stays with asking (schedules.manage).
    const cases = [[swapRequestsDecline, 'decline', 'swaps.accept'], [swapRequestsCancel, 'cancel', 'schedules.manage'], [swapRequestsAccept, 'accept', 'swaps.accept']] as const;
    for (const [e, verb, action] of cases) {
      expect([e.method, e.path, e.action, e.minRole, e.idempotent, e.audited, e.responses[0]?.status], verb).toEqual(['POST', `/api/v1/swap-requests/{id}/${verb}`, action, 'engineer', true, true, 200]);
      expect(z.safeParse(e.body, undefined).success).toBe(true);
      expect(z.safeParse(e.body, { reason: 'busy' }).success).toBe(false);
      expect(e.response).toBe(SwapRequest);
    }
  });

  it('my requests: a viewing route of the person, paged, filtered by status and direction', () => {
    expect([meSwapRequests.method, meSwapRequests.path, meSwapRequests.action, meSwapRequests.minRole, meSwapRequests.audited]).toEqual(['GET', '/api/v1/me/swap-requests', 'schedules.view', 'viewer', false]);
    expect(meSwapRequests.query.parse({})).toEqual({ limit: 50 });
    expect(meSwapRequests.query.parse({ status: 'pending', direction: 'incoming', limit: '200', cursor: 'abc' })).toEqual({ status: 'pending', direction: 'incoming', limit: 200, cursor: 'abc' });
    for (const bad of [{ status: 'open' }, { direction: 'both' }, { limit: '0' }, { limit: '201' }, { user_id: ID }, { status: ['pending', 'accepted'] }]) {
      expect(meSwapRequests.query.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(z.safeParse(meSwapRequests.response, { items: [swap], next_cursor: null }).success).toBe(true);
    expect(z.safeParse(meSwapRequests.response, { items: [swap] }).success).toBe(false);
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
