// The rows of the incident engine are read by the notifier through IncidentNotifySchema: a row it refuses fails as unreadable and
// nobody is paged. Every output of notifications.ts must pass that schema (reason length, uuid shape, index bounds).
import { type Incident, resolve } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { IncidentNotifySchema } from '../notifier/core/payload.ts';
import { notificationsOf, recoveryOf } from './notifications.ts';

const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const REASONS = ['opened', 'maintenance_ended', 'first_notice', 'repeat', 'escalation', 'severity_raised', 'critical_in_quiet_root'];

const incident: Incident = {
  id: INCIDENT,
  kind: 'check',
  envId: ENV,
  rootCheckId: CHECK,
  rootServiceId: SERVICE,
  agentId: null,
  severity: 'critical',
  status: 'triggered',
  startedAt: 1_000_000,
  ackedAt: null,
  ackedBy: null,
  resolvedAt: null,
  escalated: false,
  escalationLevel: 0,
  planBase: 0,
  lastNotifiedAt: 1_000_000,
  lastStepAt: 1_000_000,
  lastAlertAt: 1_000_000,
  escalateAt: null,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: 990_000,
  closedRoundAt: null,
};

describe('rows of the incident engine are read by the notifier', () => {
  it('every known reason, with and without an index, passes IncidentNotifySchema (and keeps its audience and index)', () => {
    for (const severity of ['warning', 'critical'] as const) {
      for (const index of [undefined, 0, 7, 1_000_000]) {
        const events = REASONS.map((reason) => ({
          type: 'notified' as const,
          at: 1,
          actorId: null,
          data: index === undefined ? { reason } : { reason, index },
        }));
        const out = notificationsOf({ incidentId: INCIDENT, envId: ENV, severity, events });
        expect(out).toHaveLength(REASONS.length);
        for (const payload of out) expect(IncidentNotifySchema.parse(payload)).toEqual(payload);
        expect(out.find((p) => p.reason === 'escalation')?.index).toBe(index);
        expect(out.filter((p) => p.reason !== 'escalation').every((p) => p.index === undefined)).toBe(true);
      }
    }
  });

  it('an unknown reason goes to the current audience of the incident, is reported and still passes the schema', () => {
    const seen: string[] = [];
    const events = [{ type: 'notified' as const, at: 1, actorId: null, data: { reason: 'something_new' } }];
    const [payload] = notificationsOf({ incidentId: INCIDENT, envId: ENV, severity: 'warning', events }, (reason) => seen.push(reason));
    expect(seen).toEqual(['something_new']);
    expect(IncidentNotifySchema.parse(payload)).toMatchObject({ audience: 'incident', reason: 'something_new' });
  });

  it('the recovery row passes IncidentNotifySchema', () => {
    const closed = resolve(incident, { at: 5, actorId: null, reason: 'auto', ackOnResolve: 'leave_null', roundAt: 4 });
    if (closed.kind !== 'changed') throw new Error('expected a change');
    const { incidentId, patch, expect: ex, events, timers } = closed;
    const payload = recoveryOf({ incidentId, incident: closed.incident, patch, expect: ex, events, timers, notifyRecovery: true }, ENV, 'critical');
    expect(payload).not.toBeNull();
    expect(IncidentNotifySchema.parse(payload)).toMatchObject({ reason: 'recovery', audience: 'recovery', incidentId: INCIDENT });
  });
});
