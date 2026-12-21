// T-331: the heartbeat sweep, the janitor and the escalation timer read the environments of a check by ONE rule: a check lives in an
// environment where its service has an enabled service_envs row (and env_ids, when set, lists it). A service without any row is in no
// environment. Where the sweep writes results, neither the janitor (closeOrphans) nor the escalation timer (checkState) may see the check
// as gone, and where they see it gone the sweep writes nothing: otherwise the janitor closes an incident the sweep still feeds, or an
// incident stays open on results nobody judges. Every (check, environment) pair is compared, with the expected places stated as well,
// so the test also fails if all three readers change the same wrong way.
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkState } from '../../escalation/store.ts';
import { INCIDENT_COLUMNS, toIncident } from '../../incidents/rows.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase } from '../../integration/support.ts';
import { DAY_MS } from '../../jobs/janitor/params.ts';
import { CLOCK_SQL } from '../../jobs/janitor/statements.ts';
import { closeOrphans, type Query } from '../../jobs/janitor/tasks.ts';
import { silentLogger } from '../../logger.ts';
import { HeartbeatSweep } from './sweep.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
/** A cron that never fires again: every evaluation writes a no_data result in each environment of the check. */
const NEVER = { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 };
const SNAPSHOT = JSON.stringify({ policyId: 'admins', version: 0, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [] }] });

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
beforeEach(async () => {
  await removeAllChecks(app, system);
});

const tenant = <T>(c: Company, fn: (query: Query) => Promise<T>): Promise<T> => app.tenant(c.orgId, ({ query }) => fn(query));

async function addHeartbeat(c: Company, serviceId: string, envIds: readonly string[] | null): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await tenant(c, (q) =>
    q(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, env_ids, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5::uuid[], $6, $7)`,
      [c.orgId, id, serviceId, JSON.stringify(NEVER), envIds, hash, enc],
    ),
  );
  return id;
}

/** An open incident of the check in the environment, started and last failing long before any orphan cutoff. */
async function openIncident(c: Company, checkId: string, serviceId: string, envId: string, at: number): Promise<string> {
  const id = uuidv7();
  const old = new Date(at - 30 * DAY_MS);
  await tenant(c, (q) =>
    q(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         last_alert_at, last_step_at, last_notified_at, escalate_at, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
         'cron', $6, $6, $6, $6, $6, $7::jsonb, $6)`,
      [c.orgId, id, envId, checkId, serviceId, old, SNAPSHOT],
    ),
  );
  return id;
}

const key = (checkId: string, envId: string): string => `${checkId}/${envId}`;

describe('where a heartbeat check lives (T-331)', () => {
  it('the sweep writes exactly where the janitor and the escalation timer see the check, also for a service without environments', async () => {
    const c = await createCompany(app, 0);
    // a third live environment where the service of the company has no row, and a service without any row (a cron job)
    const bareEnv = uuidv7();
    const lone = uuidv7();
    await tenant(c, async (q) => {
      await q('INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, true)', [c.orgId, bareEnv, 'Dev', 'dev']);
      await q('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, lone, 'nightly', 'http']);
    });
    const envs = [c.envId, c.disabledEnvId, bareEnv];
    // enabled row in envId, disabled row in disabledEnvId, none in bareEnv
    const plain = await addHeartbeat(c, c.serviceId, null);
    // env_ids leaves out the one environment where the service runs (it may name only environments of the service: checks_env_refs)
    const narrowed = await addHeartbeat(c, c.serviceId, [c.disabledEnvId]);
    // the case of T-331: no service_envs row at all
    const orphan = await addHeartbeat(c, lone, null);
    const checks = [
      { id: plain, serviceId: c.serviceId },
      { id: narrowed, serviceId: c.serviceId },
      { id: orphan, serviceId: lone },
    ];

    const at = await tenant(c, async (q) => {
      const now = (await q(CLOCK_SQL))[0]?.['now_at'];
      if (!(now instanceof Date)) throw new Error('no clock');
      return now.getTime();
    });
    const incidents = new Map<string, string>();
    for (const check of checks) for (const envId of envs) incidents.set(key(check.id, envId), await openIncident(c, check.id, check.serviceId, envId, at));

    // the sweep: one evaluation of every check
    const sweep = new HeartbeatSweep({ app, system, logger: silentLogger, seedEveryMs: 0 });
    expect(await sweep.tick()).toMatchObject({ seeded: 3, claimed: 3, failed: 0 });
    const written = new Set(
      (await tenant(c, (q) => q('SELECT check_id, env_id FROM check_results_of_org'))).map((row) => key(String(row['check_id']), String(row['env_id']))),
    );

    // the escalation timer, before the janitor changes anything
    const gone = new Set<string>();
    for (const [pair, incidentId] of incidents) {
      const row = (await tenant(c, (q) => q(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND id = $2`, [c.orgId, incidentId])))[0];
      if (row === undefined) throw new Error('incident not found');
      const state = await tenant(c, (q) => checkState(q, c.orgId, toIncident(row)));
      if (state.deleted) gone.add(pair);
    }

    // the janitor: every incident is far past the 7 days, so it closes exactly those whose check it sees as gone
    const step = await tenant(c, (q) => closeOrphans(q, c.orgId, { at, orphanDays: 7, ackOnResolve: 'leave_null', limit: 100, newId: uuidv7, realtime: null }));
    const closed = new Set<string>();
    for (const [pair, incidentId] of incidents) {
      const status = (await tenant(c, (q) => q('SELECT status FROM incidents WHERE org_id = $1 AND id = $2', [c.orgId, incidentId])))[0]?.['status'];
      if (status === 'resolved') closed.add(pair);
    }

    // one rule: per pair, the sweep writes <=> the janitor keeps the incident <=> the escalation timer sees the check
    const verdicts = [...incidents.keys()].map((pair) => ({ pair, written: written.has(pair), kept: !closed.has(pair), present: !gone.has(pair) }));
    for (const v of verdicts) expect({ pair: v.pair, kept: v.kept, present: v.present }).toEqual({ pair: v.pair, kept: v.written, present: v.written });
    // and the rule is the right one: only the plain check in the environment of its enabled row
    expect([...written]).toEqual([key(plain, c.envId)]);
    expect(step).toEqual({ closed: 8, corruptIds: [], read: 8 });
    expect(closed.has(key(orphan, c.envId)) && closed.has(key(orphan, bareEnv))).toBe(true);
  });
});
