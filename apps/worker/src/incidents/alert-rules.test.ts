// The alert rules in the engine (T-339): reading a stored document field by field at the bounds of the contract, the merge of the company
// defaults with the override of an environment, fail closed to the interim rules, the check's own columns, the cooldowns, and what the
// engine changes (nothing but the flapping pair, the quorum and the cooldowns).
import { AlertRulesRequest } from '@dozor/contracts/alerting';
import { THRESHOLD_METRICS } from '@dozor/core/checks';
import { decideRepeatNotification, type Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import {
  type AlertRules,
  CHECK_COLUMN_DEFAULTS,
  CHECK_COLUMN_MODES,
  type CheckColumnsVsRules,
  clampQuorum,
  cooldownsMs,
  effectiveColumns,
  QUORUM_ABOVE_LOCATIONS_MODES,
  type QuorumAboveLocations,
  INTERIM_ALERT_RULES,
  parseRulesPart,
  type ParsedPart,
  resolveRules,
  RULE_BOUNDS,
} from './alert-rules.ts';
import { applyAlertRules, countedLocations } from './engine.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';

/** The interim rules as a stored document (snake case, the contract's shape). */
const interimDoc = (): Record<string, unknown> => ({
  flap_n: 2,
  flap_m: 3,
  min_locations: 2,
  cooldown_warning_min: 15,
  cooldown_critical_min: 5,
  orphan_close_days: 7,
  max_open_days: null,
  thresholds: structuredClone(INTERIM_ALERT_RULES.thresholds),
});
const ok = (value: unknown): Extract<ParsedPart, { ok: true }> => {
  const parsed = parseRulesPart(value);
  if (!parsed.ok) throw new Error(`expected a usable document, got field ${parsed.field}`);
  return parsed;
};
const fieldOf = (value: unknown): string | null => {
  const parsed = parseRulesPart(value);
  return parsed.ok ? null : parsed.field;
};

describe('interim rules', () => {
  it('are BUSINESS_LOGIC 4 and the API interim document: 2 of 3, two locations, 15 / 5 min, orphans after 7 days, never by age', () => {
    expect(INTERIM_ALERT_RULES).toMatchObject({ flapN: 2, flapM: 3, minLocations: 2, cooldownWarningMin: 15, cooldownCriticalMin: 5, orphanCloseDays: 7, maxOpenDays: null });
    expect(INTERIM_ALERT_RULES.thresholds).toEqual({
      node: { disk: { warning: 80, critical: 95 }, memory: { warning: 85, critical: 95 }, cpu: { warning: 90, critical: 98 } },
      ssl: { ssl_days: { warning: 14, critical: 3 } },
    });
    // The engine's own interim cooldowns are the same 15 / 5 min.
    expect(cooldownsMs(INTERIM_ALERT_RULES, 1)).toEqual(INTERIM_ENGINE_PARAMS.repeat.cooldownMs);
    expect(Object.isFrozen(INTERIM_ALERT_RULES)).toBe(true);
  });

  it('the interim document is one the contract accepts', () => {
    expect(AlertRulesRequest.safeParse({ defaults: interimDoc(), overrides: [] }).success).toBe(true);
    expect(ok(interimDoc()).ok).toBe(true);
  });
});

describe('parseRulesPart: a stored document read field by field', () => {
  it('a document that is not an object is unusable', () => {
    for (const value of [null, undefined, 'x', 3, true, [], [interimDoc()]]) expect(fieldOf(value)).toBe('(document)');
  });

  it('an absent field is not set; unknown fields are ignored', () => {
    expect(ok({})).toEqual({ ok: true, part: {} });
    expect(ok({ flap_m: 5, something_new: { x: 1 } })).toEqual({ ok: true, part: { flapM: 5 } });
  });

  const ints = [
    ['flap_n', RULE_BOUNDS.flap, 'flapN'],
    ['flap_m', RULE_BOUNDS.flap, 'flapM'],
    ['min_locations', RULE_BOUNDS.minLocations, 'minLocations'],
    ['cooldown_warning_min', RULE_BOUNDS.cooldownMin, 'cooldownWarningMin'],
    ['cooldown_critical_min', RULE_BOUNDS.cooldownMin, 'cooldownCriticalMin'],
    ['orphan_close_days', RULE_BOUNDS.orphanCloseDays, 'orphanCloseDays'],
  ] as const;

  it.each(ints)('%s: integers from the lower to the upper bound, nothing else', (field, [min, max], name) => {
    // flap_n alone: no flap_m to compare with
    expect(ok({ [field]: min }).part).toEqual({ [name]: min });
    expect(ok({ [field]: max }).part).toEqual({ [name]: max });
    for (const bad of [min - 1, max + 1, min + 0.5, Number.NaN, Number.POSITIVE_INFINITY, `${String(min)}`, null, true, {}]) {
      expect(fieldOf({ [field]: bad })).toBe(field);
    }
  });

  it('max_open_days: null is "never", 1..3650 days, nothing else', () => {
    expect(ok({ max_open_days: null }).part).toEqual({ maxOpenDays: null });
    expect(ok({ max_open_days: 1 }).part).toEqual({ maxOpenDays: 1 });
    expect(ok({ max_open_days: 3650 }).part).toEqual({ maxOpenDays: 3650 });
    for (const bad of [0, 3651, 1.5, '30', Number.NaN]) expect(fieldOf({ max_open_days: bad })).toBe('max_open_days');
  });

  it('flap_n above flap_m in one document is unusable; equal is fine', () => {
    expect(fieldOf({ flap_n: 4, flap_m: 3 })).toBe('flap_n');
    expect(ok({ flap_n: 3, flap_m: 3 }).part).toEqual({ flapN: 3, flapM: 3 });
  });

  it('thresholds: known check kinds, at most 20 metrics a kind, levels 0..1e9 or null', () => {
    const t = (thresholds: unknown): string | null => fieldOf({ thresholds });
    expect(t({})).toBeNull();
    expect(t({ http: { p95: { warning: 0, critical: RULE_BOUNDS.level[1] } } })).toBeNull();
    expect(t({ node: { disk: { warning: 80, critical: null } } })).toBeNull();
    expect(t({ weather: { rain: { warning: 1, critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { disk: { warning: -1, critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { disk: { warning: 1, critical: RULE_BOUNDS.level[1] + 1 } } })).toBe('thresholds');
    expect(t({ node: { disk: { warning: Number.NaN, critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { disk: { warning: '80', critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { disk: { critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { disk: [80, 95] } })).toBe('thresholds');
    expect(t({ node: [] })).toBe('thresholds');
    expect(t([])).toBe('thresholds');
    expect(t(null)).toBe('thresholds');
    const metrics = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${String(i)}`, { warning: 1, critical: 2 }]));
    expect(t({ node: metrics(RULE_BOUNDS.metricsPerKind + 1) })).toBe('thresholds');
    // every metric of core is a name the engine takes, under any known kind; any other name fails closed (review M5)
    expect(t({ node: Object.fromEntries(THRESHOLD_METRICS.map((m) => [m, { warning: 1, critical: 2 }])) })).toBeNull();
    expect(t({ node: { temperature: { warning: 1, critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { Disk: { warning: 1, critical: 2 } } })).toBe('thresholds');
    expect(t({ node: { ['x'.repeat(RULE_BOUNDS.metricName + 1)]: { warning: 1, critical: 2 } } })).toBe('thresholds');
    // a key "__proto__" (JSON.parse makes it an own key) is not a metric: refused, and nothing became a prototype on the way
    expect(fieldOf(JSON.parse('{"thresholds": {"node": {"__proto__": {"warning": 1, "critical": 2}}}}'))).toBe('thresholds');
    expect(fieldOf(JSON.parse('{"thresholds": {"__proto__": {"disk": {"warning": 1, "critical": 2}}}}'))).toBe('thresholds');
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('the bounds are the contract\'s: the contract accepts a value exactly when the engine does', () => {
    const accepts = (field: string, value: unknown): boolean => AlertRulesRequest.safeParse({ defaults: { ...interimDoc(), flap_n: 1, [field]: value }, overrides: [] }).success;
    const reads = (field: string, value: unknown): boolean => parseRulesPart({ ...interimDoc(), flap_n: 1, [field]: value }).ok;
    const cases: [string, readonly number[]][] = [
      ['flap_m', [0, 1, 20, 21]],
      ['min_locations', [0, 1, 10, 11]],
      ['cooldown_warning_min', [-1, 0, 10_080, 10_081]],
      ['cooldown_critical_min', [-1, 0, 10_080, 10_081]],
      ['orphan_close_days', [0, 1, 400, 401]],
      ['max_open_days', [0, 1, 3650, 3651]],
    ];
    for (const [field, values] of cases) for (const value of [...values, 1.5]) expect([field, value, reads(field, value)]).toEqual([field, value, accepts(field, value)]);
    for (const n of [0, 1, 20, 21]) {
      const doc = { ...interimDoc(), flap_n: n, flap_m: 20 };
      expect([n, parseRulesPart(doc).ok]).toEqual([n, AlertRulesRequest.safeParse({ defaults: doc, overrides: [] }).success]);
    }
    // metric keys: the contract bounds them at 100 characters (boundedRecord), like RULE_BOUNDS.metricName; a longer one is refused by
    // both, a known name of any length within it by neither
    expect(RULE_BOUNDS.metricName).toBe(100);
    const keyed = (key: string) => ({ ...interimDoc(), thresholds: { node: { [key]: { warning: 1, critical: 2 } } } });
    expect(AlertRulesRequest.safeParse({ defaults: keyed('x'.repeat(100)), overrides: [] }).success).toBe(true);
    expect(AlertRulesRequest.safeParse({ defaults: keyed('x'.repeat(101)), overrides: [] }).success).toBe(false);
    expect(parseRulesPart(keyed('x'.repeat(101))).ok).toBe(false);
    for (const m of THRESHOLD_METRICS) expect([m, parseRulesPart(keyed(m)).ok]).toEqual([m, AlertRulesRequest.safeParse({ defaults: keyed(m), overrides: [] }).success]);
    for (const level of [-1, 0, 1_000_000_000, 1_000_000_001]) {
      const doc = { ...interimDoc(), thresholds: { node: { disk: { warning: level, critical: null } } } };
      expect([level, parseRulesPart(doc).ok]).toEqual([level, AlertRulesRequest.safeParse({ defaults: doc, overrides: [] }).success]);
    }
  });
});

describe('resolveRules: interim <- company defaults <- environment override', () => {
  it('nothing stored: the interim rules', () => {
    expect(resolveRules(null, null)).toEqual({ rules: INTERIM_ALERT_RULES, problem: null });
  });

  it('a field the company never set falls back to the interim value; the override wins field by field', () => {
    const { rules, problem } = resolveRules(ok({ flap_m: 5, cooldown_warning_min: 30, max_open_days: 30 }), ok({ flap_n: 4, max_open_days: null }));
    expect(problem).toBeNull();
    expect(rules).toEqual({ ...INTERIM_ALERT_RULES, flapN: 4, flapM: 5, cooldownWarningMin: 30, maxOpenDays: null });
  });

  it('an override without defaults is on top of the interim rules', () => {
    expect(resolveRules(null, ok({ min_locations: 3 })).rules).toEqual({ ...INTERIM_ALERT_RULES, minLocations: 3 });
  });

  it('thresholds: the defaults replace the interim list; the override\'s metrics go on top of them', () => {
    const defaults = ok({ thresholds: { node: { disk: { warning: 70, critical: 90 } }, http: { p95: { warning: 2000, critical: 5000 } } } });
    const override = ok({ thresholds: { node: { cpu: { warning: 50, critical: null } }, http: { p95: { warning: 1000, critical: 3000 } } } });
    expect(resolveRules(defaults, override).rules.thresholds).toEqual({
      node: { disk: { warning: 70, critical: 90 }, cpu: { warning: 50, critical: null } },
      http: { p95: { warning: 1000, critical: 3000 } },
    });
    expect(resolveRules(null, override).rules.thresholds).toMatchObject({ ssl: INTERIM_ALERT_RULES.thresholds['ssl'], http: { p95: { warning: 1000 } } });
    expect(resolveRules(defaults, null).rules.thresholds).not.toHaveProperty('ssl');
  });

  it('fail closed: an unusable defaults or override document gives the interim rules, not a mix', () => {
    const custom = ok({ flap_m: 5, cooldown_critical_min: 1 });
    expect(resolveRules({ ok: false, field: 'flap_n' }, custom)).toEqual({ rules: INTERIM_ALERT_RULES, problem: { part: 'defaults', field: 'flap_n' } });
    expect(resolveRules(custom, { ok: false, field: 'thresholds' })).toEqual({ rules: INTERIM_ALERT_RULES, problem: { part: 'override', field: 'thresholds' } });
  });

  it('an effective flap_n above flap_m (defaults 3 of 3, override flap_m 2) gives the interim rules; exactly equal is used', () => {
    expect(resolveRules(ok({ flap_n: 3, flap_m: 3 }), ok({ flap_m: 2 }))).toEqual({ rules: INTERIM_ALERT_RULES, problem: { part: 'effective', field: 'flap_n' } });
    expect(resolveRules(ok({ flap_n: 3, flap_m: 4 }), ok({ flap_m: 3 })).rules).toMatchObject({ flapN: 3, flapM: 3 });
    // interim flap_m 3 under an override flap_n 4 alone
    expect(resolveRules(null, ok({ flap_n: 4 })).problem).toEqual({ part: 'effective', field: 'flap_n' });
  });
});

describe('effectiveColumns: the check\'s own columns against the rules (OPEN, params.rules.checkColumns)', () => {
  const rules: AlertRules = { ...INTERIM_ALERT_RULES, flapN: 4, flapM: 6, minLocations: 3 };
  const atDefaults = { ...CHECK_COLUMN_DEFAULTS };

  it('the modes are explicit and the interim one is check_when_changed', () => {
    expect(CHECK_COLUMN_MODES).toEqual(['rules', 'check', 'check_when_changed']);
    expect(INTERIM_ENGINE_PARAMS.rules.checkColumns).toBe('check_when_changed');
    expect(CHECK_COLUMN_DEFAULTS).toEqual({ flapN: 2, flapM: 3, minLocations: 2 });
  });

  it('rules: the rules always; check: the columns always', () => {
    expect(effectiveColumns({ flapN: 1, flapM: 1, minLocations: 1 }, rules, 'rules')).toEqual({ flapN: 4, flapM: 6, minLocations: 3, quorumFromRules: true });
    expect(effectiveColumns({ flapN: 1, flapM: 1, minLocations: 1 }, rules, 'check')).toEqual({ flapN: 1, flapM: 1, minLocations: 1, quorumFromRules: false });
  });

  it('check_when_changed: columns at their defaults follow the rules', () => {
    expect(effectiveColumns(atDefaults, rules, 'check_when_changed')).toEqual({ flapN: 4, flapM: 6, minLocations: 3, quorumFromRules: true });
  });

  it('check_when_changed: one changed flap column takes the pair from the check (never 3 of 2)', () => {
    expect(effectiveColumns({ ...atDefaults, flapN: 3 }, { ...rules, flapN: 1, flapM: 2 }, 'check_when_changed')).toEqual({ flapN: 3, flapM: 3, minLocations: 3, quorumFromRules: true });
    expect(effectiveColumns({ ...atDefaults, flapM: 5 }, rules, 'check_when_changed')).toEqual({ flapN: 2, flapM: 5, minLocations: 3, quorumFromRules: true });
  });

  it('check_when_changed: min_locations on its own (a one-location check keeps its 1)', () => {
    expect(effectiveColumns({ ...atDefaults, minLocations: 1 }, rules, 'check_when_changed')).toEqual({ flapN: 4, flapM: 6, minLocations: 1, quorumFromRules: false });
  });

  it('a mode outside the type falls back to the check (what the engine did before the rules)', () => {
    expect(effectiveColumns({ flapN: 1, flapM: 1, minLocations: 1 }, rules, 'bogus' as CheckColumnsVsRules)).toEqual({ flapN: 1, flapM: 1, minLocations: 1, quorumFromRules: false });
  });
});

describe('cooldownsMs', () => {
  it('minutes to ms; 0 ("no cooldown") is zeroCooldownMs, which core accepts', () => {
    expect(cooldownsMs({ cooldownWarningMin: 1, cooldownCriticalMin: RULE_BOUNDS.cooldownMin[1] }, 1)).toEqual({ warning: 60_000, critical: 10_080 * 60_000 });
    expect(cooldownsMs({ cooldownWarningMin: 0, cooldownCriticalMin: 0 }, 1)).toEqual({ warning: 1, critical: 1 });
    const incident: Incident = {
      id: '0190a1b2-c3d4-7e5f-8a9b-0000000000f1',
      kind: 'check',
      envId: '0190a1b2-c3d4-7e5f-8a9b-0000000000e1',
      rootCheckId: '0190a1b2-c3d4-7e5f-8a9b-0000000000c1',
      rootServiceId: '0190a1b2-c3d4-7e5f-8a9b-0000000000a1',
      agentId: null,
      severity: 'critical',
      status: 'triggered',
      startedAt: 0,
      ackedAt: null,
      ackedBy: null,
      resolvedAt: null,
      escalated: false,
      escalationLevel: 0,
      planBase: 0,
      lastNotifiedAt: 1_000,
      lastStepAt: 1_000,
      lastAlertAt: 1_000,
      escalateAt: null,
      escalationWaits: null,
      maintenance: false,
      groupedInto: null,
      openedRoundAt: 0,
      closedRoundAt: null,
    };
    const params = applyAlertRules(httpCheck, INTERIM_ENGINE_PARAMS, { ...INTERIM_ALERT_RULES, cooldownCriticalMin: 0 }).params;
    const repeat = (at: number) => decideRepeatNotification(incident, { at, mute: { windows: [], serviceIds: [], suppressWhen: params.suppressWhen }, root: null, checkDeleted: false, checkNoData: false, params: params.repeat });
    expect(repeat(1_001).status).toBe('notify');
    expect(repeat(1_000).status).toBe('skip');
  });
});

/** A check with its columns at the DATA_MODEL defaults, run from two clouds. */
const httpCheck = { kind: 'http', runFrom: ['fra', 'hel'], ...CHECK_COLUMN_DEFAULTS };

describe('quorum above the locations of a check (review I1, params.rules.quorumAboveLocations)', () => {
  const AGENT = 'agent:0190a1b2-c3d4-7e5f-8a9b-0000000000a9';
  const rules = (minLocations: number): AlertRules => ({ ...INTERIM_ALERT_RULES, minLocations });
  const withMode = (quorumAboveLocations: QuorumAboveLocations) => ({ ...INTERIM_ENGINE_PARAMS, rules: { ...INTERIM_ENGINE_PARAMS.rules, quorumAboveLocations } });

  it('interim clamp; the modes are explicit', () => {
    expect(INTERIM_ENGINE_PARAMS.rules.quorumAboveLocations).toBe('clamp');
    expect(QUORUM_ABOVE_LOCATIONS_MODES).toEqual(['clamp', 'block']);
  });

  it('clamp: a rules quorum raised above the check\'s column is lowered to max(locations, column); at or below it is kept', () => {
    expect(applyAlertRules(httpCheck, INTERIM_ENGINE_PARAMS, rules(3))).toMatchObject({ check: { minLocations: 2 }, clamped: true });
    expect(applyAlertRules(httpCheck, INTERIM_ENGINE_PARAMS, rules(2))).toMatchObject({ check: { minLocations: 2 }, clamped: false });
    expect(applyAlertRules(httpCheck, INTERIM_ENGINE_PARAMS, rules(1))).toMatchObject({ check: { minLocations: 1 }, clamped: false });
    const three = { ...httpCheck, runFrom: ['fra', 'hel', 'msk'] };
    expect(applyAlertRules(three, INTERIM_ENGINE_PARAMS, rules(10))).toMatchObject({ check: { minLocations: 3 }, clamped: true });
    expect(applyAlertRules(three, INTERIM_ENGINE_PARAMS, rules(3))).toMatchObject({ check: { minLocations: 3 }, clamped: false });
  });

  it('review round 2: a one-location check at the default column (2) stays at 2 whatever the rules say: Q-20 block is kept', () => {
    const one = { ...httpCheck, runFrom: ['fra'] };
    // rules at or below the column: nothing raised, nothing clamped (the column's 2 under check_when_changed comes from the rules: 2)
    expect(applyAlertRules(one, INTERIM_ENGINE_PARAMS, rules(2))).toMatchObject({ check: { minLocations: 2 }, clamped: false });
    // rules above the column: lowered to max(1 location, column 2) = 2, never to 1
    expect(applyAlertRules(one, INTERIM_ENGINE_PARAMS, rules(5))).toMatchObject({ check: { minLocations: 2 }, clamped: true });
    // rules below the column follow the rules (the company lowered it on purpose)
    expect(applyAlertRules(one, INTERIM_ENGINE_PARAMS, rules(1))).toMatchObject({ check: { minLocations: 1 }, clamped: false });
  });

  it('block: as set', () => {
    expect(applyAlertRules(httpCheck, withMode('block'), rules(3))).toMatchObject({ check: { minLocations: 3 }, clamped: false });
  });

  it('a quorum the check carries itself is never clamped (Q-20 as before the rules)', () => {
    const own = { ...httpCheck, runFrom: ['fra'], minLocations: 3 };
    expect(applyAlertRules(own, INTERIM_ENGINE_PARAMS, rules(1))).toMatchObject({ check: { minLocations: 3 }, clamped: false });
    const rulesMode = { ...INTERIM_ENGINE_PARAMS, rules: { ...INTERIM_ENGINE_PARAMS.rules, checkColumns: 'check' as const } };
    expect(applyAlertRules(own, rulesMode, rules(5))).toMatchObject({ check: { minLocations: 3 }, clamped: false });
  });

  it('the locations counted: clouds alone next to agents (Q-41 interim); no cloud (agents only, heartbeat): no quorum, nothing clamped', () => {
    expect(countedLocations({ kind: 'http', runFrom: ['fra', AGENT] }, INTERIM_ENGINE_PARAMS)).toBe(1);
    expect(countedLocations({ kind: 'http', runFrom: ['fra', AGENT] }, { quorum: { ...INTERIM_ENGINE_PARAMS.quorum, agentWithClouds: 'counts_as_location' } })).toBe(2);
    expect(countedLocations({ kind: 'postgres', runFrom: [AGENT] }, INTERIM_ENGINE_PARAMS)).toBeNull();
    expect(countedLocations({ kind: 'heartbeat', runFrom: [] }, INTERIM_ENGINE_PARAMS)).toBeNull();
    expect(countedLocations({ kind: 'http', runFrom: [] }, INTERIM_ENGINE_PARAMS)).toBeNull();
    const heartbeat = { kind: 'heartbeat', runFrom: [], flapN: 2, flapM: 3, minLocations: 1 };
    expect(applyAlertRules(heartbeat, INTERIM_ENGINE_PARAMS, rules(5))).toMatchObject({ check: { minLocations: 1 }, clamped: false });
    const agentOnly = { ...httpCheck, kind: 'postgres', runFrom: [AGENT] };
    expect(applyAlertRules(agentOnly, INTERIM_ENGINE_PARAMS, rules(5))).toMatchObject({ check: { minLocations: 5 }, clamped: false });
  });

  it('clampQuorum: odd numbers clamp nothing', () => {
    const columns = { flapN: 2, flapM: 3, minLocations: 3, quorumFromRules: true };
    for (const locations of [0, -1, 1.5, Number.NaN, null]) expect(clampQuorum(columns, 2, locations, 'clamp')).toEqual({ minLocations: 3, clamped: false });
    for (const column of [0, 1.5, Number.NaN]) expect(clampQuorum(columns, column, 1, 'clamp')).toEqual({ minLocations: 3, clamped: false });
    expect(clampQuorum(columns, 2, 1, 'bogus' as QuorumAboveLocations)).toEqual({ minLocations: 3, clamped: false });
    expect(clampQuorum({ ...columns, quorumFromRules: false }, 2, 1, 'clamp')).toEqual({ minLocations: 3, clamped: false });
    expect(clampQuorum(columns, 2, 1, 'clamp')).toEqual({ minLocations: 2, clamped: true });
  });
});

describe('resolveRules with the caller\'s interim values (the janitor)', () => {
  it('a field never set takes the given interim value; a set one wins', () => {
    const interim = { ...INTERIM_ALERT_RULES, orphanCloseDays: 9 };
    expect(resolveRules(null, null, interim).rules.orphanCloseDays).toBe(9);
    expect(resolveRules(ok({ orphan_close_days: 3 }), null, interim).rules.orphanCloseDays).toBe(3);
    expect(resolveRules({ ok: false, field: 'x' }, null, interim).rules).toBe(interim);
  });
});

describe('applyAlertRules: what the rules change in the engine', () => {
  const rules: AlertRules = { ...INTERIM_ALERT_RULES, flapN: 3, flapM: 5, minLocations: 1, cooldownWarningMin: 60, cooldownCriticalMin: 2 };

  it('the flapping pair, the quorum and the cooldowns; the check keeps everything else', () => {
    const check = { id: 'c', ...httpCheck };
    const applied = applyAlertRules(check, INTERIM_ENGINE_PARAMS, rules);
    expect(applied.check).toEqual({ id: 'c', ...httpCheck, flapN: 3, flapM: 5, minLocations: 1 });
    expect(applied.clamped).toBe(false);
    expect(applied.params.repeat.cooldownMs).toEqual({ warning: 3_600_000, critical: 120_000 });
    expect(check).toEqual({ id: 'c', ...httpCheck });
  });

  it('the open questions stay parameters of the engine: Q-16, Q-27, Q-29, Q-31, Q-41 and the rest are untouched', () => {
    const p = applyAlertRules(httpCheck, INTERIM_ENGINE_PARAMS, rules).params;
    expect(p.round).toBe(INTERIM_ENGINE_PARAMS.round); // Q-16 severityRaise, Q-27 windowAfterClose, Q-29, Q-31 recoveryForMaintenance, Q-41
    expect(p.quorum).toBe(INTERIM_ENGINE_PARAMS.quorum); // Q-41 agentWithClouds, Q-55
    expect(p.lift).toBe(INTERIM_ENGINE_PARAMS.lift); // Q-29
    expect(p.flapWindow).toBe(INTERIM_ENGINE_PARAMS.flapWindow);
    expect(p.suppressWhen).toBe(INTERIM_ENGINE_PARAMS.suppressWhen);
    expect(p.roundSlackMs).toBe(INTERIM_ENGINE_PARAMS.roundSlackMs);
    expect(p.rules).toBe(INTERIM_ENGINE_PARAMS.rules);
    expect(p.repeat).toEqual({ ...INTERIM_ENGINE_PARAMS.repeat, cooldownMs: { warning: 3_600_000, critical: 120_000 } });
  });
});
