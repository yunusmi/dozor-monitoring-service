import { describe, expect, it } from 'vitest';
import { ROLES } from '../session/types';
import { KNOWN_ERROR_CODES, KNOWN_WS_EVENT_TYPES, parseServerEvent } from './contracts';
import { resourcesForEvent } from './invalidation';

describe('adapter over @dozor/contracts', () => {
  it('the web role list is the server role list (ascending power)', async () => {
    const { ROLES: serverRoles } = await import('@dozor/contracts/common');
    expect([...serverRoles].reverse()).toEqual([...ROLES]);
  });

  it('knows the codes the UI switches on', () => {
    for (const code of ['unauthenticated', 'forbidden', 'rate_limited', 'validation_failed']) expect(KNOWN_ERROR_CODES).toContain(code);
  });

  it('every server event type invalidates something (a new type in the contract fails here until it is mapped)', () => {
    for (const type of KNOWN_WS_EVENT_TYPES) expect(resourcesForEvent(type).length, type).toBeGreaterThan(0);
    expect(resourcesForEvent('not.a.real.event')).toEqual([]);
  });

  it('parseServerEvent tells unknown from malformed', () => {
    expect(parseServerEvent({ type: 'future.thing' })).toEqual({ ok: false, reason: 'unknown_type' });
    expect(parseServerEvent({ type: 'service.state' })).toEqual({ ok: false, reason: 'invalid' });
    expect(parseServerEvent(null)).toEqual({ ok: false, reason: 'invalid' });
  });
});
