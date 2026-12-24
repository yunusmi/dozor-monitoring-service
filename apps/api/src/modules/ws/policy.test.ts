// Isolation rules without sockets: which environments a member gets, which events reach a subscription.
import { describe, expect, it } from 'vitest';
import { WS_EVENT_TYPES, type WsServerEvent } from '@dozor/contracts/ws';
import { COMPANY_WIDE_EVENTS, incidentOf, mayReceive, pagedCandidate, resolveSubscription } from './policy.ts';

const ORG = '0190a5b0-0000-7000-8000-00000000000a';
const OTHER_ORG = '0190a5b0-0000-7000-8000-00000000000b';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const FOREIGN_ENV = '0190a5b0-0000-7000-8000-0000000000f1';
const COMPANY = [PROD, STAGE];

const event = (type: WsServerEvent['type'], envId: string | null, orgId = ORG) => ({ type, org_id: orgId, env_id: envId });

describe('resolveSubscription', () => {
  it('an unlimited member gets the asked environments of the company, nothing of another company', () => {
    const sub = resolveSubscription(ORG, { role: 'viewer', envScope: null }, COMPANY, [PROD, STAGE, FOREIGN_ENV]);
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([PROD, STAGE]), unlimited: true, pagedEnvIds: new Set() });
  });

  it('a limited member gets only the environments of its scope, whatever the client asks for', () => {
    const sub = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE] }, COMPANY, [PROD, STAGE]);
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([STAGE]), unlimited: false, pagedEnvIds: new Set([PROD]) });
  });

  it('a scope entry that is not an environment of the company (deleted, foreign) is never subscribed', () => {
    const sub = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE, FOREIGN_ENV] }, COMPANY, [FOREIGN_ENV, STAGE]);
    expect(sub?.envIds).toEqual(new Set([STAGE]));
  });

  it('ids are compared case-insensitively and stored lower-case', () => {
    const sub = resolveSubscription(ORG.toUpperCase(), { role: 'engineer', envScope: [STAGE.toUpperCase()] }, COMPANY, [STAGE.toUpperCase()]);
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([STAGE]), unlimited: false, pagedEnvIds: new Set([PROD]) });
  });

  it('no member, or a limited owner (a corrupt record), gets no subscription', () => {
    expect(resolveSubscription(ORG, null, COMPANY, [PROD])).toBeNull();
    expect(resolveSubscription(ORG, { role: 'owner', envScope: [PROD] }, COMPANY, [PROD])).toBeNull();
  });

  it('an empty scope or an empty request subscribes to no environment', () => {
    expect(resolveSubscription(ORG, { role: 'viewer', envScope: [] }, COMPANY, [PROD])?.envIds.size).toBe(0);
    expect(resolveSubscription(ORG, { role: 'viewer', envScope: null }, COMPANY, [])?.envIds.size).toBe(0);
  });
});

describe('mayReceive', () => {
  const unlimited = { orgId: ORG, envIds: new Set([PROD]), unlimited: true, pagedEnvIds: new Set<string>() };
  const limited = { orgId: ORG, envIds: new Set([STAGE]), unlimited: false, pagedEnvIds: new Set([PROD]) };

  it('an event of another company never reaches a subscription, whatever its environment', () => {
    for (const type of WS_EVENT_TYPES) {
      expect(mayReceive(unlimited, event(type, PROD, OTHER_ORG))).toBe(false);
      expect(mayReceive(unlimited, event(type, null, OTHER_ORG))).toBe(false);
    }
  });

  it('an event of an environment reaches only subscriptions of that environment', () => {
    for (const type of WS_EVENT_TYPES) {
      expect(mayReceive(unlimited, event(type, PROD))).toBe(true);
      expect(mayReceive(unlimited, event(type, STAGE))).toBe(false);
      expect(mayReceive(limited, event(type, PROD))).toBe(false);
      expect(mayReceive(limited, event(type, STAGE.toUpperCase()))).toBe(true);
    }
  });

  it('a company-wide event (no environment) reaches a limited member only for company-wide objects', () => {
    for (const type of WS_EVENT_TYPES) {
      expect(mayReceive(unlimited, event(type, null))).toBe(true);
      expect(mayReceive(limited, event(type, null))).toBe(COMPANY_WIDE_EVENTS.has(type));
    }
    expect([...COMPANY_WIDE_EVENTS]).toEqual(['schedule.changed']);
  });
});

describe('pagedCandidate (T-478: the person paged about an incident outside their environments)', () => {
  const INCIDENT = '0190a5b0-0000-7000-8000-0000000000d1';
  const full = (type: WsServerEvent['type'], envId: string | null, orgId = ORG): WsServerEvent =>
    type === 'incident.event'
      ? { type, org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { incident_id: INCIDENT.toUpperCase(), event_id: INCIDENT, event_type: 'ack' } }
      : type.startsWith('incident.')
        ? ({ type, org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { incident_id: INCIDENT, number: 1, status: 'triggered', severity: 'critical' } } as WsServerEvent)
        : type === 'schedule.changed'
          ? { type, org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { schedule_id: INCIDENT } }
          : type === 'service.state'
            ? { type, org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { service_id: INCIDENT, state: 'critical' } }
            : type === 'agent.status'
              ? { type, org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { agent_id: INCIDENT, status: 'online' } }
              : { type: 'check.result', org_id: orgId, env_id: envId, at: '2026-12-24T10:00:00.000Z', data: { check_id: INCIDENT, location: 'x', ok: true, latency_ms: 1, status: 200 } };

  it('a limited member: only incident events of a live environment outside the scope, of their company', () => {
    const limited = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE] }, COMPANY, [STAGE]);
    if (limited === null) throw new Error('no subscription');
    for (const type of WS_EVENT_TYPES) {
      expect([type, pagedCandidate(limited, full(type, PROD))]).toEqual([type, type.startsWith('incident.') ? INCIDENT : null]);
      expect(pagedCandidate(limited, full(type, PROD, OTHER_ORG))).toBeNull();
      expect(pagedCandidate(limited, full(type, null))).toBeNull();
      // Their own environment goes by mayReceive; an environment that is not live (archived, foreign) opens nothing.
      expect(pagedCandidate(limited, full(type, STAGE))).toBeNull();
      expect(pagedCandidate(limited, full(type, FOREIGN_ENV))).toBeNull();
    }
  });

  it('an unlimited member is never a candidate (an environment it did not ask for stays unasked)', () => {
    const unlimited = resolveSubscription(ORG, { role: 'viewer', envScope: null }, COMPANY, [STAGE]);
    if (unlimited === null) throw new Error('no subscription');
    expect(unlimited.pagedEnvIds.size).toBe(0);
    for (const type of WS_EVENT_TYPES) expect(pagedCandidate(unlimited, full(type, PROD))).toBeNull();
  });

  it('a limited member who did not ask for an environment of their scope gets no page way into it', () => {
    const limited = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE, PROD] }, COMPANY, [STAGE]);
    if (limited === null) throw new Error('no subscription');
    expect(pagedCandidate(limited, full('incident.acked', PROD))).toBeNull();
  });

  it('incidentOf names the incident of every incident event, lower case, and nothing else', () => {
    expect(incidentOf(full('incident.event', PROD))).toBe(INCIDENT);
    expect(incidentOf(full('check.result', PROD))).toBeNull();
    expect(incidentOf(full('schedule.changed', null))).toBeNull();
  });
});
