// DZ-30 (T-546): the working cloud locations of an installation (config.ts CLOUD_LOCATIONS) and what the engine makes of them.
import { randomBytes } from 'node:crypto';
import { judgeRound, type Round } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../config.ts';
import { INTERIM_ALERT_RULES } from './alert-rules.ts';
import { applyAlertRules, countedLocations } from './engine.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';
import { ALL_CLOUD_LOCATIONS, expectedLocations, withWorkingLocations } from './rounds.ts';

const AGENT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const AGENT = `agent:${AGENT_ID}`;
const FRA = new Set(['fra']);

const base = {
  DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
  AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
  REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
  WORKER_NOTIFIER: 'off',
  ENCRYPTION_KEY: `k1:active:${randomBytes(32).toString('base64')}`,
};

function failure(env: Record<string, string>): string {
  try {
    loadConfig({ ...base, ...env });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('no error');
}

describe('CLOUD_LOCATIONS', () => {
  it('unset or empty: the locations of this worker, or every region when it runs none (the behaviour before T-546)', () => {
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'fra' }).cloudLocations).toEqual(['fra']);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'hel,fra', CLOUD_LOCATIONS: ' ' }).cloudLocations).toEqual(['fra', 'hel']);
    expect(loadConfig(base).cloudLocations).toEqual(['fra', 'hel', 'msk']);
    // The production compose passes an empty value when the environment file has none: the same as unset.
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'fra', CLOUD_LOCATIONS: '' })).toMatchObject({ cloudLocations: ['fra'], cloudLocationsFrom: 'worker_locations' });
    expect(loadConfig(base).cloudLocationsFrom).toBe('all_regions');
    expect(loadConfig({ ...base, CLOUD_LOCATIONS: 'none' }).cloudLocationsFrom).toBe('set');
  });

  it('set: the list in the order of the regions; none: no cloud location works', () => {
    expect(loadConfig({ ...base, CLOUD_LOCATIONS: 'msk, fra,fra' }).cloudLocations).toEqual(['fra', 'msk']);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'fra', CLOUD_LOCATIONS: 'hel,fra' }).cloudLocations).toEqual(['fra', 'hel']);
    expect(loadConfig({ ...base, CLOUD_LOCATIONS: 'none' }).cloudLocations).toEqual([]);
  });

  it('refuses an unknown location and a worker location outside the list, naming the variable and never the value', () => {
    expect(failure({ CLOUD_LOCATIONS: 'fra,secret-value' })).toBe('CLOUD_LOCATIONS: unknown location (allowed: fra, hel, msk)');
    expect(failure({ CLOUD_LOCATIONS: 'fra,' })).toBe('CLOUD_LOCATIONS: unknown location (allowed: fra, hel, msk)');
    expect(failure({ WORKER_LOCATIONS: 'fra,hel', CLOUD_LOCATIONS: 'fra' })).toBe('WORKER_LOCATIONS: a location this worker runs is not in CLOUD_LOCATIONS');
    expect(failure({ WORKER_LOCATIONS: 'fra', CLOUD_LOCATIONS: 'none' })).toBe('WORKER_LOCATIONS: a location this worker runs is not in CLOUD_LOCATIONS');
  });
});

describe('expectedLocations with the working locations', () => {
  it('never expects a cloud location without a probe; agents and the order stay', () => {
    expect(expectedLocations(['fra', 'hel', AGENT], new Set(), FRA)).toEqual([
      { location: 'fra', source: 'cloud', offline: false },
      { location: AGENT, source: 'agent', offline: false },
    ]);
    // A check only from a location without a probe: no round (the writer creates none).
    expect(expectedLocations(['hel', 'msk'], new Set(), FRA)).toEqual([]);
    expect(expectedLocations(['hel', AGENT], new Set([AGENT_ID]), FRA)).toEqual([{ location: AGENT, source: 'agent', offline: true }]);
  });

  it('without a list: every known region, as before', () => {
    expect(expectedLocations(['fra', 'hel', 'msk'], new Set())).toHaveLength(3);
    expect(expectedLocations(['fra', 'hel'], new Set(), ALL_CLOUD_LOCATIONS)).toHaveLength(2);
  });
});

describe('withWorkingLocations: a stored round as the engine judges it', () => {
  const round = (over: Partial<Round> = {}): Round => ({
    at: 1_000,
    deadlineAt: 60_000,
    expected: [
      { location: 'fra', source: 'cloud', offline: false },
      { location: 'hel', source: 'cloud', offline: false },
      { location: AGENT, source: 'agent', offline: false },
    ],
    results: [{ location: 'fra', outcome: 'fail' }],
    verdict: null,
    ...over,
  });

  it('an undecided round stops waiting for a location that lost its probe', () => {
    const quorum = { ...INTERIM_ENGINE_PARAMS.quorum, minLocations: 1 };
    const stored = round({ results: [{ location: 'fra', outcome: 'fail' }, { location: AGENT, outcome: 'ok' }] });
    expect(judgeRound(stored, 2_000, quorum)).toEqual({ status: 'pending', decideAt: 60_000 });
    const judged = withWorkingLocations(stored, FRA);
    expect(judged.expected.map((e) => e.location)).toEqual(['fra', AGENT]);
    expect(judgeRound(judged, 2_000, quorum)).toMatchObject({ status: 'judged', verdict: 'fail' });
  });

  it('leaves a decided round, a round with nothing to drop and a round that would keep nobody as stored', () => {
    const decided = round({ verdict: 'blind' });
    expect(withWorkingLocations(decided, FRA)).toBe(decided);
    const all = round();
    expect(withWorkingLocations(all, ALL_CLOUD_LOCATIONS)).toBe(all);
    const helOnly = round({ expected: [{ location: 'hel', source: 'cloud', offline: false }] });
    expect(withWorkingLocations(helOnly, FRA)).toBe(helOnly);
  });
});

describe('the quorum counts only working cloud locations', () => {
  it('countedLocations drops a location without a probe', () => {
    expect(countedLocations({ kind: 'http', runFrom: ['fra', 'hel'] }, INTERIM_ENGINE_PARAMS)).toBe(2);
    expect(countedLocations({ kind: 'http', runFrom: ['fra', 'hel'] }, INTERIM_ENGINE_PARAMS, FRA)).toBe(1);
    expect(countedLocations({ kind: 'http', runFrom: ['hel', AGENT] }, INTERIM_ENGINE_PARAMS, FRA)).toBeNull();
  });

  it('a rules quorum above the working locations is clamped to them (never below the check column)', () => {
    const check = { kind: 'http' as const, runFrom: ['fra', 'hel', 'msk'], flapN: 2, flapM: 3, minLocations: 1 };
    const rules = { ...INTERIM_ALERT_RULES, minLocations: 3 };
    // The check's own column 1 differs from the default 2, so it wins: the rules are not applied.
    expect(applyAlertRules(check, INTERIM_ENGINE_PARAMS, rules, FRA).check.minLocations).toBe(1);
    const ruled = { ...check, minLocations: 2 };
    expect(applyAlertRules(ruled, INTERIM_ENGINE_PARAMS, rules)).toMatchObject({ check: { minLocations: 3 }, clamped: false });
    expect(applyAlertRules(ruled, INTERIM_ENGINE_PARAMS, rules, new Set(['fra', 'hel']))).toMatchObject({ check: { minLocations: 2 }, clamped: true });
  });
});
