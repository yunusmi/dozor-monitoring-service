import { describe, expect, it } from 'vitest';
import type { StoredCheck } from './contract';
import { ENGINE_AGENTS_IN_QUORUM, formMinLocations, quorumShortfall, quorumWarning, type AgentsInQuorum } from './quorum';

const AGENT = 'agent:00000000-0000-4000-8000-000000000b01';
const AGENT2 = 'agent:00000000-0000-4000-8000-000000000b02';
const short = (runFrom: readonly string[], min: number | null, mode: AgentsInQuorum = ENGINE_AGENTS_IN_QUORUM, kind = 'http') => quorumShortfall(kind, runFrom, min, mode);

describe('quorumShortfall: the quorum of a check can never be met (T-423, Q-20)', () => {
  it('mirrors the engine as it runs now: agents confirm alone (Q-41 interim)', () => {
    expect(ENGINE_AGENTS_IN_QUORUM).toBe('confirms_alone');
  });

  it('fewer cloud locations than min_locations: short, by the counted locations and min_locations', () => {
    expect(short(['fra'], 2)).toEqual({ counted: 1, required: 2, agents: 'none' });
    expect(short(['fra', 'hel'], 3)).toEqual({ counted: 2, required: 3, agents: 'none' });
    expect(short(['fra'], 10)).toEqual({ counted: 1, required: 10, agents: 'none' });
  });

  it('exactly min_locations, or more, can be met (the boundary)', () => {
    expect(short(['fra'], 1)).toBeNull();
    expect(short(['fra', 'hel'], 2)).toBeNull();
    expect(short(['fra', 'hel', 'msk'], 2)).toBeNull();
  });

  it('a location listed twice counts once (a round expects each location once)', () => {
    expect(short(['fra', 'fra'], 2)).toEqual({ counted: 1, required: 2, agents: 'none' });
  });

  it('agent-only: no quorum, any one agent confirms whatever min_locations says', () => {
    expect(short([AGENT], 2)).toBeNull();
    expect(short([AGENT, AGENT2], 5)).toBeNull();
    expect(short([AGENT], 3, 'counts_as_location')).toBeNull();
  });

  it('clouds and agents under "confirms_alone": agents are not counted, a failing agent still opens', () => {
    // allowed by the API (2 locations, min 2) and made by the earlier web form: the clouds alone can never confirm
    expect(short(['fra', AGENT], 2)).toEqual({ counted: 1, required: 2, agents: 'confirm' });
    expect(short(['fra', 'hel', AGENT], 2)).toBeNull();
  });

  it('the other readings of Q-41 are explicit parameters', () => {
    expect(short(['fra', AGENT], 2, 'counts_as_location')).toBeNull();
    expect(short(['fra', AGENT], 3, 'counts_as_location')).toEqual({ counted: 2, required: 3, agents: 'none' });
    expect(short(['fra', AGENT], 2, 'never_confirms')).toEqual({ counted: 1, required: 2, agents: 'ignored' });
  });

  it('entries a round does not expect (unknown text, a malformed agent) count for nothing', () => {
    expect(short(['fra', 'mars', 'agent:nope', 'AGENT:00000000-0000-4000-8000-000000000b01'], 2)).toEqual({ counted: 1, required: 2, agents: 'none' });
    expect(short(['mars'], 2)).toBeNull();
    expect(short([], 2)).toBeNull();
  });

  it('a heartbeat has no quorum', () => {
    expect(short(['fra'], 2, ENGINE_AGENTS_IN_QUORUM, 'heartbeat')).toBeNull();
  });

  it('a min_locations that is unknown or not one the engine runs with is no warning, never a made-up number', () => {
    for (const bad of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(short(['fra'], bad), String(bad)).toBeNull();
    }
  });

  it('a long list is read whole: a location at its end counts', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => `x${String(i)}`);
    expect(short([...many, 'fra'], 2)).toEqual({ counted: 1, required: 2, agents: 'none' });
    expect(short([...many, 'fra', 'hel'], 2)).toBeNull();
  });
});

describe('quorumWarning: one text per case', () => {
  it('names the counted locations and min_locations', () => {
    expect(quorumWarning({ counted: 1, required: 2, agents: 'none' })).toEqual({ key: 'quorumShort', params: { have: 1, need: 2 } });
    expect(quorumWarning({ counted: 1, required: 3, agents: 'confirm' })).toEqual({ key: 'quorumShortAgents', params: { have: 1, need: 3 } });
    expect(quorumWarning({ counted: 2, required: 3, agents: 'ignored' })).toEqual({ key: 'quorumShortClouds', params: { have: 2, need: 3 } });
  });
});

describe('formMinLocations: what K1 judges', () => {
  const stored: StoredCheck = { id: 'c', serviceId: 's', kind: 'http', config: {}, severity: 'critical', intervalS: 30, timeoutMs: 5000, runFrom: ['fra'], envIds: null, minLocations: 2 };

  it('a new check: the contract default 1', () => {
    expect(formMinLocations(null, null, false)).toBe(1);
  });

  it('a saved check keeps its stored value while nothing is or can be saved', () => {
    expect(formMinLocations(stored, { kind: 'send', body: { kind: 'http', min_locations: 1 } }, true)).toBe(2);
    expect(formMinLocations(stored, null, false)).toBe(2);
    expect(formMinLocations(stored, { kind: 'invalid' }, false)).toBe(2);
    expect(formMinLocations(stored, { kind: 'foreign' }, false)).toBe(2);
    expect(formMinLocations(stored, { kind: 'send', body: { kind: 'http', severity: 'warning' } }, false)).toBe(2);
  });

  it('a change that sends min_locations shows the value it sends', () => {
    expect(formMinLocations(stored, { kind: 'send', body: { kind: 'http', min_locations: 1 } }, false)).toBe(1);
  });
});
