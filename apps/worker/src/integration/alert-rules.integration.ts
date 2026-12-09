// The company's alert rules in the incident engine (T-339) against the dev stand (slot DOZOR_IT_SLOT, e.g. t339): the flapping guard,
// the quorum and the cooldowns come from alert_rules merged with the override of the check's environment (tables of T-310); a field
// never set is the interim one; a change applies from the next round although the engine caches the rules; an unusable stored
// document gives the interim rules and is logged without its content.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@dozor/database/client';
import { IncidentEngine } from '../incidents/engine.ts';
import { IncidentStore } from '../incidents/store.ts';
import type { RunJob } from '../jobs/job.ts';
import { createLogger, silentLogger } from '../logger.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase } from './support.ts';

let app: App;
let system: System;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});

const INTERVAL_MS = 30_000;
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

let base = 0;
let clock = 0;
const slot = (n: number): number => base + n * INTERVAL_MS;

beforeEach(async () => {
  await removeAllChecks(app, system);
  base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
  clock = 0;
});

function jobOf(c: Company, location: 'fra' | 'hel', slotAt: number): RunJob {
  const checkId = c.checkIds[0] ?? '';
  return { v: 1, key: runKey(c.orgId, checkId, c.envId, location, slotAt), orgId: c.orgId, checkId, envId: c.envId, location, kind: 'http', slotAt, expiresAt: slotAt + INTERVAL_MS, timeoutMs: 2_000 };
}

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

/** A company with one check (columns at their DATA_MODEL defaults: 2 of 3, two locations) run from fra and hel, scheduled. */
async function company(): Promise<Company> {
  const c = await createCompany(app, 1);
  await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, c.checkIds[0], new Date(Date.now() + 3_600_000)]);
  return c;
}

/** One writer per test with ONE engine: its cache of the rules lives across the rounds, as in a worker process. */
function writer(logger = process.env['IT_LOG'] ? createLogger() : silentLogger): ResultWriter {
  return new ResultWriter(app, { engine: new IncidentEngine({ logger }), now: () => clock });
}

async function round(w: ResultWriter, c: Company, n: number, outcomes: Partial<Record<'fra' | 'hel', RunResult>>): Promise<void> {
  clock = Math.max(clock, slot(n) + 1_000);
  for (const [location, result] of Object.entries(outcomes)) await w.write(jobOf(c, location as 'fra', slot(n)), result, new Date(slot(n) + 100));
}

const setDefaults = (c: Company, doc: unknown) =>
  q(c, 'INSERT INTO alert_rules (org_id, defaults) VALUES ($1, $2::jsonb) ON CONFLICT (org_id) DO UPDATE SET defaults = EXCLUDED.defaults', [c.orgId, JSON.stringify(doc)]);
const setOverride = (c: Company, envId: string, doc: unknown) =>
  q(c, 'INSERT INTO alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3::jsonb) ON CONFLICT (org_id, env_id) DO UPDATE SET rules = EXCLUDED.rules', [
    c.orgId,
    envId,
    JSON.stringify(doc),
  ]);
const opened = async (c: Company): Promise<number> => (await q(c, 'SELECT id FROM incidents')).length;
const reasons = async (c: Company): Promise<unknown[]> => (await q(c, "SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id")).map((r) => (r['payload'] as Record<string, unknown>)['reason']);
const verdicts = async (c: Company): Promise<unknown[]> => (await q(c, 'SELECT verdict FROM check_rounds WHERE env_id = $1 ORDER BY at', [c.envId])).map((r) => r['verdict']);

