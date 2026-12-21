import { describe, expect, it } from 'vitest';
import type { Actor } from '../../app/public';
import { assertCheckBody, assertServiceBody, parseDiscoveries } from './contract';
import { addressOf, canAddDiscovered, canSeeDiscoveries, discoveryEnvOf, itemKey, quickAddOf } from './discovery';

const AGENT = '00000000-0000-4000-8000-0000000000a1';
const PROD = '00000000-0000-4000-8000-0000000000e1';
const STAGING = '00000000-0000-4000-8000-0000000000e2';
const DEV = '00000000-0000-4000-8000-0000000000e3';
const ENVS = [{ id: DEV, key: 'development' }, { id: STAGING, key: 'staging' }, { id: PROD, key: 'production' }];

describe('parseDiscoveries', () => {
  const answer = (extra: Record<string, unknown> = {}) => ({ agent_id: AGENT, discovered_at: '2026-12-21T10:00:00.000Z', items: [{ kind: 'postgres', host: '10.0.4.12', port: 5432 }], ...extra });

  it('reads the answer of the agent asked', () => {
    expect(parseDiscoveries(answer(), AGENT)).toEqual({ reportedAt: '2026-12-21T10:00:00.000Z', items: [{ kind: 'postgres', host: '10.0.4.12', port: 5432 }] });
    // the id compares without case, as the server answers it
    expect(parseDiscoveries(answer({ agent_id: AGENT.toUpperCase() }), AGENT)).not.toBeNull();
  });

  it('keeps "reported nothing" apart from "found nothing"', () => {
    expect(parseDiscoveries(answer({ discovered_at: null, items: [] }), AGENT)).toEqual({ reportedAt: null, items: [] });
    expect(parseDiscoveries(answer({ items: [] }), AGENT)).toEqual({ reportedAt: '2026-12-21T10:00:00.000Z', items: [] });
  });

  it('keeps a kind this client does not know (shown, never offered)', () => {
    expect(parseDiscoveries(answer({ items: [{ kind: 'mongodb', host: 'db', port: 27017 }] }), AGENT)?.items).toEqual([{ kind: 'mongodb', host: 'db', port: 27017 }]);
  });

  it.each([
    ['another agent', answer({ agent_id: '00000000-0000-4000-8000-0000000000a2' })],
    ['port 0', answer({ items: [{ kind: 'redis', host: 'r', port: 0 }] })],
    ['port 65536', answer({ items: [{ kind: 'redis', host: 'r', port: 65536 }] })],
    ['a fractional port', answer({ items: [{ kind: 'redis', host: 'r', port: 6379.5 }] })],
    ['a port as text', answer({ items: [{ kind: 'redis', host: 'r', port: '6379' }] })],
    ['an empty host', answer({ items: [{ kind: 'redis', host: '', port: 6379 }] })],
    ['a host over 253', answer({ items: [{ kind: 'redis', host: 'a'.repeat(254), port: 6379 }] })],
    ['an empty kind', answer({ items: [{ kind: '', host: 'r', port: 6379 }] })],
    ['more than 1000 items', answer({ items: Array.from({ length: 1001 }, (_, i) => ({ kind: 'redis', host: `h${String(i)}`, port: 6379 })) })],
    ['no items', { agent_id: AGENT, discovered_at: null }],
    ['not an object', 'nope'],
    ['null', null],
  ])('an answer with %s is unreadable', (_what, raw) => {
    expect(parseDiscoveries(raw, AGENT)).toBeNull();
  });

  it('exactly 1000 items and the edge ports are read', () => {
    const items = Array.from({ length: 1000 }, (_, i) => ({ kind: 'redis', host: `h${String(i)}`, port: i % 2 === 0 ? 1 : 65535 }));
    expect(parseDiscoveries(answer({ items }), AGENT)?.items).toHaveLength(1000);
  });
});

