// Isolation rules without sockets: which environments a member gets, which events reach a subscription.
import { describe, expect, it } from 'vitest';
import { WS_EVENT_TYPES, type WsServerEvent } from '@dozor/contracts/ws';
import { COMPANY_WIDE_EVENTS, mayReceive, resolveSubscription } from './policy.ts';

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
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([PROD, STAGE]), unlimited: true });
  });

  it('a limited member gets only the environments of its scope, whatever the client asks for', () => {
    const sub = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE] }, COMPANY, [PROD, STAGE]);
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([STAGE]), unlimited: false });
  });

  it('a scope entry that is not an environment of the company (deleted, foreign) is never subscribed', () => {
    const sub = resolveSubscription(ORG, { role: 'engineer', envScope: [STAGE, FOREIGN_ENV] }, COMPANY, [FOREIGN_ENV, STAGE]);
    expect(sub?.envIds).toEqual(new Set([STAGE]));
  });

  it('ids are compared case-insensitively and stored lower-case', () => {
    const sub = resolveSubscription(ORG.toUpperCase(), { role: 'engineer', envScope: [STAGE.toUpperCase()] }, COMPANY, [STAGE.toUpperCase()]);
    expect(sub).toEqual({ orgId: ORG, envIds: new Set([STAGE]), unlimited: false });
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
  const unlimited = { orgId: ORG, envIds: new Set([PROD]), unlimited: true };
  const limited = { orgId: ORG, envIds: new Set([STAGE]), unlimited: false };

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