describe('alert rules in the incident engine', () => {
  it('nothing saved: the interim rules (2 of 3, two locations)', async () => {
    const c = await company();
    const w = writer();
    await round(w, c, 0, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(0);
    await round(w, c, 1, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(1);
  });

  it('company defaults 3 of 3: the guard holds at 2 and opens at exactly 3; min_locations never set stays 2; another environment\'s override does not apply', async () => {
    const c = await company();
    await setDefaults(c, { flap_n: 3, flap_m: 3 });
    await setOverride(c, c.disabledEnvId, { flap_n: 1, flap_m: 1, min_locations: 1 });
    const w = writer();
    // one location of two does not confirm (min_locations interim 2)
    await round(w, c, 0, { fra: fail, hel: ok });
    expect(await verdicts(c)).toEqual(['unconfirmed']);
    await round(w, c, 1, { fra: fail, hel: fail });
    await round(w, c, 2, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(0);
    await round(w, c, 3, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(1);
  });

  it('the override of the environment wins over the defaults field by field: min_locations 1 confirms with one location', async () => {
    const c = await company();
    await setDefaults(c, { flap_n: 2, flap_m: 2, min_locations: 2 });
    await setOverride(c, c.envId, { min_locations: 1 });
    const w = writer();
    await round(w, c, 0, { fra: fail, hel: ok });
    await round(w, c, 1, { fra: fail, hel: ok });
    expect(await verdicts(c)).toEqual(['fail', 'fail']);
    expect(await opened(c)).toBe(1);
  });

  it('a change applies from the next round although the engine caches the rules (and back)', async () => {
    const c = await company();
    const w = writer();
    await round(w, c, 0, { fra: fail, hel: fail });
    // 2 of 3 would open now; the company asks for 3 of 3 before the next round
    await setDefaults(c, { flap_n: 3, flap_m: 3 });
    await round(w, c, 1, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(0);
    // the override of the environment lowers it again to 1 of 1: the very next failing round opens
    await setOverride(c, c.envId, { flap_n: 1, flap_m: 1 });
    await round(w, c, 2, { fra: ok, hel: ok });
    expect(await opened(c)).toBe(0);
    await round(w, c, 3, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(1);
  });

  it('cooldowns: a company cooldown of 0 min repeats on the next failing round; the interim 5 min does not', async () => {
    const quiet = await company();
    const wq = writer();
    for (const n of [0, 1, 2]) await round(wq, quiet, n, { fra: fail, hel: fail });
    expect(await reasons(quiet)).toEqual(['opened']);

    // the same slots for the second company: the processing clock starts again (a clock past the deadline of round 0 judges it blind)
    clock = 0;
    const loud = await company();
    await setDefaults(loud, { cooldown_critical_min: 0 });
    const wl = writer();
    for (const n of [0, 1, 2]) await round(wl, loud, n, { fra: fail, hel: fail });
    expect(await reasons(loud)).toEqual(['opened', 'repeat']);
  });

  it('an unusable stored document: the interim rules, logged by part and field only, never the content', async () => {
    const c = await company();
    const MARK = 'stored-content-never-logged-7f3a';
    // the API never writes this, the table only asks for an object
    await setDefaults(c, { flap_n: 1, flap_m: 1 });
    await setOverride(c, c.envId, { flap_n: MARK });
    const lines: string[] = [];
    const w = writer(createLogger((_level, line) => lines.push(line)));
    await round(w, c, 0, { fra: fail, hel: fail });
    // 1 of 1 of the defaults would have opened: the whole set is the interim one (2 of 3)
    expect(await opened(c)).toBe(0);
    await round(w, c, 1, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(1);
    const unusable = lines.filter((l) => l.includes('incident.alert_rules_unusable'));
    expect(unusable).toHaveLength(1); // parsed once, then cached
    expect(unusable[0]).toContain('"part":"override"');
    expect(unusable[0]).toContain('"field":"flap_n"');
    expect(lines.join('\n')).not.toContain(MARK);
  });

  it('a company quorum above the locations of a check is clamped (interim): the two-location check still opens; logged once', async () => {
    const c = await company();
    await setDefaults(c, { min_locations: 3 });
    const lines: string[] = [];
    const w = writer(createLogger((_level, line) => lines.push(line)));
    await round(w, c, 0, { fra: fail, hel: fail });
    await round(w, c, 1, { fra: fail, hel: fail });
    expect(await verdicts(c)).toEqual(['fail', 'fail']);
    expect(await opened(c)).toBe(1);
    const clamped = lines.filter((l) => l.includes('incident.quorum_clamped'));
    expect(clamped).toHaveLength(1);
    expect(clamped[0]).toContain('"rules":3');
    expect(clamped[0]).toContain('"used":2');
    expect(lines.some((l) => l.includes('incident.quorum_misconfigured'))).toBe(false);
  });

  it('the clamp never lowers the quorum below the check\'s own column: a one-location check at the default 2 stays misconfigured (review round 2)', async () => {
    const c = await createCompany(app, 1, ['fra']);
    await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, c.checkIds[0], new Date(Date.now() + 3_600_000)]);
    const lines: string[] = [];
    const w = writer(createLogger((_level, line) => lines.push(line)));
    for (const n of [0, 1, 2]) await round(w, c, n, { fra: fail });
    expect(await opened(c)).toBe(0);
    expect(lines.filter((l) => l.includes('incident.quorum_misconfigured'))).toHaveLength(1);
    expect(lines.some((l) => l.includes('incident.quorum_clamped'))).toBe(false);
  });

  it('a long company window (flap 10 of 10) over the check columns 2/3: the history read grows with it and the incident opens on the 10th failing round (review round 2)', async () => {
    const c = await company();
    await setDefaults(c, { flap_n: 10, flap_m: 10 });
    const w = writer();
    for (let n = 0; n < 9; n += 1) await round(w, c, n, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(0);
    await round(w, c, 9, { fra: fail, hel: fail });
    expect(await opened(c)).toBe(1);
  });

  it('the settle statement does not send again a document whose version is known (review M4)', async () => {
    const c = await company();
    await setDefaults(c, { flap_m: 5 });
    await setOverride(c, c.envId, { flap_n: 3 });
    const load = (known: { defaults: string | null; override: string | null } | null) =>
      app.tenant(c.orgId, ({ query }) => new IncidentStore(query, c.orgId, uuidv7).settleLoad(c.checkIds[0] ?? '', c.envId, 1, 1, known));
    const first = (await load(null)).rules;
    expect(first.defaults).toMatchObject({ doc: { flap_m: 5 } });
    expect(first.override).toMatchObject({ doc: { flap_n: 3 } });
    expect(typeof first.defaults.stamp).toBe('string');
    // both known: neither travels
    const known = { defaults: first.defaults.stamp, override: first.override.stamp };
    const again = (await load(known)).rules;
    expect(again).toEqual({ defaults: { stamp: known.defaults, doc: undefined }, override: { stamp: known.override, doc: undefined } });
    // the defaults changed: only they travel, with a new version
    await setDefaults(c, { flap_m: 6 });
    const changed = (await load(known)).rules;
    expect(changed.defaults.stamp).not.toBe(known.defaults);
    expect(changed.defaults.doc).toEqual({ flap_m: 6 });
    expect(changed.override).toEqual({ stamp: known.override, doc: undefined });
    // the override removed: no version, no document
    await q(c, 'DELETE FROM alert_rule_overrides WHERE org_id = $1', [c.orgId]);
    expect((await load(known)).rules.override).toEqual({ stamp: null, doc: undefined });
  });
});