describe('found items', () => {
  it('writes the address as host:port, an IPv6 host in brackets', () => {
    expect(addressOf({ host: '10.0.4.12', port: 5432 })).toBe('10.0.4.12:5432');
    expect(addressOf({ host: 'fd00::12', port: 6379 })).toBe('[fd00::12]:6379');
  });

  it('the key separates kind, host and port', () => {
    expect(itemKey({ kind: 'redis', host: 'a', port: 1 })).not.toBe(itemKey({ kind: 'redis', host: 'a', port: 11 }));
    expect(itemKey({ kind: 'redis', host: 'a1', port: 1 })).not.toBe(itemKey({ kind: 'redis', host: 'a', port: 11 }));
  });

  it('the environment: production when the agent serves it, else its first one in the company order, else none', () => {
    expect(discoveryEnvOf([STAGING, PROD], ENVS)).toBe(PROD);
    expect(discoveryEnvOf([STAGING, DEV], ENVS)).toBe(DEV);
    expect(discoveryEnvOf([STAGING], ENVS)).toBe(STAGING);
    expect(discoveryEnvOf([], ENVS)).toBeNull();
    // an environment the screen does not know is never used
    expect(discoveryEnvOf(['00000000-0000-4000-8000-0000000000ff'], ENVS)).toBeNull();
  });

  it('«добавить» = a service of the found type without an address and a tcp check through this agent only', () => {
    const plan = quickAddOf({ kind: 'postgres', host: '10.0.4.12', port: 5432 }, AGENT, PROD);
    expect(plan).toEqual({
      service: { name: '10.0.4.12:5432', type: 'postgres', envs: [{ env_id: PROD, base_url: null, enabled: true }] },
      check: { kind: 'tcp', config: { host: '10.0.4.12', port: 5432 }, run_from: [`agent:${AGENT}`], min_locations: 1 },
    });
    if (plan === null) throw new Error('planned');
    // the contract takes both bodies as they are
    expect(() => { assertServiceBody(plan.service); }).not.toThrow();
    expect(() => { assertCheckBody(plan.check); }).not.toThrow();
    expect(quickAddOf({ kind: 'redis', host: 'fd00::20', port: 6379 }, AGENT, PROD)?.service.name).toBe('[fd00::20]:6379');
  });

  it.each([
    ['a kind this client does not know', { kind: 'mongodb', host: '10.0.4.40', port: 27017 }, PROD],
    ['no environment', { kind: 'redis', host: '10.0.4.20', port: 6379 }, null],
    ['an IPv6 host with a zone', { kind: 'redis', host: 'fe80::1%eth0', port: 6379 }, PROD],
    ['a host that is not a name', { kind: 'redis', host: 'a..b', port: 6379 }, PROD],
    ['a name over 120 characters', { kind: 'redis', host: `${'a'.repeat(60)}.${'b'.repeat(60)}`, port: 6379 }, PROD],
  ])('is not offered for %s', (_what, item, env) => {
    expect(quickAddOf(item, AGENT, env)).toBeNull();
  });
});

describe('who sees and who adds', () => {
  const actor = (role: string, unrestrictedScope = true): Actor => ({ role, unrestrictedScope, environmentIds: [PROD], companyEnvironmentIds: [PROD] });

  it('sees: every role of the whole company; a limited member, an unknown role and no company do not', () => {
    for (const role of ['viewer', 'engineer', 'admin', 'owner']) expect(canSeeDiscoveries(actor(role))).toBe(true);
    expect(canSeeDiscoveries(actor('engineer', false))).toBe(false);
    expect(canSeeDiscoveries(actor('root'))).toBe(false);
    expect(canSeeDiscoveries(actor(''))).toBe(false);
  });

  it('adds: an engineer and up, in an environment of their reach; a viewer never; no environment never', () => {
    expect(canAddDiscovered(actor('viewer'), PROD)).toBe(false);
    for (const role of ['engineer', 'admin', 'owner']) expect(canAddDiscovered(actor(role), PROD)).toBe(true);
    expect(canAddDiscovered(actor('engineer', false), PROD)).toBe(true);
    expect(canAddDiscovered(actor('engineer', false), STAGING)).toBe(false);
    expect(canAddDiscovered(actor('owner'), null)).toBe(false);
  });
});
